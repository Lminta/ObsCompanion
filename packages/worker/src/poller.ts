import type { StorageProvider, SyncReport } from "@obs-companion/core";
import {
  GoogleDriveProvider,
  InboxQueue,
  SyncEngine,
  basenameVaultPath,
  dirnameVaultPath,
  formatNeedsReviewNote,
  generateId,
} from "@obs-companion/core";
import type { AgentRegistry } from "./agents/registry.ts";
import type { WorkerConfig } from "./config.ts";
import { saveWorkerConfig } from "./config.ts";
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

export class WorkerRuntime {
  readonly config: WorkerConfig;
  readonly configPath?: string;
  readonly vaultFs: NodeVaultFS;
  readonly inbox: InboxQueue;
  readonly registry: AgentRegistry;
  readonly syncEngine?: SyncEngine;
  readonly omalauncherBridge?: OmalauncherFolderBridge;
  private readonly log: (msg: string) => void;
  private lockPromise: Promise<void> = Promise.resolve();
  private timer?: NodeJS.Timeout;

  constructor(params: {
    config: WorkerConfig;
    configPath?: string;
    registry: AgentRegistry;
    storage?: StorageProvider;
    log?: (msg: string) => void;
  }) {
    this.config = params.config;
    this.configPath = params.configPath;
    this.registry = params.registry;
    this.vaultFs = new NodeVaultFS(params.config.vaultPath);
    this.inbox = new InboxQueue(this.vaultFs);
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
        mergeResolver: (req) => this.registry.processMerge(req),
        log: this.log,
      });
    }

    if (params.config.omalauncher?.androidVaultFolder) {
      this.omalauncherBridge = new OmalauncherFolderBridge({
        config: params.config.omalauncher,
        vaultFs: this.vaultFs,
        extraIgnorePatterns: params.config.extraIgnorePatterns,
        mergeResolver: (req) => this.registry.processMerge(req),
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

  async runPollCycle(): Promise<PollCycleResult> {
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
          result.syncReport = await this.syncEngine.sync();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result.errors.push(`Sync error: ${msg}`);
          this.log(`Sync error: ${msg}`);
        }
      }

      let mutatedVault = false;

      // 2. Resolve deferred conflicts queued by offline devices (e.g. Android without worker)
      const pendingConflicts = await this.inbox.listPendingConflicts();
      for (const { path: conflictPath, pkg } of pendingConflicts) {
        try {
          this.log(`Resolving deferred conflict for ${pkg.filePath} (${pkg.id})`);
          const outcome = await this.registry.processMerge({
            id: pkg.id,
            filePath: pkg.filePath,
            baseContent: pkg.baseContent,
            localContent: pkg.localContent,
            remoteContent: pkg.remoteContent,
          });

          if (outcome.status === "merged") {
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
                `Отложенный конфликт файла \`${pkg.filePath}\` с устройства \`${pkg.deviceId}\`.`,
              relatedFilePath: pkg.filePath,
            });
            await this.vaultFs.ensureDir(dirnameVaultPath(review.path));
            await this.vaultFs.writeText(review.path, review.content);
            await this.inbox.removeConflict(conflictPath);
            result.reviewNotesCreated.push(review.path);
            mutatedVault = true;
          } else {
            result.errors.push(`Merge failed for ${pkg.filePath}: ${outcome.message}`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result.errors.push(`Conflict error on ${pkg.filePath}: ${msg}`);
        }
      }

      // 3. Process queued raw captures from `.obs-companion/inbox/`
      const pendingInbox = await this.inbox.listPendingCaptures();
      for (const { path: jsonPath, item } of pendingInbox) {
        try {
          this.log(`Processing inbox capture ${item.id} (${item.source} from ${item.deviceId})`);
          const outcome = await this.registry.processCapture({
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
            agent: item.preferredAgent,
            translateToEnglish: item.translateToEnglish ?? this.config.translateToEnglish,
            deviceId: item.deviceId,
          });

          if (outcome.status === "done") {
            await this.inbox.removeCapture(jsonPath, item);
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
            await this.vaultFs.writeText(review.path, review.content);
            await this.inbox.removeCapture(jsonPath, item);
            result.reviewNotesCreated.push(review.path);
            mutatedVault = true;
          } else {
            result.errors.push(`Capture ${item.id} failed: ${outcome.message}`);
            this.log(`Capture ${item.id} failed (kept in inbox): ${outcome.message}`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result.errors.push(`Capture ${item.id} error: ${msg}`);
        }
      }

      // 4. Push processed results back to Google Drive immediately
      if (mutatedVault && this.syncEngine) {
        try {
          result.syncReport = await this.syncEngine.sync();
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
    });
  }

  startPolling(): void {
    if (this.timer) return;
    const intervalMs = Math.max(10, this.config.pollIntervalSeconds) * 1000;
    this.log(`Starting background poller every ${this.config.pollIntervalSeconds}s`);
    // Kick off first pass shortly after startup
    setTimeout(() => {
      void this.runPollCycle();
    }, 1500).unref();

    this.timer = setInterval(() => {
      void this.runPollCycle();
    }, intervalMs);
    this.timer.unref();
  }

  stopPolling(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
