import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { MergeOutcome, MergeRequest } from "@obs-companion/core";
import {
  BACKUPS_DIR,
  OBS_COMPANION_DIR,
  dirnameVaultPath,
  isMarkdownPath,
  joinVaultPath,
  normalizeVaultPath,
  sha256Bytes,
  shouldIgnoreFromSync,
} from "@obs-companion/core";
import { NodeVaultFS } from "../node-adapters.ts";

export interface OmalauncherConfig {
  /** Path to the `omalauncher` CLI binary (defaults to "/usr/local/bin/omalauncher"). */
  binary?: string;
  /** Name of the Android folder permitted in Omalauncher Permissions (e.g. "ObsidianVault"). */
  androidVaultFolder: string;
  /** Automatically ingest Android Share Sheet drops from `~/Downloads/shared-*.txt`. */
  watchShareSheet?: boolean;
  /** Override Downloads directory (used in tests; defaults to ~/Downloads). */
  downloadsDir?: string;
}

export interface OmalauncherBridgeState {
  version: 1;
  lastSyncAt: string;
  /** Last synced SHA-256 hash per vault-relative file path. */
  files: Record<string, string>;
}

export interface OmalauncherSyncReport {
  pulledFromAndroid: string[];
  pushedToAndroid: string[];
  merged: string[];
  errors: string[];
}

export const OMALAUNCHER_STATE_PATH = `${OBS_COMPANION_DIR}/omalauncher-state.json`;

function runCmd(
  binary: string,
  args: string[],
  timeoutMs = 120_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3_000).unref();
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      stdout += c;
    });
    child.stderr.on("data", (c: string) => {
      stderr += c;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Parses output of `omalauncher folders` into a clean list of permitted folder names.
 * Supports Omalauncher's JSON format (`[{"name":"lminta's mind"}]`, `["Vault"]`)
 * as well as fallback line-by-line text output while preserving spaces/apostrophes in names.
 */
export function parseOmalauncherFolders(stdout: string): string[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  // 1. Primary format: JSON array (e.g. `[{"name":"lminta's mind"}]` or `["lminta's mind"]`)
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const items = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { folders?: unknown[] }).folders)
          ? (parsed as { folders: unknown[] }).folders
          : [];
      const names: string[] = [];
      for (const item of items) {
        const name =
          typeof item === "string"
            ? item.trim()
            : item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string"
              ? (item as { name: string }).name.trim()
              : "";
        const clean = name.replace(/\/+$/, "");
        if (clean && !names.includes(clean)) {
          names.push(clean);
        }
      }
      if (names.length > 0 || trimmed === "[]") {
        return names;
      }
    } catch {
      // Fall through to line-based parsing
    }
  }

  // 2. Fallback: plain text lines (preserving spaces inside folder names)
  const folders: string[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const cleaned = rawLine
      .replace(/^[\s•*\-]+/, "")
      .trim()
      .replace(/\/+$/, "");
    if (!cleaned) continue;
    if (/^(no\b|none\b)/i.test(cleaned)) continue;
    if (!folders.includes(cleaned)) {
      folders.push(cleaned);
    }
  }
  return folders;
}

export async function listOmalauncherFolders(binary = "omalauncher"): Promise<string[]> {
  try {
    const res = await runCmd(binary, ["folders"], 10_000);
    if (res.code !== 0) return [];
    return parseOmalauncherFolders(res.stdout);
  } catch {
    return [];
  }
}

async function listFilesRecursive(rootDir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === ".git") continue;
      out.push(...(await listFilesRecursive(abs, rel)));
    } else if (entry.isFile()) {
      out.push(normalizeVaultPath(rel));
    }
  }
  return out;
}

/**
 * Two-way bridge between the Omalauncher Linux vault workspace (where agents + rclone run)
 * and the Android Obsidian vault folder permitted in Omalauncher Settings -> Permissions.
 *
 * Uses only documented Omalauncher CLI primitives:
 *   - `omalauncher get <androidFolder> <stagingDir>`
 *   - `omalauncher put <localFile> <androidFolder[/subdir]>`
 */
export class OmalauncherFolderBridge {
  private readonly binary: string;
  private readonly androidFolder: string;
  private readonly vaultFs: NodeVaultFS;
  private readonly extraIgnorePatterns: string[];
  private readonly mergeResolver?: (req: MergeRequest) => Promise<MergeOutcome>;
  private readonly log: (msg: string) => void;

