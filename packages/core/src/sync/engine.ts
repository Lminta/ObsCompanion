import { formatNeedsReviewNote } from "../formatting/note-format.ts";
import { InboxQueue, mergeConflictId } from "../inbox/queue.ts";
import type {
  DeferredConflictPackage,
  MergeOutcome,
  MergeRequest,
} from "../types.ts";
import {
  BACKUPS_DIR,
  BASE_CACHE_DIR,
  CONFLICTS_DIR,
  SYNC_STATE_PATH,
} from "../types.ts";
import { sha256Bytes, sha256Text } from "../utils/hash.ts";
import {
  dirnameVaultPath,
  isMarkdownPath,
  isTextSyncPath,
  joinVaultPath,
  normalizeVaultPath,
  shouldIgnoreFromSync,
} from "../utils/path.ts";
import type { RemoteFileMeta, StorageProvider, VaultFS } from "./interfaces.ts";

export interface SyncStateEntry {
  path: string;
  remoteId: string;
  sha256: string;
  remoteMd5?: string;
  remoteModifiedTime: number;
  baseCacheKey?: string;
}

export interface SyncState {
  version: 1;
  lastSyncAt: string;
  entries: Record<string, SyncStateEntry>;
}

export type MergeResolver = (request: MergeRequest) => Promise<MergeOutcome>;

export interface SyncReport {
  startedAt: string;
  finishedAt: string;
  uploaded: string[];
  downloaded: string[];
  deletedLocal: string[];
  deletedRemote: string[];
  merged: string[];
  deferredConflicts: string[];
  needsClarification: Array<{
    filePath: string;
    question: string;
    options?: string[];
    reviewNotePath?: string;
  }>;
  errors: Array<{ path: string; message: string }>;
}

export interface SyncEngineOptions {
  fs: VaultFS;
  storage: StorageProvider;
  deviceId: string;
  extraIgnorePatterns?: string[];
  /** Optional AI merge callback. If omitted, markdown conflicts are queued in `.obs-companion/conflicts/`. */
  mergeResolver?: MergeResolver;
  /** Optional logger callback. */
  log?: (msg: string) => void;
}

function conflictSiblingPath(vaultPath: string, deviceId: string, stamp: string): string {
  const dot = vaultPath.lastIndexOf(".");
  const slash = vaultPath.lastIndexOf("/");
  const safeDevice = deviceId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "device";
  if (dot > slash) {
    return `${vaultPath.slice(0, dot)} (conflict ${safeDevice} ${stamp})${vaultPath.slice(dot)}`;
  }
  return `${vaultPath} (conflict ${safeDevice} ${stamp})`;
}

export class SyncEngine {
  private readonly fs: VaultFS;
  private readonly storage: StorageProvider;
  private readonly deviceId: string;
  private readonly extraIgnorePatterns: string[];
  private readonly mergeResolver?: MergeResolver;
  private readonly log: (msg: string) => void;
  private readonly inbox: InboxQueue;
  private running = false;

  constructor(opts: SyncEngineOptions) {
    this.fs = opts.fs;
    this.storage = opts.storage;
    this.deviceId = opts.deviceId;
    this.extraIgnorePatterns = opts.extraIgnorePatterns ?? [];
    this.mergeResolver = opts.mergeResolver;
    this.log = opts.log ?? (() => {});
    this.inbox = new InboxQueue(opts.fs);
  }

  isRunning(): boolean {
    return this.running;
  }

  private async loadState(): Promise<SyncState> {
    if (!(await this.fs.exists(SYNC_STATE_PATH))) {
      return { version: 1, lastSyncAt: "", entries: {} };
    }
    try {
      const raw = await this.fs.readText(SYNC_STATE_PATH);
      const parsed = JSON.parse(raw) as SyncState;
      if (parsed && parsed.version === 1 && parsed.entries) {
        return parsed;
      }
    } catch {
      this.log("Warning: sync-state.json unreadable, rebuilding baseline state.");
    }
    return { version: 1, lastSyncAt: "", entries: {} };
  }

  private async saveState(state: SyncState): Promise<void> {
    state.lastSyncAt = new Date().toISOString();
    await this.fs.ensureDir(dirnameVaultPath(SYNC_STATE_PATH));
    await this.fs.writeText(SYNC_STATE_PATH, JSON.stringify(state, null, 2));
  }

  private baseCachePathFor(vaultPath: string): { key: string; cachePath: string } {
    const key = sha256Text(vaultPath);
    return { key, cachePath: joinVaultPath(BASE_CACHE_DIR, `${key}.txt`) };
  }

  private async saveBaseSnapshot(vaultPath: string, content: string): Promise<string> {
    const { key, cachePath } = this.baseCachePathFor(vaultPath);
    await this.fs.ensureDir(BASE_CACHE_DIR);
    await this.fs.writeText(cachePath, content);
    return key;
  }

