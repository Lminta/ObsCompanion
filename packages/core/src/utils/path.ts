import {
  ANDROID_DELETIONS_PATH,
  AGENT_ATTEMPTS_DIR,
  BACKUPS_DIR,
  BASE_CACHE_DIR,
  CAPTURE_SOURCES_DIR,
  COMMENTARY_DIR,
  OBS_COMPANION_DIR,
  OMALAUNCHER_STATE_PATH,
  SYNC_STATE_PATH,
} from "../types.ts";

/** Normalize a vault-relative path to POSIX forward slashes with no leading slash. */
export function normalizeVaultPath(rawPath: string): string {
  const normalized = rawPath
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");

  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  for (const seg of segments) {
    if (seg === "..") {
      throw new Error(`Invalid vault path (path traversal denied): ${rawPath}`);
    }
  }
  return segments.join("/");
}

export function dirnameVaultPath(vaultPath: string): string {
  const norm = normalizeVaultPath(vaultPath);
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? "" : norm.slice(0, idx);
}

export function basenameVaultPath(vaultPath: string): string {
  const norm = normalizeVaultPath(vaultPath);
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? norm : norm.slice(idx + 1);
}

export function joinVaultPath(...parts: string[]): string {
  return normalizeVaultPath(parts.filter(Boolean).join("/"));
}

export function isMarkdownPath(vaultPath: string): boolean {
  const lower = vaultPath.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown");
}

export function isTextSyncPath(vaultPath: string): boolean {
  const lower = vaultPath.toLowerCase();
  return (
    lower.endsWith(".md") ||
    lower.endsWith(".markdown") ||
    lower.endsWith(".txt") ||
    lower.endsWith(".json") ||
    lower.endsWith(".canvas") ||
    lower.endsWith(".yaml") ||
    lower.endsWith(".yml")
  );
}

const DEFAULT_IGNORED_PREFIXES = [
  ".git/",
  ".trash/",
  `${BACKUPS_DIR}/`,
  `${BASE_CACHE_DIR}/`,
  `${COMMENTARY_DIR}/`,
  `${AGENT_ATTEMPTS_DIR}/`,
  ".obsidian/plugins/obs-companion/",
];

const DEFAULT_IGNORED_EXACT = new Set<string>([
  ANDROID_DELETIONS_PATH,
  SYNC_STATE_PATH,
  OMALAUNCHER_STATE_PATH,
  ".DS_Store",
  "Thumbs.db",
]);

/**
 * Determines whether a vault-relative path should be excluded from cloud sync.
 * Note: `.obs-companion/inbox/` and `.obs-companion/conflicts/` ARE synced on purpose
 * so mobile/offline devices can queue tasks and conflicts for the PC worker.
 */
export function shouldIgnoreFromSync(vaultPath: string, extraIgnorePatterns: string[] = []): boolean {
  const norm = normalizeVaultPath(vaultPath);
  if (!norm) return true;
  if (DEFAULT_IGNORED_EXACT.has(norm)) return true;
  if (norm.startsWith(`${CAPTURE_SOURCES_DIR}/`) && norm.split("/")[2]?.startsWith(".upload-")) return true;
  if (dirnameVaultPath(norm) === OBS_COMPANION_DIR &&
      /^omalauncher-state \(conflict .+\)\.json$/.test(basenameVaultPath(norm))) {
    return true;
  }

  for (const prefix of DEFAULT_IGNORED_PREFIXES) {
    if (norm.startsWith(prefix) || `${norm}/` === prefix) {
      return true;
    }
  }

  // Obsidian workspace/volatile files change constantly on every click and should not sync
  if (
    norm === ".obsidian/workspace.json" ||
    norm === ".obsidian/workspace-mobile.json" ||
    norm.startsWith(".obsidian/cache/")
  ) {
    return true;
  }

  for (const pattern of extraIgnorePatterns) {
    const trimmed = pattern.trim();
    if (!trimmed) continue;
    const clean = normalizeVaultPath(trimmed);
    if (norm === clean || norm.startsWith(`${clean}/`)) {
      return true;
    }
  }

  return false;
}
