import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RemoteFileMeta, StorageProvider } from "@obs-companion/core";
import { normalizeVaultPath } from "@obs-companion/core";

export interface RcloneSyncConfig {
  /** Path to rclone binary (defaults to "rclone"). */
  binary?: string;
  /** Dedicated rclone config file so we never touch ~/.config/rclone/rclone.conf. */
  configPath: string;
  /** Remote name inside configPath (e.g. "obs-companion-gdrive"). */
  remoteName: string;
  /** Folder path inside Google Drive (e.g. "ObsCompanion/MyVault"). */
  remoteFolder: string;
}

export function defaultRcloneConfigPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "obs-companion", "rclone.conf");
}

interface RcloneLsJsonEntry {
  Path: string;
  Name: string;
  Size: number;
  ModTime: string;
  IsDir: boolean;
  ID?: string;
  Hashes?: Record<string, string>;
}

function runRclone(
  binary: string,
  args: string[],
  options?: { stdin?: Uint8Array; timeoutMs?: number },
): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["pipe", "pipe", "pipe"] });
    const outChunks: Buffer[] = [];
    let stderr = "";
    const timeoutMs = options?.timeoutMs ?? 120_000;

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3_000).unref();
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(outChunks), stderr });
    });

    if (options?.stdin) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

/**
 * Extracts the OAuth token JSON printed by `rclone authorize "drive"`.
 * Handles both standard `---> ... <---End paste` markers and raw JSON lines.
 */
export function parseRcloneAuthorizeToken(output: string): string {
  const markerMatch = output.match(/--->\s*([\s\S]*?)\s*<---End paste/);
  if (markerMatch) {
    const candidate = markerMatch[1].trim();
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    if (parsed && typeof parsed.access_token === "string") {
      return JSON.stringify(parsed);
    }
  }

  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed.access_token === "string") {
        return JSON.stringify(parsed);
      }
    } catch {
      // keep scanning
    }
  }

  throw new Error("Could not find OAuth token JSON in `rclone authorize` output.");
}

/**
 * Runs `rclone authorize "drive"` (which opens the user's browser with rclone's built-in
 * verified Google OAuth app — zero Client ID / Cloud Console setup!) and stores the
 * resulting Google Drive remote in a dedicated ObsCompanion rclone.conf.
 */
export async function authorizeRcloneGoogleDrive(params: {
  binary?: string;
  configPath?: string;
  remoteName?: string;
  timeoutMs?: number;
}): Promise<{ configPath: string; remoteName: string }> {
  const binary = params.binary || "rclone";
  const configPath = params.configPath || defaultRcloneConfigPath();
  const remoteName = params.remoteName || "obs-companion-gdrive";

  const authRes = await runRclone(binary, ["authorize", "drive"], {
    timeoutMs: params.timeoutMs ?? 180_000,
  });

  if (authRes.code !== 0) {
    throw new Error(
      `rclone authorize failed (exit ${authRes.code}): ${authRes.stderr.trim() || authRes.stdout.toString("utf8").trim()}`,
    );
  }

  const combined = `${authRes.stdout.toString("utf8")}\n${authRes.stderr}`;
  const tokenJson = parseRcloneAuthorizeToken(combined);

  await fs.mkdir(path.dirname(configPath), { recursive: true });

  const createRes = await runRclone(
    binary,
    [
      "--config",
      configPath,
      "config",
      "create",
      remoteName,
      "drive",
      "scope",
      "drive",
      "token",
      tokenJson,
      "--non-interactive",
    ],
    { timeoutMs: 30_000 },
  );

  if (createRes.code !== 0) {
    throw new Error(`rclone config create failed: ${createRes.stderr.trim()}`);
  }

  await fs.chmod(configPath, 0o600).catch(() => {});
  return { configPath, remoteName };
}

export async function isRcloneRemoteConfigured(cfg?: RcloneSyncConfig): Promise<boolean> {
  if (!cfg) return false;
  try {
    const content = await fs.readFile(cfg.configPath, "utf8");
    return content.includes(`[${cfg.remoteName}]`);
  } catch {
    return false;
  }
}