  private async loadBaseSnapshot(entry?: SyncStateEntry): Promise<string | undefined> {
    if (!entry?.baseCacheKey) return undefined;
    const cachePath = joinVaultPath(BASE_CACHE_DIR, `${entry.baseCacheKey}.txt`);
    if (!(await this.fs.exists(cachePath))) return undefined;
    return this.fs.readText(cachePath);
  }

  private async deleteBaseSnapshot(entry?: SyncStateEntry): Promise<void> {
    if (!entry?.baseCacheKey) return;
    const cachePath = joinVaultPath(BASE_CACHE_DIR, `${entry.baseCacheKey}.txt`);
    if (await this.fs.exists(cachePath)) {
      await this.fs.deleteFile(cachePath);
    }
  }

  private async saveConflictBackups(
    vaultPath: string,
    localBytes: Uint8Array,
    remoteBytes: Uint8Array,
    stamp: string,
  ): Promise<{ localBackupPath: string; remoteBackupPath: string }> {
    const backupDir = joinVaultPath(BACKUPS_DIR, stamp, dirnameVaultPath(vaultPath));
    await this.fs.ensureDir(backupDir);
    const localBackupPath = joinVaultPath(BACKUPS_DIR, stamp, `${vaultPath}.local`);
    const remoteBackupPath = joinVaultPath(BACKUPS_DIR, stamp, `${vaultPath}.remote`);
    await this.fs.writeBinary(localBackupPath, localBytes);
    await this.fs.writeBinary(remoteBackupPath, remoteBytes);
    return { localBackupPath, remoteBackupPath };
  }

