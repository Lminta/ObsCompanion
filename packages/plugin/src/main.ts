import { MarkdownView, Notice, Platform, Plugin, TFile } from "obsidian";
import type { CaptureActivity, CaptureRequest, MergeRequest, SyncReport } from "@obs-companion/core";
import {
  ANDROID_DELETIONS_PATH,
  GoogleDriveProvider,
  InboxQueue,
  SECRETARY_RULES_FILE,
  SyncEngine,
  buildGoogleAuthUrl,
  bytesToBase64,
  createPkcePair,
  decodeSourceDocument,
  describeCapture,
  exchangeGoogleAuthCode,
  generateId,
  isMarkdownPath,
  normalizeVaultPath,
  sha256Bytes,
  shouldIgnoreFromSync,
  sourceFileError,
  sourceFileKind,
} from "@obs-companion/core";
import { ObsidianVaultFS } from "./adapters/obsidian-fs.ts";
import { ObsidianHttpClient, ObsidianHttpTimeoutError } from "./adapters/obsidian-http.ts";
import { BridgeClient, WorkerQueueHttpError } from "./bridge/client.ts";
import {
  ObsCompanionSettingTab,
  type ObsCompanionSettings,
  createDefaultSettings,
} from "./settings.ts";
import { CaptureModal, type CapturePanel, type CaptureSubmitPayload } from "./ui/capture-modal.ts";
import { ClarifyModal } from "./ui/clarify-modal.ts";
import { ContextExportModal } from "./ui/context-export-modal.ts";
import { LEGACY_QUEUE_VIEW, type QueueSnapshot } from "./ui/queue-view.ts";
import { SourceStorageModal } from "./ui/source-storage-modal.ts";

const DEFAULT_SECRETARY_RULES = `# AI Secretary Rules (ObsCompanion)

Describe your vault organization preferences here. The agent reads this file before every run.

## Folder Structure (Example)
- \`Projects/\` — projects, plans, and architecture notes
- \`Tasks/\` — to-do lists and recurring tasks
- \`Ideas/\` — ideas and future notes
- \`Daily/\` — daily logs and quick notes

## Tags & Style
- Use concise lowercase tags and reuse existing tags to avoid duplicates.
- Always check existing notes and insert relevant \`[[wikilinks]]\`.
`;

interface PendingPkceSession {
  clientId: string;
  clientSecret?: string;
  verifier: string;
  state: string;
  redirectUri: string;
}

export default class ObsCompanionPlugin extends Plugin {
  declare settings: ObsCompanionSettings;
  vaultFs!: ObsidianVaultFS;
  http!: ObsidianHttpClient;
  bridge!: BridgeClient;
  inbox!: InboxQueue;

  private statusBarEl: HTMLElement | null = null;
  private syncTimerId: number | null = null;
  private syncInFlight = false;
  private applyingAndroidDeletions = false;
  private pkceSession: PendingPkceSession | null = null;
  private readonly submittedCaptures = new Map<string, CaptureActivity>();
  private readonly captureConfirmations = new Map<string, () => void>();
  private captureModal?: CaptureModal;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.vaultFs = new ObsidianVaultFS(this.app.vault.adapter);
    this.http = new ObsidianHttpClient();
    this.inbox = new InboxQueue(this.vaultFs);
    this.bridge = new BridgeClient(this.http, () => ({
      workerUrl: this.settings.workerUrl,
      workerToken: this.settings.workerToken,
      activeAgent: this.settings.activeAgent,
    }));

    this.addSettingTab(new ObsCompanionSettingTab(this.app, this));
    this.app.workspace.onLayoutReady(() => {
      this.app.workspace.detachLeavesOfType(LEGACY_QUEUE_VIEW);
    });

    // Ribbon button for 1-tap capture on Linux & Android
    this.addRibbonIcon("sparkles", "Open ObsCompanion", () => {
      void this.openCaptureModal();
    });
    this.addCommand({
      id: "open-processing-queue",
      name: "Open processing queue",
      callback: () => void this.openCaptureModal("queue"),
    });