/**
 * StorageProvider backed by `rclone` CLI for zero-Cloud-Console Google Drive sync.
 * Integrates seamlessly with ObsCompanion's 3-way SyncEngine and AI conflict merger.
 */
export class RcloneStorageProvider implements StorageProvider {
  readonly name = "rclone-gdrive";
  private readonly binary: string;
  private readonly configPath: string;
  private readonly remoteName: string;
  private readonly remoteFolder: string;
  private initialized = false;

  constructor(cfg: RcloneSyncConfig) {
    this.binary = cfg.binary || "rclone";
    this.configPath = cfg.configPath;
    this.remoteName = cfg.remoteName;
    this.remoteFolder = normalizeVaultPath(cfg.remoteFolder || "ObsCompanion/Vault");
  }

  private remoteSpec(subPath = ""): string {
    const cleanSub = normalizeVaultPath(subPath);
    const full = cleanSub ? `${this.remoteFolder}/${cleanSub}` : this.remoteFolder;
    return `${this.remoteName}:${full}`;
  }

  private baseArgs(): string[] {
    return ["--config", this.configPath];
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    const res = await runRclone(this.binary, [...this.baseArgs(), "mkdir", this.remoteSpec()]);
    if (res.code !== 0) {
      throw new Error(`rclone mkdir failed: ${res.stderr.trim()}`);
    }
    this.initialized = true;
  }

  async listFiles(): Promise<RemoteFileMeta[]> {
    await this.ensureInitialized();
    const res = await runRclone(this.binary, [
      ...this.baseArgs(),
      "lsjson",
      this.remoteSpec(),
      "--recursive",
      "--fast-list",
      "--files-only",
      "--hash",
      "--no-mimetype",
    ]);

    if (res.code !== 0) {
      throw new Error(`rclone lsjson failed: ${res.stderr.trim()}`);
    }

    const raw = res.stdout.toString("utf8").trim();
    if (!raw) return [];
    const entries = JSON.parse(raw) as RcloneLsJsonEntry[];

    return entries
      .filter((e) => !e.IsDir)
      .map((e) => ({
        id: e.ID || normalizeVaultPath(e.Path),
        path: normalizeVaultPath(e.Path),
        md5: e.Hashes?.md5 || e.Hashes?.MD5,
        size: e.Size ?? 0,
        modifiedTime: e.ModTime ? Date.parse(e.ModTime) : 0,
      }));
  }

  async downloadFile(remote: RemoteFileMeta): Promise<Uint8Array> {
    const res = await runRclone(this.binary, [
      ...this.baseArgs(),
      "cat",
      this.remoteSpec(remote.path),
    ]);
    if (res.code !== 0) {
      throw new Error(`rclone cat failed for ${remote.path}: ${res.stderr.trim()}`);
    }
    return new Uint8Array(res.stdout.buffer, res.stdout.byteOffset, res.stdout.byteLength);
  }

  async uploadFile(
    vaultPath: string,
    data: Uint8Array,
    sha256: string,
    existingId?: string,
  ): Promise<RemoteFileMeta> {
    await this.ensureInitialized();
    const norm = normalizeVaultPath(vaultPath);
    const res = await runRclone(
      this.binary,
      [...this.baseArgs(), "rcat", this.remoteSpec(norm)],
      { stdin: data },
    );
    if (res.code !== 0) {
      throw new Error(`rclone rcat failed for ${norm}: ${res.stderr.trim()}`);
    }

    const md5 = crypto.createHash("md5").update(data).digest("hex");
    return {
      id: existingId || norm,
      path: norm,
      sha256,
      md5,
      size: data.length,
      modifiedTime: Date.now(),
    };
  }

  async deleteFile(remote: RemoteFileMeta): Promise<void> {
    const res = await runRclone(this.binary, [
      ...this.baseArgs(),
      "deletefile",
      this.remoteSpec(remote.path),
    ]);
    // Ignore "not found" errors on delete
    if (res.code !== 0 && !res.stderr.toLowerCase().includes("not found")) {
      throw new Error(`rclone deletefile failed for ${remote.path}: ${res.stderr.trim()}`);
    }
  }
}
