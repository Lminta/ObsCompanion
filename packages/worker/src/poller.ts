import type {
  AgentOutcome,
  CaptureActivity,
  CaptureRequest,
  MergeOutcome,
  MergeRequest,
  StorageProvider,
  SyncReport,
  WorkerQueueResponse,
} from "@obs-companion/core";
import {
  GoogleDriveProvider,
  InboxQueue,
  SyncEngine,
  base64ToBytes,
  basenameVaultPath,
  describeCapture,
  dirnameVaultPath,
  formatNeedsReviewNote,
  generateId,
  mergeConflictId,
  retainedSourcePath,
} from "@obs-companion/core";
import type { AgentRegistry } from "./agents/registry.ts";
import { AgentAttempts } from "./agent-attempts.ts";
import { originalSourceLink } from "./capture-notes.ts";
import type { WorkerConfig } from "./config.ts";
import { saveWorkerConfig } from "./config.ts";
import { DeferredCommentary } from "./deferred-commentary.ts";
import { NodeHttpClient, NodeVaultFS } from "./node-adapters.ts";
import {
  OmalauncherFolderBridge,
  archiveProcessedOmalauncherShare,
  listPendingOmalauncherShares,
} from "./sync/omalauncher.ts";
import { RcloneStorageProvider } from "./sync/rclone.ts";

export interface PollCycleResult {
  syncReport?: SyncReport;
  processedInbox: string[];
  resolvedConflicts: string[];
  reviewNotesCreated: string[];
  errors: string[];
}

/** Default exponential backoff delays before automatic retries on the same worker: 15m, 1h, 4h. */
export const DEFAULT_CAPTURE_RETRY_BACKOFF_MS = [
  15 * 60_000,
  60 * 60_000,
  4 * 60 * 60_000,
];

export class WorkerRuntime {
  readonly config: WorkerConfig;
  readonly configPath?: string;
  readonly vaultFs: NodeVaultFS;
  readonly inbox: InboxQueue;
  readonly registry: AgentRegistry;
  readonly syncEngine?: SyncEngine;
  readonly omalauncherBridge?: OmalauncherFolderBridge;
  private readonly log: (msg: string) => void;
  private readonly retryBackoffMs: number[];
  private lockPromise: Promise<void> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private syncing = false;
  private readonly captureActivity = new Map<string, CaptureActivity>();
  private readonly commentary: DeferredCommentary;
  private readonly attempts: AgentAttempts;
  private commentaryInFlight = false;
  private commentaryRequested = false;

  constructor(params: {
    config: WorkerConfig;
    configPath?: string;
    registry: AgentRegistry;
    storage?: StorageProvider;
    retryBackoffMs?: number[];
    log?: (msg: string) => void;
  }) {
    this.config = params.config;
    this.configPath = params.configPath;
    this.registry = params.registry;
    this.vaultFs = new NodeVaultFS(params.config.vaultPath);
    this.inbox = new InboxQueue(this.vaultFs);
    this.commentary = new DeferredCommentary(this.vaultFs, this.registry);
    this.attempts = new AgentAttempts(this.vaultFs);
    this.retryBackoffMs = params.retryBackoffMs ?? DEFAULT_CAPTURE_RETRY_BACKOFF_MS;
    this.log = params.log ?? ((msg) => console.log(`[obs-worker] ${msg}`));

    const storage =
      params.storage ??
      (params.config.rclone
        ? new RcloneStorageProvider(params.config.rclone)
        : params.config.googleDrive
          ? new GoogleDriveProvider({
              http: new NodeHttpClient(),
              credentials: params.config.googleDrive,
              onCredentialsUpdated: async (updated) => {
                this.config.googleDrive = updated;
                if (this.configPath) {
                  await saveWorkerConfig(this.config, this.configPath);
                }
              },
            })
          : undefined);

    if (storage) {
      this.syncEngine = new SyncEngine({
        fs: this.vaultFs,
        storage,
        deviceId: params.config.deviceId,
        extraIgnorePatterns: params.config.extraIgnorePatterns,
        mergeResolver: (req) => this.processSyncMerge(req),
        log: this.log,
      });
    }

    if (params.config.omalauncher?.androidVaultFolder) {
      this.omalauncherBridge = new OmalauncherFolderBridge({
        config: params.config.omalauncher,
        vaultFs: this.vaultFs,
        extraIgnorePatterns: params.config.extraIgnorePatterns,
        mergeResolver: (req) => this.processSyncMerge(req),
        log: this.log,
      });
    }
  }

