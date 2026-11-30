/**
 * Platform-agnostic filesystem and HTTP interfaces used by SyncEngine,
 * GoogleDriveProvider, and InboxQueue.
 *
 * Implemented by:
 *  - ObsidianVaultFS + ObsidianHttpClient in @obs-companion/plugin (Linux & Android)
 *  - NodeVaultFS + NodeHttpClient in @obs-companion/worker (Linux PC & Omalauncher Arch proot)
 */

export interface VaultFileStat {
  path: string;
  size: number;
  mtime: number;
}

export interface VaultFS {
  /** List files recursively, optionally starting in a vault-relative directory. */
  listFiles(vaultDir?: string): Promise<VaultFileStat[]>;
  exists(vaultPath: string): Promise<boolean>;
  readBinary(vaultPath: string): Promise<Uint8Array>;
  readText(vaultPath: string): Promise<string>;
  writeBinary(vaultPath: string, data: Uint8Array): Promise<void>;
  writeText(vaultPath: string, content: string): Promise<void>;
  deleteFile(vaultPath: string): Promise<void>;
  ensureDir(vaultDir: string): Promise<void>;
}

export interface HttpRequest {
  url: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs?: number;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  text(): string;
  json<T = unknown>(): T;
}

export interface HttpClient {
  request(req: HttpRequest): Promise<HttpResponse>;
}

export interface RemoteFileMeta {
  /** Storage-provider unique ID (Google Drive file ID). */
  id: string;
  /** Vault-relative POSIX path. */
  path: string;
  /** Content checksum if provided by storage (Google Drive md5Checksum or custom appProperties sha256). */
  sha256?: string;
  md5?: string;
  size: number;
  modifiedTime: number;
}

export interface StorageProvider {
  readonly name: string;
  ensureInitialized(): Promise<void>;
  listFiles(): Promise<RemoteFileMeta[]>;
  downloadFile(remote: RemoteFileMeta): Promise<Uint8Array>;
  uploadFile(
    vaultPath: string,
    data: Uint8Array,
    sha256: string,
    existingId?: string,
  ): Promise<RemoteFileMeta>;
  deleteFile(remote: RemoteFileMeta): Promise<void>;
}