    this.addCommand({
      id: "capture",
      name: "New AI Secretary Capture",
      callback: () => {
        void this.openCaptureModal();
      },
    });

    this.addCommand({
      id: "source-attachments",
      name: "Manage source attachments",
      callback: () => new SourceStorageModal(this.app, this.vaultFs).open(),
    });

    this.addCommand({
      id: "export-context",
      name: "Export context for an agent",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view?.file) return false;
        if (!checking) {
          const selection = view.getMode() === "source" ? view.editor.getSelection() : "";
          new ContextExportModal(this.app, view.file, selection, async (content) => {
            if (!(await this.bridge.checkHealth())) throw new Error("Connect the local worker to generate a summary.");
            return this.bridge.summarize(content);
          }).open();
        }
        return true;
      },
    });

    this.addCommand({
      id: "sync-now",
      name: "Sync with Google Drive Now",
      callback: () => {
        void this.runSyncNow(true);
      },
    });

    this.addCommand({
      id: "retry-background-jobs",
      name: "Retry paused worker jobs",
      callback: async () => {
        try {
          const result = await this.bridge.retryBackgroundJobs();
          const completed = result.processedInbox.length + result.resolvedConflicts.length;
          new Notice(`Worker retry finished. ${completed} completed, ${result.errors.length} errors.`);
        } catch (err) {
          new Notice(`Could not retry worker jobs. ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    this.addCommand({
      id: "open-rules",
      name: "Open / Create SECRETARY.md Rules",
      callback: () => {
        void this.openOrCreateSecretaryRules();
      },
    });

    this.addCommand({
      id: "open-setup-gui",
      name: "Open Setup & Update GUI",
      callback: () => {
        void this.openSetupGui();
      },
    });

    // URI handler: obsidian://obs-companion-capture (for Android shortcuts & Linux hotkeys)
    this.registerObsidianProtocolHandler("obs-companion-capture", () => {
      void this.openCaptureModal();
    });

    // URI handler: obsidian://obs-companion-oauth (for browser PKCE Google Drive login)
    this.registerObsidianProtocolHandler("obs-companion-oauth", async (params) => {
      await this.finishBrowserPkceOAuth(params);
    });

    this.statusBarEl = this.addStatusBarItem();
    this.updateStatusBar("Ready");

    this.restartSyncScheduler();
    if (Platform.isAndroidApp) {
      this.registerInterval(window.setInterval(() => void this.applyAndroidDeletions(), 5000));
      void this.applyAndroidDeletions();
    }

    if (this.settings.syncEnabled && this.settings.syncOnStartup) {
      window.setTimeout(() => {
        void this.runSyncNow(false);
      }, 2500);
    }
  }

  onunload(): void {
    this.captureModal?.close();
    this.stopSyncScheduler();
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<ObsCompanionSettings> | null;
    this.settings = Object.assign(createDefaultSettings(), saved ?? {});
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  private updateStatusBar(text: string): void {
    if (this.statusBarEl) {
      this.statusBarEl.setText(`ObsCompanion: ${text}`);
    }
  }

  restartSyncScheduler(): void {
    this.stopSyncScheduler();
    if (!this.settings.syncEnabled || this.settings.syncIntervalSeconds <= 0) {
      return;
    }
    const ms = Math.max(30, this.settings.syncIntervalSeconds) * 1000;
    this.syncTimerId = window.setInterval(() => {
      void this.runSyncNow(false);
    }, ms);
  }

  private stopSyncScheduler(): void {
    if (this.syncTimerId !== null) {
      window.clearInterval(this.syncTimerId);
      this.syncTimerId = null;
    }
  }

  private async applyAndroidDeletions(): Promise<void> {
    if (this.applyingAndroidDeletions) return;
    this.applyingAndroidDeletions = true;
    try {
      if (!(await this.vaultFs.exists(ANDROID_DELETIONS_PATH))) return;
      const manifest = await this.vaultFs.readText(ANDROID_DELETIONS_PATH);
      const entries: unknown = JSON.parse(manifest);
      if (!Array.isArray(entries)) return;
      const ignores = this.settings.extraIgnorePatterns.split("\n");
      let completed = true;
      for (const entry of entries) {
        if (!Array.isArray(entry)) continue;
        const [path, hash] = entry;
        if (typeof path !== "string" || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) continue;
        try {
          if (normalizeVaultPath(path) !== path || !isMarkdownPath(path) ||
              shouldIgnoreFromSync(path, ignores) || !(await this.vaultFs.exists(path))) continue;
          if (sha256Bytes(await this.vaultFs.readBinary(path)) === hash) await this.vaultFs.deleteFile(path);
        } catch (err) {
          completed = false;
          console.warn("[obs-companion] Could not apply Android note deletion:", err);
        }
      }
      if (completed && (await this.vaultFs.readText(ANDROID_DELETIONS_PATH)) === manifest) {
        await this.vaultFs.deleteFile(ANDROID_DELETIONS_PATH);
      }
    } catch (err) {
      console.warn("[obs-companion] Could not read Android note deletions:", err);
    } finally {
      this.applyingAndroidDeletions = false;
    }
  }

  async openOrCreateSecretaryRules(): Promise<void> {
    let file = this.app.vault.getAbstractFileByPath(SECRETARY_RULES_FILE);
    if (!file) {
      file = await this.app.vault.create(SECRETARY_RULES_FILE, DEFAULT_SECRETARY_RULES);
    }
    if (file instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(file);
    }
  }

  async openSetupGui(): Promise<void> {
    const base = this.settings.workerUrl.replace(/\/+$/, "");
    if (!base) {
      new Notice("Worker URL is not configured.");
      return;
    }
    const health = await this.bridge.checkHealth(2500);
    if (!health) {
      new Notice("Local worker is offline. Start obs-companion-worker or run ./setup.sh first.", 6000);
      return;
    }
    const token = this.settings.workerToken.trim();
    const url = token ? `${base}/setup#token=${encodeURIComponent(token)}` : `${base}/setup`;
    window.open(url);
  }

  startBrowserPkceOAuth(clientId: string, clientSecret?: string): void {
    const pkce = createPkcePair();
    const state = generateId("oauth");
    const redirectUri = "obsidian://obs-companion-oauth";
    this.pkceSession = {
      clientId,
      clientSecret,
      verifier: pkce.verifier,
      state,
      redirectUri,
    };
    const url = buildGoogleAuthUrl({
      clientId,
      redirectUri,
      codeChallenge: pkce.challenge,
      state,
    });
    window.open(url);
    new Notice("Finish signing in to Google in the opened browser window.");
  }

  private async finishBrowserPkceOAuth(params: Record<string, string>): Promise<void> {
    if (!this.pkceSession) {
      new Notice("No active ObsCompanion OAuth session.");
      return;
    }
    const session = this.pkceSession;
    this.pkceSession = null;

    if (params.error) {
      new Notice(`Google OAuth error: ${params.error}`);
      return;
    }
    if (!params.code || params.state !== session.state) {
      new Notice("Invalid OAuth response (state or code mismatch).");
      return;
    }

    try {
      const tokens = await exchangeGoogleAuthCode(this.http, {
        clientId: session.clientId,
        clientSecret: session.clientSecret,
        code: params.code,
        codeVerifier: session.verifier,
        redirectUri: session.redirectUri,
      });
      if (!tokens.refreshToken) {
        new Notice("Google did not return a refresh_token. Revoke access and sign in again.");
        return;
      }

      this.settings.googleDrive = {
        clientId: session.clientId,
        clientSecret: session.clientSecret,
        refreshToken: tokens.refreshToken,
        accessToken: tokens.accessToken,
        accessTokenExpiresAt: tokens.expiresAt,
        rootFolderName: this.settings.googleDrive?.rootFolderName || "ObsCompanion",
        vaultFolderName: this.settings.googleDrive?.vaultFolderName || this.app.vault.getName(),
      };
      this.settings.syncEnabled = true;
      await this.saveSettings();
      this.restartSyncScheduler();
      new Notice("Google Drive connected!");
    } catch (err) {
      new Notice(`Token exchange error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async openCaptureModal(panel: CapturePanel = "capture"): Promise<void> {
    await this.bridge.checkHealth(2500);
    if (this.captureModal) {
      this.captureModal.selectPanel(panel);
      return;
    }
    const capabilities = this.bridge.getCaptureCapabilities(this.settings.activeAgent);

    this.captureModal = new CaptureModal(this.app, {
      panel,
      capabilities,
      loadQueue: () => this.getQueueSnapshot(),
      onRetryFailed: async () => {
        const result = await this.bridge.retryBackgroundJobs();
        const done = result.processedInbox.length + result.resolvedConflicts.length;
        new Notice(
          done
            ? `Retried paused jobs: ${done} completed, ${result.errors.length} failed.`
            : result.errors.length
              ? `Retry failed: ${result.errors[0]}`
              : "No paused worker jobs to retry.",
          5000,
        );
      },
      onSubmit: async (payload) => {
        const health = await this.bridge.checkHealth();
        if (payload.file && health && !health.fileCapture) throw new Error("Update the local worker to capture files.");
        // The queue can confirm receipt while the POST is still processing the capture.
        await new Promise<void>((resolve, reject) => {
          void this.handleCaptureSubmit(payload, Boolean(health), { onAccepted: resolve }).then(resolve, reject);
        });
      },
      onClosed: () => { this.captureModal = undefined; },
    });
    this.captureModal.open();
  }

  async getQueueSnapshot(): Promise<QueueSnapshot> {
    const [health, { queue, queueError }, pending] = await Promise.all([
      this.bridge.checkHealth(2500),
      this.bridge.getQueue().then(
        (queue) => {
          for (const capture of queue?.captures ?? []) {
            this.captureConfirmations.get(capture.id)?.();
            if (this.submittedCaptures.has(capture.id) && capture.state !== "queued" && capture.state !== "processing") {
              this.rememberCapture(capture);
            }
          }
          return { queue, queueError: undefined };
        },
        (queueError: unknown) => ({ queue: null, queueError }),
      ),
      this.inbox.listPendingCaptures(),
    ]);
    const captures = new Map(this.submittedCaptures);
    for (const capture of queue?.captures ?? []) captures.set(capture.id, capture);
    const localCaptures = pending
      .filter(({ item }) => !captures.has(item.id))
      .map(({ item }) => describeCapture(item, item.preferredAgent));

    let warning: string | undefined;
    if (health && !queue) {
      if (queueError instanceof WorkerQueueHttpError && queueError.status === 401) {
        warning = "The worker rejected the queue request. Check the Worker Bearer Token in settings.";
      } else if (queueError instanceof WorkerQueueHttpError && queueError.status === 404) {
        warning = "This worker does not provide queue status. Update the worker to view it.";
      } else {
        warning = "Could not read the worker queue. Retrying…";
      }
    }

    const selected = health?.agents.find(({ id }) => id === this.settings.activeAgent);
    let agentStatus = "Worker offline";
    if (health) {
      const name = selected?.displayName ?? this.settings.activeAgent;
      if (!selected?.available) {
        agentStatus = `${name} · Unavailable`;
      } else if (queue) {
        const hasWork = queue.captures.some(({ state }) => state === "processing" || state === "queued");
        const commenting = queue.captures.some(({ commentary }) => commentary === "processing");
        agentStatus = `${name} · ${hasWork || queue.syncing ? "Worker busy" : commenting ? "Reviewing batch" : "Ready"}`;
      } else {
        agentStatus = `${name} · Online`;
      }
    }
    return {
      agentStatus,
      agentAvailable: Boolean(selected?.available),
      syncing: Boolean(queue?.syncing || this.syncInFlight),
      warning,
      localCaptures,
      captures: [...captures.values()].sort((a, b) => {
        const priority = (state: CaptureActivity["state"]) => state === "processing" ? 0 : state === "queued" ? 1 : 2;
        return priority(a.state) - priority(b.state) ||
          (a.state === "queued" ? a.createdAt.localeCompare(b.createdAt) : b.createdAt.localeCompare(a.createdAt));
      }),
    };
  }

  private rememberCapture(capture: CaptureActivity): void {
    this.submittedCaptures.delete(capture.id);
    this.submittedCaptures.set(capture.id, capture);
    let finished = [...this.submittedCaptures.values()].filter(({ state }) => state !== "queued").length;
    for (const [id, item] of this.submittedCaptures) {
      if (finished <= 40) break;
      if (item.state === "queued") continue;
      this.submittedCaptures.delete(id);
      finished--;
    }
  }

  private async handleCaptureSubmit(
    payload: CaptureSubmitPayload,
    workerOnline: boolean,
    { clarificationAnswer, id = generateId("cap"), onAccepted }: {
      clarificationAnswer?: string;
      id?: string;
      onAccepted?: () => void;
    } = {},
  ): Promise<void> {
    const capabilities = this.bridge.getCaptureCapabilities(this.settings.activeAgent);
    if (payload.file) {
      const kind = sourceFileKind(payload.file.fileName, payload.file.mimeType);
      const error = sourceFileError(kind, payload.file.bytes.byteLength, capabilities);
      if (error) throw new Error(error);
      if (kind === "text") decodeSourceDocument(payload.file.bytes);
    }
    if (payload.audioBytes) {
      const error = sourceFileError("audio", payload.audioBytes.byteLength, capabilities);
      if (error) throw new Error(error);
    }

    if (workerOnline) {
      const req: CaptureRequest = {
        id,
        createdAt: new Date().toISOString(),
        source: payload.source,
        text: payload.text,
        audio:
          payload.audioBytes && payload.audioBytes.byteLength > 0
            ? {
                fileName: `Voice recording.${payload.audioMimeType?.includes("ogg") ? "ogg" : payload.audioMimeType?.includes("mp4") ? "m4a" : "webm"}`,
                mimeType: payload.audioMimeType ?? "audio/webm",
                base64: bytesToBase64(payload.audioBytes),
              }
            : undefined,
        file: payload.file && {
          fileName: payload.file.fileName,
          mimeType: payload.file.mimeType,
          base64: bytesToBase64(payload.file.bytes),
        },
        retainAudio: Boolean(payload.audioBytes),
        deferCommentary: this.settings.deferCommentary,
        agent: this.settings.activeAgent,
        clarificationAnswer,
        translateToEnglish: this.settings.translateToEnglish,
        deviceId: this.settings.deviceId,
      };
      const activity = describeCapture(req, req.agent);
      this.rememberCapture({ ...activity, detail: "Submitted to the local worker." });
      let workerConfirmed = false;
      if (onAccepted) {
        this.captureConfirmations.set(id, () => {
          workerConfirmed = true;
          this.captureConfirmations.delete(id);
          onAccepted();
        });
      }

      try {
        const outcome = await this.bridge.sendCapture(req);

        if (outcome.status === "done") {
          this.rememberCapture({ ...activity, state: "done", detail: outcome.summary });
          if (this.settings.syncEnabled) {
            void this.runSyncNow(false);
          }
          return;
        }

        if (outcome.status === "needs_clarification") {
          this.rememberCapture({ ...activity, state: "needs_clarification", detail: outcome.question });
          new ClarifyModal(this.app, {
            question: outcome.question,
            options: outcome.options,
            context: outcome.context,
            onSubmit: (answer) => {
              void this.handleCaptureSubmit(payload, true, { clarificationAnswer: answer, id }).catch((err) => {
                new Notice(`Could not continue capture: ${err instanceof Error ? err.message : String(err)}`);
              });
            },
          }).open();
          return;
        }

        // If the worker returned an HTTP 5xx error (e.g. crashed before persisting to inbox),
        // fall back to the local Drive-synced inbox so the capture is never lost.
        if (!outcome.permanent && /^Worker HTTP 5\d\d:/.test(outcome.message)) {
          this.submittedCaptures.delete(id);
          await this.enqueueToOfflineInbox(id, payload);
          return;
        }

        this.rememberCapture({
          ...activity, state: outcome.timedOut ? "timed_out" : "error", detail: outcome.message,
        });
      } catch (err) {
        if (workerConfirmed) return;
        const queue = await this.bridge.getQueue().catch(() => null);
        const accepted = queue?.captures.find((capture) => capture.id === id);
        if (accepted) {
          if (accepted.state !== "queued" && accepted.state !== "processing") {
            this.rememberCapture(accepted);
          }
          return;
        }
        if (workerConfirmed) return;
        if (err instanceof ObsidianHttpTimeoutError) {
          this.rememberCapture({
            ...activity, state: "timed_out", detail: "The worker did not confirm the capture. Check the queue and vault before resubmitting.",
          });
          return;
        }
        console.warn("[obs-companion] Local worker call failed, falling back to inbox:", err);
        this.submittedCaptures.delete(id);
        await this.enqueueToOfflineInbox(id, payload);
      } finally {
        this.captureConfirmations.delete(id);
      }
      return;
    }

    await this.enqueueToOfflineInbox(id, payload);
  }

  private async enqueueToOfflineInbox(id: string, payload: CaptureSubmitPayload): Promise<void> {
    await this.inbox.enqueueCapture({
      id,
      deviceId: this.settings.deviceId,
      source: payload.source,
      text: payload.text,
      audioBytes: payload.audioBytes,
      audioMimeType: payload.audioMimeType,
      file: payload.file,
      retainAudio: Boolean(payload.audioBytes),
      deferCommentary: this.settings.deferCommentary,
      preferredAgent: this.settings.activeAgent,
      translateToEnglish: this.settings.translateToEnglish,
    });

    if (this.settings.syncEnabled && this.settings.googleDrive?.refreshToken) {
      void this.runSyncNow(false);
    }
  }

  async runSyncNow(verbose: boolean): Promise<SyncReport | null> {
    if (this.syncInFlight) {
      if (verbose) new Notice("Sync is already in progress.");
      return null;
    }
    if (!this.settings.googleDrive?.refreshToken) {
      if (verbose) new Notice("Direct Google Drive sync is not connected in plugin settings.");
      return null;
    }

    this.syncInFlight = true;
    this.updateStatusBar("Syncing...");

    try {
      const storage = new GoogleDriveProvider({
        http: this.http,
        credentials: this.settings.googleDrive,
        onCredentialsUpdated: async (updated) => {
          this.settings.googleDrive = updated;
          await this.saveSettings();
        },
      });

      const health = await this.bridge.checkHealth(2500);
      const mergeResolver = health
        ? (req: MergeRequest) => this.bridge.sendMerge({ ...req, agent: this.settings.activeAgent })
        : undefined;

      const extraIgnorePatterns = this.settings.extraIgnorePatterns
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);

      const engine = new SyncEngine({
        fs: this.vaultFs,
        storage,
        deviceId: this.settings.deviceId,
        extraIgnorePatterns,
        mergeResolver,
        log: (m) => console.debug("[obs-companion/sync]", m),
      });

      const report = await engine.sync();

      const changes =
        report.uploaded.length +
        report.downloaded.length +
        report.deletedLocal.length +
        report.deletedRemote.length +
        report.merged.length +
        report.deferredConflicts.length;

      if (verbose || changes > 0 || report.errors.length > 0) {
        const parts: string[] = [];
        if (report.uploaded.length) parts.push(`↑${report.uploaded.length}`);
        if (report.downloaded.length) parts.push(`↓${report.downloaded.length}`);
        if (report.merged.length) parts.push(`AI-merge:${report.merged.length}`);
        if (report.deferredConflicts.length) {
          parts.push(`conflicts→PC:${report.deferredConflicts.length}`);
        }
        if (report.errors.length) parts.push(`errors:${report.errors.length}`);
        new Notice(
          parts.length > 0 ? `Google Drive Sync: ${parts.join(", ")}` : "Google Drive: up to date",
          5000,
        );
      }

      this.updateStatusBar("Synced");
      return report;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.updateStatusBar("Sync error");
      if (verbose) {
        new Notice(`Google Drive Sync error: ${msg}`, 7000);
      } else {
        console.error("[obs-companion] Sync error:", err);
      }
      return null;
    } finally {
      this.syncInFlight = false;
    }
  }
}