  /** Serializes vault/sync/agent operations so HTTP requests and background polling never collide. */
  withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lockPromise;
    let release!: () => void;
    this.lockPromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(fn).finally(() => release());
  }

  async getQueue(): Promise<WorkerQueueResponse> {
    const inbox = await this.inbox.listPendingCaptures();
    const captures = new Map(await Promise.all(inbox.map(async ({ item }) => {
      const last = await this.attempts.read<CaptureActivity>(`capture:${item.id}`);
      const activity = describeCapture(item, item.preferredAgent ?? this.config.activeAgent);
      return [item.id, last === null ? {
        ...activity, state: "error" as const, detail: "Previous attempt was interrupted. Retry paused worker jobs to resume.",
      } : last ?? activity] as const;
    })));
    for (const { capture } of await this.commentary.pending().catch(() => [])) captures.set(capture.id, capture);
    for (const [id, activity] of this.captureActivity) captures.set(id, activity);
    return { captures: [...captures.values()], syncing: this.syncing };
  }

  runDirectCapture(request: CaptureRequest, uploadMs?: number): Promise<AgentOutcome> {
    const receivedAt = Date.now();
    this.rememberCapture(describeCapture(request, request.agent ?? this.config.activeAgent));
    return this.withLock(async () => {
      const outcome = await this.processCapture(request, receivedAt, uploadMs);
      if (outcome.status === "done") {
        await this.omalauncherBridge?.pushToAndroid().catch(() => {});
        await this.syncVault().catch((err) => this.log(`Post-capture sync error: ${err}`));
      } else if (outcome.status === "error" && !outcome.permanent) {
        // Persist failed direct captures into the durable Drive-synced inbox so they survive
        // restarts, retry automatically with backoff here, or get picked up by another worker.
        try {
          await this.persistFailedDirectCapture(request, outcome.message);
          await this.omalauncherBridge?.pushToAndroid().catch(() => {});
          await this.syncVault().catch((err) => this.log(`Failed-capture queue sync error: ${err}`));
        } catch (err) {
          this.log(`Could not persist failed capture ${request.id} to inbox: ${err}`);
        }
      }
      return outcome;
    }).finally(() => this.scheduleCommentary());
  }

  private async persistFailedDirectCapture(request: CaptureRequest, errorMessage: string): Promise<void> {
    await this.inbox.enqueueCapture({
      id: request.id,
      createdAt: request.createdAt,
      deviceId: request.deviceId,
      source: request.source,
      text: request.text,
      audioBase64: request.audio?.base64,
      audioMimeType: request.audio?.mimeType,
      file: request.file?.base64
        ? {
            fileName: request.file.fileName,
            mimeType: request.file.mimeType,
            bytes: base64ToBytes(request.file.base64),
          }
        : undefined,
      retainAudio: request.retainAudio,
      deferCommentary: request.deferCommentary,
      preferredAgent: request.agent ?? this.config.activeAgent,
      translateToEnglish: request.translateToEnglish ?? this.config.translateToEnglish,
    });
    const key = `capture:${request.id}`;
    const capture = this.captureActivity.get(request.id) ??
      describeCapture(request, request.agent ?? this.config.activeAgent);
    await this.recordFailedCaptureAttempt(key, capture, errorMessage, 0);
    this.log(`Saved failed direct capture ${request.id} to inbox for retry: ${errorMessage}`);
  }

  private async recordFailedCaptureAttempt(
    key: string,
    capture: CaptureActivity,
    errorMessage: string,
    previousAttempts: number,
  ): Promise<CaptureActivity> {
    const attemptCount = previousAttempts + 1;
    const delayMs = this.retryBackoffMs[attemptCount - 1];
    const nextRetryAt = delayMs !== undefined ? new Date(Date.now() + delayMs).toISOString() : undefined;
    const suffix = nextRetryAt
      ? `Queued for automatic retry (attempt ${attemptCount}/${this.retryBackoffMs.length}).`
      : "Automatic retries paused.";
    const recorded: CaptureActivity = {
      ...capture,
      state: capture.state === "timed_out" ? "timed_out" : "error",
      attemptCount,
      nextRetryAt,
      detail: `${errorMessage} ${suffix}`,
    };
    await this.attempts.finish(key, recorded);
    this.rememberCapture(recorded);
    return recorded;
  }

  private rememberCapture(activity: CaptureActivity): void {
    this.captureActivity.delete(activity.id);
    this.captureActivity.set(activity.id, activity);
    let finished = [...this.captureActivity.values()].filter(
      ({ state }) => state !== "queued" && state !== "processing",
    ).length;
    for (const [id, capture] of this.captureActivity) {
      if (finished <= 40) break;
      if (capture.state === "queued" || capture.state === "processing") continue;
      this.captureActivity.delete(id);
      finished--;
    }
  }

  private async processCapture(request: CaptureRequest, queuedAt = Date.parse(request.createdAt), uploadMs?: number): Promise<AgentOutcome> {
    const started = Date.now();
    const capture: CaptureActivity = {
      ...describeCapture(request, request.agent ?? this.config.activeAgent),
      startedAt: new Date(started).toISOString(),
      timings: { queueMs: Number.isFinite(queuedAt) ? Math.max(0, started - queuedAt) : undefined, uploadMs },
    };
    this.rememberCapture({ ...capture, state: "processing" });
    let outcome: AgentOutcome;
    try {
      outcome = await this.registry.processCapture(request, (agentMs) => {
        capture.timings = { ...capture.timings, agentMs };
      });
    } catch (err) {
      outcome = { status: "error", message: err instanceof Error ? err.message : String(err) };
    }
    switch (outcome.status) {
      case "done": {
        const complete: CaptureActivity = { ...capture, state: "done", detail: outcome.summary };
        if (request.deferCommentary !== false) {
          try {
            complete.commentary = await this.commentary.enqueue(complete, outcome) ? "queued" : "omitted";
          } catch (err) {
            complete.commentary = "error";
            this.log(`Could not queue commentary for ${request.id}: ${err}`);
          }
        }
        this.rememberCapture(complete);
        break;
      }
      case "needs_clarification":
        this.rememberCapture({ ...capture, state: outcome.status, detail: outcome.question });
        break;
      case "error":
        this.rememberCapture({
          ...capture, state: outcome.timedOut ? "timed_out" : "error", detail: outcome.message,
        });
        break;
    }
    return outcome;
  }

  private scheduleCommentary(): void {
    if (this.commentaryInFlight) {
      this.commentaryRequested = true;
      return;
    }
    this.commentaryInFlight = true;
    void this.runIdleCommentary().catch((err) => this.log(`Batch review error: ${err}`)).finally(() => {
      this.commentaryInFlight = false;
      if (this.commentaryRequested) {
        this.commentaryRequested = false;
        this.scheduleCommentary();
      }
    });
  }

  private async runIdleCommentary(): Promise<void> {
    const batch = await this.withLock(async () => {
      const pending = await this.commentary.pending();
      if (!pending.length) return;
      const inbox = await this.inbox.listPendingCaptures();
      for (const { item } of inbox) {
        if (await this.attempts.read(`capture:${item.id}`) === undefined) return;
      }
      const notes = await this.commentary.prepare(pending);
      if ([...this.captureActivity.values()].some(({ state }) => state === "queued" || state === "processing")) return;
      const jobs = await this.commentary.claim(pending);
      if (!jobs.length) return;
      for (const { capture } of jobs) this.rememberCapture({ ...capture, commentary: "processing" });
      return { jobs, notes };
    });
    if (!batch) return;

    const { jobs, notes } = batch;
    let updated: Set<string> | undefined;
    try {
      // The single review drafts against a snapshot, so new captures can proceed.
      const review = await this.commentary.generate(notes, jobs[0].capture.agent);
      await this.withLock(async () => {
        updated = await this.commentary.apply(jobs, notes, review);
        if (updated.size) {
          await this.omalauncherBridge?.pushToAndroid().catch((err) => this.log(`Batch review Android sync error: ${err}`));
          await this.syncVault().catch((err) => this.log(`Batch review Drive sync error: ${err}`));
        }
      });
    } catch (err) {
      this.log(`Batch review failed for ${jobs.length} captures: ${err}`);
    } finally {
      for (const job of jobs) {
        const status = !updated ? "error" : job.notes.some((path) => updated?.has(path)) ? "done" : "omitted";
        this.rememberCapture({ ...job.capture, commentary: status });
        await this.commentary.finish(job).catch((err) => this.log(`Could not clear a completed batch review: ${err}`));
      }
    }
  }

  async processSyncMerge(request: MergeRequest, retryFailed = false): Promise<MergeOutcome> {
    const key = mergeConflictId(request);
    const previous = await this.attempts.read<MergeOutcome>(key);
    if (previous !== undefined && (!retryFailed || (previous && previous.status !== "error"))) {
      return previous ?? { status: "error", message: "The previous merge attempt was interrupted." };
    }
    if (!await this.attempts.begin(key, retryFailed && previous !== undefined)) {
      return { status: "error", message: "This conflict already has an attempt." };
    }
    let outcome: MergeOutcome;
    try {
      outcome = await this.registry.processMerge(request);
    } catch (err) {
      outcome = { status: "error", message: err instanceof Error ? err.message : String(err) };
    }
    await this.attempts.finish(key, outcome);
    return outcome;
  }

  private async syncVault(): Promise<SyncReport | undefined> {
    if (!this.syncEngine) return;
    this.syncing = true;
    const started = Date.now();
    try {
      const report = await this.syncEngine.sync();
      const elapsed = (Date.now() - started) / 1000;
      if (report.uploaded.length || report.downloaded.length || report.errors.length || elapsed >= 30) {
        this.log(
          `Drive sync finished in ${elapsed.toFixed(1)}s (${report.downloaded.length} downloaded, ` +
          `${report.uploaded.length} uploaded, ${report.errors.length} errors)`,
        );
      }
      return report;
    } finally {
      this.syncing = false;
    }
  }

  async runPollCycle(retryFailed = false): Promise<PollCycleResult> {
    return this.withLock(async () => {
      const result: PollCycleResult = {
        processedInbox: [],
        resolvedConflicts: [],
        reviewNotesCreated: [],
        errors: [],
      };

      // 0. If running inside Omalauncher, pull latest edits from Android Obsidian folder
      //    and ingest any Android Share Sheet drops (`~/Downloads/shared-*.txt`)
      if (this.omalauncherBridge) {
        try {
          const pullRes = await this.omalauncherBridge.pullFromAndroid();
          result.errors.push(...pullRes.errors);
        } catch (err) {
          result.errors.push(
            `Omalauncher pull error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (this.config.omalauncher?.watchShareSheet) {
        const shares = await listPendingOmalauncherShares(this.config.omalauncher.downloadsDir);
        for (const share of shares) {
          try {
            await this.inbox.enqueueCapture({
              id: generateId("share"),
              deviceId: `${this.config.deviceId}-share`,
              source: "text",
              text: share.content,
              preferredAgent: this.config.activeAgent,
              translateToEnglish: this.config.translateToEnglish,
            });
            await archiveProcessedOmalauncherShare(
              share.absPath,
              this.config.omalauncher.downloadsDir,
            );
            this.log(`Ingested Android Share Sheet file: ${share.fileName}`);
          } catch (err) {
            result.errors.push(
              `Share ingest error (${share.fileName}): ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }

      // 1. Pull latest changes from Google Drive
      if (this.syncEngine) {
        try {
          result.syncReport = await this.syncVault();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result.errors.push(`Sync error: ${msg}`);
          this.log(`Sync error: ${msg}`);
        }
      }

      let mutatedVault = false;

      // 2. Resolve deferred conflicts queued by offline devices (e.g. Android without worker)
      const pendingConflicts = await this.inbox.listPendingConflicts();
      const retriedConflicts = new Set<string>();
      for (const { path: conflictPath, pkg } of pendingConflicts) {
        try {
          const key = mergeConflictId(pkg);
          const retry = retryFailed && !retriedConflicts.has(key);
          retriedConflicts.add(key);
          const last = await this.attempts.read<MergeOutcome>(key);
          if (last !== undefined && !retry && last?.status !== "merged" && last?.status !== "needs_clarification") continue;
          if (await this.vaultFs.exists(pkg.filePath)) {
            const current = await this.vaultFs.readText(pkg.filePath);
            if (last?.status === "merged" && current === last.mergedContent) {
              await this.inbox.removeConflict(conflictPath);
              mutatedVault = true;
              continue;
            }
            if (current !== pkg.localContent && current !== pkg.remoteContent) continue;
          }
          this.log(`Resolving deferred conflict for ${pkg.filePath} (${pkg.id})`);
          const outcome = await this.processSyncMerge(pkg, retry);

          if (outcome.status === "merged") {
            if (await this.vaultFs.exists(pkg.filePath)) {
              const current = await this.vaultFs.readText(pkg.filePath);
              if (current !== pkg.localContent && current !== pkg.remoteContent && current !== outcome.mergedContent) continue;
            }
            await this.vaultFs.ensureDir(dirnameVaultPath(pkg.filePath));
            await this.vaultFs.writeText(pkg.filePath, outcome.mergedContent);
            await this.inbox.removeConflict(conflictPath);
            result.resolvedConflicts.push(pkg.filePath);
            mutatedVault = true;
          } else if (outcome.status === "needs_clarification") {
            const review = formatNeedsReviewNote({
              id: pkg.id,
              createdAt: new Date().toISOString(),
              question: outcome.question,
              options: outcome.options,
              context:
                outcome.context ??
                `Deferred sync conflict on \`${pkg.filePath}\` from device \`${pkg.deviceId}\`.`,
              relatedFilePath: pkg.filePath,
            });
            await this.vaultFs.ensureDir(dirnameVaultPath(review.path));
            await this.vaultFs.writeText(review.path, review.content);
            await this.inbox.removeConflict(conflictPath);
            result.reviewNotesCreated.push(review.path);
            mutatedVault = true;
          } else {
            result.errors.push(`Merge failed for ${pkg.filePath}: ${outcome.message}`);
            this.log(`Merge paused for ${pkg.filePath} (${pkg.id}): ${outcome.message}`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result.errors.push(`Conflict error on ${pkg.filePath}: ${msg}`);
        }
      }

      // 3. Process queued raw captures from `.obs-companion/inbox/`
      const pendingInbox = await this.inbox.listCaptures();
      const seenCaptures = new Set<string>();
      for (const { path: jsonPath, item, completed } of pendingInbox) {
        try {
          if (completed) {
            await this.inbox.removeCapture(jsonPath, item);
            mutatedVault = true;
            continue;
          }
          if (seenCaptures.has(item.id)) continue;
          seenCaptures.add(item.id);
          const key = `capture:${item.id}`;
          const last = await this.attempts.read<CaptureActivity>(key);
          if (last?.state === "done" || last?.state === "needs_clarification") {
            await this.inbox.completeCapture(jsonPath, item);
            mutatedVault = true;
            continue;
          }
          const retryDue = Boolean(
            last &&
              (last.state === "error" || last.state === "timed_out") &&
              last.nextRetryAt &&
              Date.parse(last.nextRetryAt) <= Date.now(),
          );
          if (last !== undefined && !retryFailed && !retryDue) continue;
          const attachment = item.file?.vaultPath ?? item.audioVaultPath;
          if (attachment && !(await this.vaultFs.exists(attachment))) continue;
          if (!await this.attempts.begin(key, last !== undefined)) continue;
          this.log(`Processing inbox capture ${item.id} (${item.source} from ${item.deviceId})`);
          const outcome = await this.processCapture({
            id: item.id,
            createdAt: item.createdAt,
            source: item.source,
            text: item.text,
            audio: item.audioVaultPath
              ? {
                  fileName: basenameVaultPath(item.audioVaultPath),
                  mimeType: item.audioMimeType ?? "audio/webm",
                  vaultPath: item.audioVaultPath,
                }
              : undefined,
            file: item.file,
            retainAudio: item.retainAudio,
            deferCommentary: item.deferCommentary,
            agent: item.preferredAgent,
            translateToEnglish: item.translateToEnglish ?? this.config.translateToEnglish,
            deviceId: item.deviceId,
          });

          if (outcome.status === "done") {
            await this.attempts.finish(key, this.captureActivity.get(item.id)!);
            await this.inbox.completeCapture(jsonPath, item);
            result.processedInbox.push(item.id);
            mutatedVault = true;
            this.log(`Inbox capture ${item.id} done: ${outcome.summary}`);
          } else if (outcome.status === "needs_clarification") {
            const review = formatNeedsReviewNote({
              id: item.id,
              createdAt: item.createdAt,
              question: outcome.question,
              options: outcome.options,
              context: outcome.context,
              rawText: item.text,
              source: item.source,
            });
            await this.vaultFs.ensureDir(dirnameVaultPath(review.path));
            const originalName = item.file?.fileName ?? (item.retainAudio && item.audioVaultPath ? basenameVaultPath(item.audioVaultPath) : undefined);
            const original = originalName && retainedSourcePath(item.id, originalName);
            const link = original && await this.vaultFs.exists(original) ? `\n${originalSourceLink(original)}\n` : "";
            await this.vaultFs.writeText(review.path, review.content + link);
            await this.attempts.finish(key, this.captureActivity.get(item.id)!);
            await this.inbox.completeCapture(jsonPath, item);
            result.reviewNotesCreated.push(review.path);
            mutatedVault = true;
          } else {
            const capture = this.captureActivity.get(item.id)!;
            const prevAttempts = retryFailed ? 0 : (last?.attemptCount ?? (last !== undefined ? 1 : 0));
            const recorded = await this.recordFailedCaptureAttempt(
              key,
              capture,
              outcome.message,
              prevAttempts,
            );
            result.errors.push(`Capture ${item.id} failed: ${outcome.message}`);
            this.log(
              `Capture ${item.id} ${recorded.nextRetryAt ? `scheduled for retry at ${recorded.nextRetryAt}` : "paused"} (kept in inbox): ${outcome.message}`,
            );
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result.errors.push(`Capture ${item.id} error: ${msg}`);
        }
      }

      // 4. Push processed results back to Google Drive immediately
      if (mutatedVault && this.syncEngine) {
        try {
          result.syncReport = await this.syncVault();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result.errors.push(`Post-process sync error: ${msg}`);
        }
      }

      // 5. Push any new/updated files back to the Android Obsidian folder via Omalauncher
      if (this.omalauncherBridge) {
        try {
          const pushRes = await this.omalauncherBridge.pushToAndroid();
          result.errors.push(...pushRes.errors);
        } catch (err) {
          result.errors.push(
            `Omalauncher push error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      return result;
    }).finally(() => this.scheduleCommentary());
  }

  startPolling(): void {
    if (this.timer) return;
    const intervalMs = Math.max(10, this.config.pollIntervalSeconds) * 1000;
    this.log(`Starting background poller every ${this.config.pollIntervalSeconds}s`);
    const schedule = (delay: number) => {
      const timer = setTimeout(async () => {
        const started = Date.now();
        try {
          await this.runPollCycle();
        } catch (err) {
          this.log(`Background poll failed: ${err}`);
        }
        if (this.timer === timer) schedule(Math.max(0, intervalMs - (Date.now() - started)));
      }, delay).unref();
      this.timer = timer;
    };
    schedule(1500);
  }

  stopPolling(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