  constructor(params: {
    config: OmalauncherConfig;
    vaultFs: NodeVaultFS;
    extraIgnorePatterns?: string[];
    mergeResolver?: (req: MergeRequest) => Promise<MergeOutcome>;
    log?: (msg: string) => void;
  }) {
    this.binary = params.config.binary || "omalauncher";
    this.androidFolder = params.config.androidVaultFolder.replace(/^\/+|\/+$/g, "");
    this.vaultFs = params.vaultFs;
    this.extraIgnorePatterns = params.extraIgnorePatterns ?? [];
    this.mergeResolver = params.mergeResolver;
    this.log = params.log ?? (() => {});
  }

  private async loadState(): Promise<OmalauncherBridgeState> {
    if (!(await this.vaultFs.exists(OMALAUNCHER_STATE_PATH))) {
      return { version: 1, lastSyncAt: "", files: {} };
    }
    try {
      const parsed = JSON.parse(
        await this.vaultFs.readText(OMALAUNCHER_STATE_PATH),
      ) as OmalauncherBridgeState;
      if (parsed && parsed.version === 1 && parsed.files) {
        return parsed;
      }
    } catch {
      // Rebuild baseline state
    }
    return { version: 1, lastSyncAt: "", files: {} };
  }

  private async saveState(state: OmalauncherBridgeState): Promise<void> {
    state.lastSyncAt = new Date().toISOString();
    await this.vaultFs.ensureDir(dirnameVaultPath(OMALAUNCHER_STATE_PATH));
    await this.vaultFs.writeText(OMALAUNCHER_STATE_PATH, JSON.stringify(state, null, 2));
  }

  /**
   * Pulls latest edits from the permitted Android folder into the Linux workspace.
   * Resolves Markdown conflicts via AI merge when both sides changed since last bridge sync.
   */
  async pullFromAndroid(): Promise<OmalauncherSyncReport> {
    const report: OmalauncherSyncReport = {
      pulledFromAndroid: [],
      pushedToAndroid: [],
      merged: [],
      errors: [],
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "obs-omalauncher-get-"));
    try {
      const res = await runCmd(this.binary, ["get", this.androidFolder, tmpDir], 180_000);
      if (res.code !== 0) {
        report.errors.push(`omalauncher get failed: ${res.stderr.trim() || res.stdout.trim()}`);
        return report;
      }

      // `omalauncher get Folder tmpDir` may copy into tmpDir/Folder or directly into tmpDir
      const nestedRoot = path.join(tmpDir, path.basename(this.androidFolder));
      const stagingRoot = await fs
        .stat(nestedRoot)
        .then((s) => (s.isDirectory() ? nestedRoot : tmpDir))
        .catch(() => tmpDir);

      const state = await this.loadState();
      const androidFiles = await listFilesRecursive(stagingRoot);
      const decoder = new TextDecoder();

      for (const relPath of androidFiles) {
        if (relPath === OMALAUNCHER_STATE_PATH) continue;
        if (shouldIgnoreFromSync(relPath, this.extraIgnorePatterns)) continue;

        const androidAbs = path.join(stagingRoot, relPath);
        const androidBytes = new Uint8Array(await fs.readFile(androidAbs));
        const androidHash = sha256Bytes(androidBytes);
        const prevHash = state.files[relPath];
        const existsLocally = await this.vaultFs.exists(relPath);

        if (!existsLocally) {
          await this.vaultFs.writeBinary(relPath, androidBytes);
          state.files[relPath] = androidHash;
          report.pulledFromAndroid.push(relPath);
          continue;
        }

        const localBytes = await this.vaultFs.readBinary(relPath);
        const localHash = sha256Bytes(localBytes);
        if (localHash === androidHash) {
          state.files[relPath] = localHash;
          continue;
        }

        const androidChanged = !prevHash || prevHash !== androidHash;
        const localChanged = !prevHash || prevHash !== localHash;

        if (androidChanged && !localChanged) {
          await this.vaultFs.writeBinary(relPath, androidBytes);
          state.files[relPath] = androidHash;
          report.pulledFromAndroid.push(relPath);
        } else if (androidChanged && localChanged && isMarkdownPath(relPath) && this.mergeResolver) {
          const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
          await this.vaultFs.writeBinary(
            joinVaultPath(BACKUPS_DIR, stamp, `${relPath}.linux`),
            localBytes,
          );
          await this.vaultFs.writeBinary(
            joinVaultPath(BACKUPS_DIR, stamp, `${relPath}.android`),
            androidBytes,
          );

          const outcome = await this.mergeResolver({
            id: `omalauncher-merge-${Date.now().toString(36)}`,
            filePath: relPath,
            localContent: decoder.decode(localBytes),
            remoteContent: decoder.decode(androidBytes),
          });
          if (outcome.status === "merged") {
            await this.vaultFs.writeText(relPath, outcome.mergedContent);
            // Leave state hash as previous so pushToAndroid pushes merged content back to Android
            report.merged.push(relPath);
          }
        }
      }

      await this.saveState(state);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }

