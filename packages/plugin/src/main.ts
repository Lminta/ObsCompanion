import { Notice, Plugin, TFile } from "obsidian";
import type { CaptureRequest, MergeRequest, SyncReport } from "@obs-companion/core";
import {
  GoogleDriveProvider,
  InboxQueue,
  SECRETARY_RULES_FILE,
  SyncEngine,
  buildGoogleAuthUrl,
  bytesToBase64,
  createPkcePair,
  exchangeGoogleAuthCode,
  generateId,
} from "@obs-companion/core";
import { ObsidianVaultFS } from "./adapters/obsidian-fs.ts";
import { ObsidianHttpClient } from "./adapters/obsidian-http.ts";
import { BridgeClient } from "./bridge/client.ts";
import {
  ObsCompanionSettingTab,
  type ObsCompanionSettings,
  createDefaultSettings,
} from "./settings.ts";
import { CaptureModal, type CaptureSubmitPayload } from "./ui/capture-modal.ts";
import { ClarifyModal } from "./ui/clarify-modal.ts";

const DEFAULT_SECRETARY_RULES = `# Правила ИИ-секретаря (ObsCompanion)

Опиши здесь свои предпочтения по организации vault. Агент читает этот файл перед каждой обработкой.

## Структура папок (пример)
- \`Projects/\` — проекты, планы и архитектура
- \`Tasks/\` — списки дел и регулярные задачи
- \`Ideas/\` — идеи и заметки на будущее
- \`Daily/\` — дневниковые и быстрые записи

## Теги и стиль
- Используй теги на русском в нижнем регистре (без дублирования синонимов).
- Всегда проверяй существующие заметки и добавляй релевантные \`[[ссылки]]\`.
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
  private pkceSession: PendingPkceSession | null = null;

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

    // Ribbon button for 1-tap capture on Linux & Android
    this.addRibbonIcon("sparkles", "ObsCompanion: Новая запись секретарю", () => {
      void this.openCaptureModal();
    });

    this.addCommand({
      id: "capture",
      name: "Новая запись ИИ-секретарю",
      callback: () => {
        void this.openCaptureModal();
      },
    });

    this.addCommand({
      id: "sync-now",
      name: "Синхронизировать с Google Drive сейчас",
      callback: () => {
        void this.runSyncNow(true);
      },
    });

    this.addCommand({
      id: "open-rules",
      name: "Открыть / создать правила SECRETARY.md",
      callback: () => {
        void this.openOrCreateSecretaryRules();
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
    this.updateStatusBar("Готов");

    this.restartSyncScheduler();

    if (this.settings.syncEnabled && this.settings.syncOnStartup) {
      window.setTimeout(() => {
        void this.runSyncNow(false);
      }, 2500);
    }
  }

  onunload(): void {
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

  async openOrCreateSecretaryRules(): Promise<void> {
    let file = this.app.vault.getAbstractFileByPath(SECRETARY_RULES_FILE);
    if (!file) {
      file = await this.app.vault.create(SECRETARY_RULES_FILE, DEFAULT_SECRETARY_RULES);
    }
    if (file instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(file);
    }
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
    new Notice("Заверши вход в Google в открывшемся браузере.");
  }

  private async finishBrowserPkceOAuth(params: Record<string, string>): Promise<void> {
    if (!this.pkceSession) {
      new Notice("Нет активной OAuth-сессии ObsCompanion.");
      return;
    }
    const session = this.pkceSession;
    this.pkceSession = null;

    if (params.error) {
      new Notice(`Ошибка Google OAuth: ${params.error}`);
      return;
    }
    if (!params.code || params.state !== session.state) {
      new Notice("Некорректный ответ OAuth (state или code не совпадают).");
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
        new Notice("Google не вернул refresh_token. Попробуй отозвать доступ и войти заново.");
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
      new Notice("Google Drive подключён!");
    } catch (err) {
      new Notice(`Ошибка обмена токена: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async openCaptureModal(): Promise<void> {
    const health = await this.bridge.checkHealth(1200);
    const workerOnline = Boolean(health);
    const audioSupported = this.bridge.isAudioSupported(this.settings.activeAgent);

    new CaptureModal(this.app, {
      activeAgent: this.settings.activeAgent,
      workerOnline,
      audioSupported,
      onSubmit: async (payload) => {
        await this.handleCaptureSubmit(payload, workerOnline);
      },
    }).open();
  }

  private async handleCaptureSubmit(
    payload: CaptureSubmitPayload,
    workerOnline: boolean,
    clarificationAnswer?: string,
    previousId?: string,
  ): Promise<void> {
    const id = previousId ?? generateId("cap");

    if (workerOnline) {
      this.updateStatusBar("Секретарь обрабатывает...");
      const progressNotice = new Notice("ObsCompanion: агент разбирает запись...", 0);

      const req: CaptureRequest = {
        id,
        createdAt: new Date().toISOString(),
        source: payload.source,
        text: payload.text,
        audio:
          payload.audioBytes && payload.audioBytes.byteLength > 0
            ? {
                fileName: `${id}.${payload.audioMimeType?.includes("ogg") ? "ogg" : payload.audioMimeType?.includes("mp4") ? "m4a" : "webm"}`,
                mimeType: payload.audioMimeType ?? "audio/webm",
                base64: bytesToBase64(payload.audioBytes),
              }
            : undefined,
        agent: this.settings.activeAgent,
        clarificationAnswer,
        translateToEnglish: this.settings.translateToEnglish,
        deviceId: this.settings.deviceId,
      };

      try {
        const outcome = await this.bridge.sendCapture(req);
        progressNotice.hide();

        if (outcome.status === "done") {
          const filesCount = outcome.createdFiles.length + outcome.modifiedFiles.length;
          new Notice(
            `Секретарь готов (${filesCount} файл.): ${outcome.summary}`,
            6000,
          );
          this.updateStatusBar("Готов");
          if (this.settings.syncEnabled) {
            void this.runSyncNow(false);
          }
          return;
        }

        if (outcome.status === "needs_clarification") {
          this.updateStatusBar("Ждёт уточнения");
          new ClarifyModal(this.app, {
            question: outcome.question,
            options: outcome.options,
            context: outcome.context,
            onSubmit: (answer) => {
              void this.handleCaptureSubmit(payload, true, answer, id);
            },
          }).open();
          return;
        }

        // Agent returned an error -> fall back to offline inbox queue if Drive sync is enabled
        new Notice(`Ошибка локального агента: ${outcome.message}`, 7000);
        this.updateStatusBar("Ошибка агента");
      } catch (err) {
        progressNotice.hide();
        console.warn("[obs-companion] Local worker call failed, falling back to inbox:", err);
        await this.enqueueToOfflineInbox(id, payload);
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
      preferredAgent: this.settings.activeAgent,
      translateToEnglish: this.settings.translateToEnglish,
    });

    if (this.settings.syncEnabled && this.settings.googleDrive?.refreshToken) {
      new Notice("Агент оффлайн — сохранено в очередь и отправляется на Google Drive...", 4000);
      await this.runSyncNow(false);
    } else {
      new Notice(
        "Агент оффлайн — запись сохранена в .obs-companion/inbox/. Включи Google Drive Sync для авторазбора воркером.",
        6000,
      );
    }
  }

  async runSyncNow(verbose: boolean): Promise<SyncReport | null> {
    if (this.syncInFlight) {
      if (verbose) new Notice("Синхронизация уже выполняется.");
      return null;
    }
    if (!this.settings.googleDrive?.refreshToken) {
      if (verbose) new Notice("Google Drive не подключён. Настрой его в параметрах ObsCompanion.");
      return null;
    }

    this.syncInFlight = true;
    this.updateStatusBar("Синхронизация...");

    try {
      const storage = new GoogleDriveProvider({
        http: this.http,
        credentials: this.settings.googleDrive,
        onCredentialsUpdated: async (updated) => {
          this.settings.googleDrive = updated;
          await this.saveSettings();
        },
      });

      // Check if local worker is available right now to do instant AI 3-way merge
      const health = await this.bridge.checkHealth(1000);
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
        if (report.merged.length) parts.push(`AI-мерж:${report.merged.length}`);
        if (report.deferredConflicts.length) {
          parts.push(`конфликты→ПК:${report.deferredConflicts.length}`);
        }
        if (report.errors.length) parts.push(`ошибки:${report.errors.length}`);
        new Notice(
          parts.length > 0 ? `Google Drive Sync: ${parts.join(", ")}` : "Google Drive: всё актуально",
          5000,
        );
      }

      this.updateStatusBar("Синхр. ОК");
      return report;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.updateStatusBar("Ошибка синка");
      if (verbose) {
        new Notice(`Ошибка Google Drive Sync: ${msg}`, 7000);
      } else {
        console.error("[obs-companion] Sync error:", err);
      }
      return null;
    } finally {
      this.syncInFlight = false;
    }
  }
}