  async sync(): Promise<SyncReport> {
    if (this.running) {
      throw new Error("Sync is already in progress.");
    }
    this.running = true;

    const startedAt = new Date().toISOString();
    const report: SyncReport = {
      startedAt,
      finishedAt: startedAt,
      uploaded: [],
      downloaded: [],
      deletedLocal: [],
      deletedRemote: [],
      merged: [],
      deferredConflicts: [],
      needsClarification: [],
      errors: [],
    };

    try {
      await this.storage.ensureInitialized();
      const state = await this.loadState();

      // 1. Gather local & remote snapshots
      const localStats = await this.fs.listFiles();
      const localMap = new Map<string, { size: number; mtime: number }>();
      for (const f of localStats) {
        const norm = normalizeVaultPath(f.path);
        if (shouldIgnoreFromSync(norm, this.extraIgnorePatterns)) continue;
        localMap.set(norm, { size: f.size, mtime: f.mtime });
      }

      const remoteFiles = await this.storage.listFiles();
      const remoteMap = new Map<string, RemoteFileMeta>();
      for (const rf of remoteFiles) {
        const norm = normalizeVaultPath(rf.path);
        if (shouldIgnoreFromSync(norm, this.extraIgnorePatterns)) continue;
        // If Drive has duplicates with the same path, prefer the most recently modified
        const existing = remoteMap.get(norm);
        if (!existing || rf.modifiedTime > existing.modifiedTime) {
          remoteMap.set(norm, { ...rf, path: norm });
        }
      }

      const allPaths = new Set<string>([
        ...localMap.keys(),
        ...remoteMap.keys(),
        ...Object.keys(state.entries),
      ]);

      const decoder = new TextDecoder();
      const encoder = new TextEncoder();

      for (const path of Array.from(allPaths).sort()) {
        if (shouldIgnoreFromSync(path, this.extraIgnorePatterns)) continue;
        const hasLocal = localMap.has(path);
        const remote = remoteMap.get(path);
        const prev = state.entries[path];

        try {
          if (hasLocal && !remote) {
            const localBytes = await this.fs.readBinary(path);
            const localHash = sha256Bytes(localBytes);

            if (prev && prev.sha256 === localHash) {
              // Unchanged locally, deleted remotely -> propagate deletion locally
              await this.fs.deleteFile(path);
              await this.deleteBaseSnapshot(prev);
              delete state.entries[path];
              report.deletedLocal.push(path);
            } else {
              // New local file or locally modified after remote delete -> upload
              const uploaded = await this.storage.uploadFile(path, localBytes, localHash);
              const baseCacheKey = isTextSyncPath(path)
                ? await this.saveBaseSnapshot(path, decoder.decode(localBytes))
                : undefined;
              state.entries[path] = {
                path,
                remoteId: uploaded.id,
                sha256: localHash,
                remoteMd5: uploaded.md5,
                remoteModifiedTime: uploaded.modifiedTime,
                baseCacheKey,
              };
              report.uploaded.push(path);
            }
          } else if (!hasLocal && remote) {
            // Determine if remote is unchanged since last sync (via sha256 or md5 fast path)
            let remoteBytes: Uint8Array | undefined;
            const remoteUnchangedByMd5 = Boolean(
              prev && remote.md5 && prev.remoteMd5 && prev.remoteMd5 === remote.md5,
            );
            let remoteHash = remote.sha256 ?? (remoteUnchangedByMd5 ? prev?.sha256 : undefined);
            if (!remoteHash) {
              remoteBytes = await this.storage.downloadFile(remote);
              remoteHash = sha256Bytes(remoteBytes);
            }

            if (prev && prev.sha256 === remoteHash) {
              // Unchanged remotely, deleted locally -> propagate deletion to Drive
              await this.storage.deleteFile(remote);
              await this.deleteBaseSnapshot(prev);
              delete state.entries[path];
              report.deletedRemote.push(path);
            } else {
              // New remote file or remotely modified after local delete -> download
              const bytes = remoteBytes ?? (await this.storage.downloadFile(remote));
              await this.fs.ensureDir(dirnameVaultPath(path));
              await this.fs.writeBinary(path, bytes);
              const hash = sha256Bytes(bytes);
              const baseCacheKey = isTextSyncPath(path)
                ? await this.saveBaseSnapshot(path, decoder.decode(bytes))
                : undefined;
              state.entries[path] = {
                path,
                remoteId: remote.id,
                sha256: hash,
                remoteMd5: remote.md5,
                remoteModifiedTime: remote.modifiedTime,
                baseCacheKey,
              };
              report.downloaded.push(path);
            }
          } else if (hasLocal && remote) {
            const localBytes = await this.fs.readBinary(path);
            const localHash = sha256Bytes(localBytes);

            let remoteBytes: Uint8Array | undefined;
            const remoteUnchangedByMd5 = Boolean(
              prev && remote.md5 && prev.remoteMd5 && prev.remoteMd5 === remote.md5,
            );
            let remoteHash = remote.sha256 ?? (remoteUnchangedByMd5 ? prev?.sha256 : undefined);
            if (!remoteHash) {
              remoteBytes = await this.storage.downloadFile(remote);
              remoteHash = sha256Bytes(remoteBytes);
            }

            if (localHash === remoteHash) {
              // In sync! Refresh state/base-cache if missing
              let baseCacheKey = prev?.baseCacheKey;
              if (isTextSyncPath(path) && !baseCacheKey) {
                baseCacheKey = await this.saveBaseSnapshot(path, decoder.decode(localBytes));
              }
              state.entries[path] = {
                path,
                remoteId: remote.id,
                sha256: localHash,
                remoteMd5: remote.md5 ?? prev?.remoteMd5,
                remoteModifiedTime: remote.modifiedTime,
                baseCacheKey,
              };
              continue;
            }

            const localChanged = !prev || prev.sha256 !== localHash;
            const remoteChanged = !prev || prev.sha256 !== remoteHash;

            if (localChanged && !remoteChanged) {
              // Only local changed -> upload
              const uploaded = await this.storage.uploadFile(
                path,
                localBytes,
                localHash,
                remote.id,
              );
              const baseCacheKey = isTextSyncPath(path)
                ? await this.saveBaseSnapshot(path, decoder.decode(localBytes))
                : undefined;
              state.entries[path] = {
                path,
                remoteId: uploaded.id,
                sha256: localHash,
                remoteMd5: uploaded.md5,
                remoteModifiedTime: uploaded.modifiedTime,
                baseCacheKey,
              };
              report.uploaded.push(path);
            } else if (!localChanged && remoteChanged) {
              // Only remote changed -> download
              const bytes = remoteBytes ?? (await this.storage.downloadFile(remote));
              await this.fs.writeBinary(path, bytes);
              const hash = sha256Bytes(bytes);
              const baseCacheKey = isTextSyncPath(path)
                ? await this.saveBaseSnapshot(path, decoder.decode(bytes))
                : undefined;
              state.entries[path] = {
                path,
                remoteId: remote.id,
                sha256: hash,
                remoteMd5: remote.md5,
                remoteModifiedTime: remote.modifiedTime,
                baseCacheKey,
              };
              report.downloaded.push(path);
            } else {
              // TRUE CONFLICT: both sides diverged!
              const rBytes = remoteBytes ?? (await this.storage.downloadFile(remote));
              const markdown = isMarkdownPath(path);
              const localText = markdown ? decoder.decode(localBytes) : "";
              const remoteText = markdown ? decoder.decode(rBytes) : "";
              const conflictId = markdown ? mergeConflictId({ filePath: path, localContent: localText, remoteContent: remoteText }) : undefined;
              if (conflictId) {
                const pendingPath = joinVaultPath(CONFLICTS_DIR, `${conflictId}.json`);
                if (remoteMap.has(pendingPath) || await this.fs.exists(pendingPath)) continue;
              }
              const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
              const backups = await this.saveConflictBackups(path, localBytes, rBytes, stamp);

              if (!conflictId) {
                // Binary or non-markdown: preserve both without invoking AI
                const sibling = conflictSiblingPath(path, this.deviceId, stamp);
                await this.fs.writeBinary(sibling, rBytes);
                const siblingHash = sha256Bytes(rBytes);
                const uploadedSibling = await this.storage.uploadFile(sibling, rBytes, siblingHash);
                state.entries[sibling] = {
                  path: sibling,
                  remoteId: uploadedSibling.id,
                  sha256: siblingHash,
                  remoteMd5: uploadedSibling.md5,
                  remoteModifiedTime: uploadedSibling.modifiedTime,
                };
                // Upload local as canonical
                const uploadedLocal = await this.storage.uploadFile(
                  path,
                  localBytes,
                  localHash,
                  remote.id,
                );
                state.entries[path] = {
                  path,
                  remoteId: uploadedLocal.id,
                  sha256: localHash,
                  remoteMd5: uploadedLocal.md5,
                  remoteModifiedTime: uploadedLocal.modifiedTime,
                };
                report.uploaded.push(path, sibling);
                continue;
              }

              // Markdown conflict -> 3-way AI merge (or defer to PC worker via Google Drive)
              const baseContent = await this.loadBaseSnapshot(prev);

              let handled = false;
              if (this.mergeResolver) {
                const outcome = await this.mergeResolver({
                  id: conflictId,
                  filePath: path,
                  baseContent,
                  localContent: localText,
                  remoteContent: remoteText,
                });

                if (outcome.status === "merged") {
                  const mergedBytes = encoder.encode(outcome.mergedContent);
                  const mergedHash = sha256Bytes(mergedBytes);
                  await this.fs.writeText(path, outcome.mergedContent);
                  const uploaded = await this.storage.uploadFile(
                    path,
                    mergedBytes,
                    mergedHash,
                    remote.id,
                  );
                  const baseCacheKey = await this.saveBaseSnapshot(path, outcome.mergedContent);
                  state.entries[path] = {
                    path,
                    remoteId: uploaded.id,
                    sha256: mergedHash,
                    remoteMd5: uploaded.md5,
                    remoteModifiedTime: uploaded.modifiedTime,
                    baseCacheKey,
                  };
                  report.merged.push(path);
                  handled = true;
                } else if (outcome.status === "needs_clarification") {
                  const review = formatNeedsReviewNote({
                    id: conflictId,
                    createdAt: new Date().toISOString(),
                    question: outcome.question,
                    options: outcome.options,
                    context:
                      outcome.context ??
                      `Sync conflict on file \`${path}\`. Backups saved to \`${backups.localBackupPath}\` and \`${backups.remoteBackupPath}\`.`,
                    relatedFilePath: path,
                  });
                  await this.fs.ensureDir(dirnameVaultPath(review.path));
                  await this.fs.writeText(review.path, review.content);
                  report.needsClarification.push({
                    filePath: path,
                    question: outcome.question,
                    options: outcome.options,
                    reviewNotePath: review.path,
                  });
                  handled = true;
                }
              }

              if (!handled) {
                // Local worker unavailable or failed -> save deferred conflict package & upload to Drive
                const pkg: DeferredConflictPackage = {
                  version: 1,
                  id: conflictId,
                  createdAt: new Date().toISOString(),
                  deviceId: this.deviceId,
                  filePath: path,
                  baseContent,
                  localContent: localText,
                  remoteContent: remoteText,
                  localBackupPath: backups.localBackupPath,
                  remoteBackupPath: backups.remoteBackupPath,
                };
                const pkgPath = await this.inbox.enqueueConflict(pkg);
                const pkgBytes = await this.fs.readBinary(pkgPath);
                const pkgHash = sha256Bytes(pkgBytes);
                const uploadedPkg = await this.storage.uploadFile(pkgPath, pkgBytes, pkgHash);
                state.entries[pkgPath] = {
                  path: pkgPath,
                  remoteId: uploadedPkg.id,
                  sha256: pkgHash,
                  remoteMd5: uploadedPkg.md5,
                  remoteModifiedTime: uploadedPkg.modifiedTime,
                };
                report.deferredConflicts.push(path);
              }
            }
          } else {
            // Neither local nor remote exists anymore -> clean up state
            await this.deleteBaseSnapshot(prev);
            delete state.entries[path];
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          report.errors.push({ path, message });
          this.log(`Sync error on ${path}: ${message}`);
        }
      }

      await this.saveState(state);
    } finally {
      report.finishedAt = new Date().toISOString();
      this.running = false;
    }

    return report;
  }
}