    return report;
  }

  private readonly knownDirs = new Set<string>([""]);

  /**
   * Lists entries of a directory on Android via `omalauncher ls`.
   * Returns parsed entries `[{ name, dir }]`, or null if the path does not exist.
   */
  private async listAndroidEntries(
    relDir: string,
  ): Promise<Array<{ name: string; dir: boolean }> | null> {
    const norm = normalizeVaultPath(relDir);
    const target = norm ? `${this.androidFolder}/${norm}` : this.androidFolder;
    const res = await runCmd(this.binary, ["ls", target], 20_000);
    if (res.code !== 0) return null;
    try {
      const parsed = JSON.parse(res.stdout.trim()) as Array<{ name?: string; dir?: boolean }>;
      if (!Array.isArray(parsed)) return null;
      return parsed
        .filter((e) => typeof e.name === "string")
        .map((e) => ({ name: e.name!, dir: Boolean(e.dir) }));
    } catch {
      return null;
    }
  }

  /** Checks whether `relPath` on Android is `"dir"`, `"file"`, or `"missing"`. */
  private async getAndroidEntryKind(relPath: string): Promise<"dir" | "file" | "missing"> {
    const norm = normalizeVaultPath(relPath);
    if (!norm) return "dir";
    if (this.knownDirs.has(norm)) return "dir";

    const parent = dirnameVaultPath(norm);
    const name = path.basename(norm);
    const entries = await this.listAndroidEntries(parent);
    if (!entries) return "missing";
    const found = entries.find((e) => e.name === name);
    if (!found) return "missing";
    if (found.dir) {
      this.knownDirs.add(norm);
      return "dir";
    }
    return "file";
  }

  /**
   * Pushes a single file to `<androidFolder>/<relPath>`, checking ancestor directories first
   * via `omalauncher ls` so `omalauncher put` NEVER turns a missing directory name into a file
   * (standard `cp` semantics).
   */
  private async putFileWithAutoParents(absFile: string, relPath: string): Promise<void> {
    const norm = normalizeVaultPath(relPath);
    const parentDir = dirnameVaultPath(norm);

    if (!parentDir) {
      const res = await runCmd(this.binary, ["put", absFile, this.androidFolder], 60_000);
      if (res.code !== 0) {
        throw new Error(`omalauncher put failed for ${norm}: ${(res.stderr || res.stdout).trim()}`);
      }
      return;
    }

    const parentKind = await this.getAndroidEntryKind(parentDir);
    if (parentKind === "dir") {
      const res = await runCmd(
        this.binary,
        ["put", absFile, `${this.androidFolder}/${parentDir}`],
        60_000,
      );
      if (res.code !== 0) {
        throw new Error(`omalauncher put failed for ${norm}: ${(res.stderr || res.stdout).trim()}`);
      }
      return;
    }

    if (parentKind === "file") {
      // Attempt cleanup of a stray file blocking directory creation (e.g. from an older build)
      const rmRes = await runCmd(
        this.binary,
        ["rm", `${this.androidFolder}/${parentDir}`],
        20_000,
      );
      if (rmRes.code !== 0) {
        throw new Error(
          `A stray file exists at '${this.androidFolder}/${parentDir}' blocking directory creation. Delete that file on Android and retry.`,
        );
      }
    }

    // Find the deepest existing ancestor directory on Android
    const segments = parentDir.split("/");
    let existingDepth = 0;
    for (let d = segments.length - 1; d >= 1; d--) {
      const candidate = segments.slice(0, d).join("/");
      if ((await this.getAndroidEntryKind(candidate)) === "dir") {
        existingDepth = d;
        break;
      }
    }

    const existingPrefix = segments.slice(0, existingDepth).join("/");
    const missingSubtree = segments.slice(existingDepth);
    const targetDest = existingPrefix
      ? `${this.androidFolder}/${existingPrefix}`
      : this.androidFolder;

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "obs-omalauncher-put-"));
    try {
      const stagedDir = path.join(tmpDir, ...missingSubtree);
      await fs.mkdir(stagedDir, { recursive: true });
      await fs.copyFile(absFile, path.join(stagedDir, path.basename(norm)));

      const topToPush = path.join(tmpDir, missingSubtree[0]);
      const res = await runCmd(this.binary, ["put", topToPush, targetDest], 60_000);
      if (res.code !== 0) {
        throw new Error(`omalauncher put failed for ${norm}: ${(res.stderr || res.stdout).trim()}`);
      }

      // Mark newly created ancestor directories as known
      for (let d = existingDepth + 1; d <= segments.length; d++) {
        this.knownDirs.add(segments.slice(0, d).join("/"));
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Pushes only newly created or modified files from the Linux vault workspace back
   * to the permitted Android Obsidian folder via `omalauncher put`.
   */
  async pushToAndroid(): Promise<OmalauncherSyncReport> {
    const report: OmalauncherSyncReport = {
      pulledFromAndroid: [],
      pushedToAndroid: [],
      merged: [],
      errors: [],
    };

    const state = await this.loadState();
    const localStats = await this.vaultFs.listFiles();

    for (const stat of localStats) {
      const relPath = normalizeVaultPath(stat.path);
      if (relPath === OMALAUNCHER_STATE_PATH) continue;
      if (shouldIgnoreFromSync(relPath, this.extraIgnorePatterns)) continue;

      const bytes = await this.vaultFs.readBinary(relPath);
      const hash = sha256Bytes(bytes);
      if (state.files[relPath] === hash) continue;

      const absPath = this.vaultFs.resolvePath(relPath);
      try {
        await this.putFileWithAutoParents(absPath, relPath);
        state.files[relPath] = hash;
        report.pushedToAndroid.push(relPath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        report.errors.push(msg);
        this.log(msg);
      }
    }

    await this.saveState(state);
    return report;
  }

  /**
   * Pushes the Obsidian plugin files (`manifest.json`, `main.js`, `styles.css`, `data.json`,
   * `community-plugins.json`) directly into the Android Obsidian vault via `omalauncher put`,
   * automatically creating `.obsidian/plugins/obs-companion` when missing.
   */
  async pushPluginToAndroid(localPluginDir: string, communityPluginsPath: string): Promise<void> {
    for (const fileName of ["manifest.json", "main.js", "styles.css", "data.json"]) {
      const abs = path.join(localPluginDir, fileName);
      await this.putFileWithAutoParents(abs, `.obsidian/plugins/obs-companion/${fileName}`);
    }
    await this.putFileWithAutoParents(communityPluginsPath, ".obsidian/community-plugins.json");
  }
}

/**
 * Finds unprocessed Android Share Sheet drops (`~/Downloads/shared-*.txt`) created when the
 * user shares text or links to Omalauncher from any Android app.
 */
export async function listPendingOmalauncherShares(
  downloadsDir = path.join(os.homedir(), "Downloads"),
): Promise<Array<{ absPath: string; fileName: string; content: string }>> {
  const results: Array<{ absPath: string; fileName: string; content: string }> = [];
  let entries;
  try {
    entries = await fs.readdir(downloadsDir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/^shared-.*\.txt$/i.test(entry.name)) continue;
    const absPath = path.join(downloadsDir, entry.name);
    try {
      const content = (await fs.readFile(absPath, "utf8")).trim();
      if (content) {
        results.push({ absPath, fileName: entry.name, content });
      }
    } catch {
      // skip unreadable file
    }
  }

  results.sort((a, b) => a.fileName.localeCompare(b.fileName));
  return results;
}

export async function archiveProcessedOmalauncherShare(
  absPath: string,
  downloadsDir = path.join(os.homedir(), "Downloads"),
): Promise<void> {
  const archiveDir = path.join(downloadsDir, ".obs-companion-processed");
  await fs.mkdir(archiveDir, { recursive: true });
  await fs.rename(absPath, path.join(archiveDir, path.basename(absPath)));
}
