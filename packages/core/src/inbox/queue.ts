import type { VaultFS } from "../sync/interfaces.ts";
import type {
  AgentId,
  CaptureActivity,
  CaptureSource,
  DeferredConflictPackage,
  InboxItem,
  MergeRequest,
} from "../types.ts";
import { CAPTURE_RECEIPTS_DIR, CONFLICTS_DIR, INBOX_DIR } from "../types.ts";
import { base64ToBytes, generateId, sha256Text } from "../utils/hash.ts";
import { joinVaultPath, normalizeVaultPath } from "../utils/path.ts";

export function mergeConflictId(request: Pick<MergeRequest, "filePath" | "localContent" | "remoteContent">): string {
  const versions = [sha256Text(request.localContent), sha256Text(request.remoteContent)].sort();
  return `merge-${sha256Text(JSON.stringify([normalizeVaultPath(request.filePath), ...versions]))}`;
}

function mimeToExt(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("webm")) return "webm";
  if (lower.includes("ogg")) return "ogg";
  if (lower.includes("mp4") || lower.includes("m4a")) return "m4a";
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  if (lower.includes("wav")) return "wav";
  return "bin";
}

export function describeCapture(item: Pick<InboxItem, "id" | "createdAt" | "text" | "source" | "file">, agent?: AgentId): CaptureActivity {
  return {
    id: item.id,
    createdAt: item.createdAt,
    title: item.text?.trim().replace(/\s+/g, " ").slice(0, 96) ||
      item.file?.fileName || (item.source === "voice" ? "Voice capture" : "Text capture"),
    agent,
    state: "queued",
  };
}

export class InboxQueue {
  private readonly fs: VaultFS;

  constructor(fs: VaultFS) {
    this.fs = fs;
  }

  /** Save a raw capture into `.obs-companion/inbox/` for async processing via Google Drive. */
  async enqueueCapture(params: {
    id?: string;
    createdAt?: string;
    deviceId: string;
    source: CaptureSource;
    text?: string;
    audioBytes?: Uint8Array;
    audioBase64?: string;
    audioMimeType?: string;
    file?: { fileName: string; mimeType?: string; bytes: Uint8Array };
    retainAudio?: boolean;
    deferCommentary?: boolean;
    preferredAgent?: AgentId;
    translateToEnglish?: boolean;
  }): Promise<{ item: InboxItem; jsonPath: string }> {
    const id = params.id ?? generateId("cap");
    const createdAt = params.createdAt ?? new Date().toISOString();
    await this.fs.ensureDir(INBOX_DIR);

    let audioVaultPath: string | undefined;
    const audioBytes =
      params.audioBytes ??
      (params.audioBase64 ? base64ToBytes(params.audioBase64) : undefined);

    if (audioBytes && audioBytes.length > 0) {
      const ext = mimeToExt(params.audioMimeType ?? "audio/webm");
      audioVaultPath = joinVaultPath(INBOX_DIR, `${id}.${ext}`);
      await this.fs.writeBinary(audioVaultPath, audioBytes);
    }

    const filePath = params.file && joinVaultPath(INBOX_DIR, `${sha256Text(id)}.source`);
    if (filePath && params.file) await this.fs.writeBinary(filePath, params.file.bytes);

    const item: InboxItem = {
      version: params.file ? 2 : 1,
      id,
      createdAt,
      deviceId: params.deviceId,
      source: params.source,
      text: params.text,
      audioVaultPath,
      audioMimeType: params.audioMimeType,
      file: params.file && { fileName: params.file.fileName, mimeType: params.file.mimeType, vaultPath: filePath },
      retainAudio: params.retainAudio,
      deferCommentary: params.deferCommentary,
      preferredAgent: params.preferredAgent,
      translateToEnglish: params.translateToEnglish,
    };

    const jsonPath = joinVaultPath(INBOX_DIR, `${id}.json`);
    try {
      await this.fs.writeText(jsonPath, JSON.stringify(item, null, 2));
    } catch (err) {
      if (filePath) await this.fs.deleteFile(filePath).catch(() => {});
      throw err;
    }
    return { item, jsonPath };
  }

  private receiptPath(id: string): string {
    return joinVaultPath(CAPTURE_RECEIPTS_DIR, `${sha256Text(id)}.txt`);
  }

  /** List inbox items, including any leftover copies of completed captures. */
  async listCaptures(): Promise<Array<{ path: string; item: InboxItem; completed: boolean }>> {
    const files = await this.fs.listFiles(INBOX_DIR);
    const prefix = `${INBOX_DIR}/`;
    const items: Array<{ path: string; item: InboxItem; completed: boolean }> = [];

    for (const file of files) {
      const norm = normalizeVaultPath(file.path);
      if (!norm.startsWith(prefix) || !norm.endsWith(".json")) continue;
      try {
        const raw = await this.fs.readText(norm);
        const parsed = JSON.parse(raw) as InboxItem;
        if (parsed && (parsed.version === 1 || parsed.version === 2) &&
            typeof parsed.id === "string" && parsed.id && typeof parsed.createdAt === "string") {
          const receipt = this.receiptPath(parsed.id);
          const completed = (await this.fs.exists(receipt)) && (await this.fs.readText(receipt)) === parsed.id;
          items.push({ path: norm, item: parsed, completed });
        }
      } catch {
        // Ignore malformed/partially synced JSON until next cycle
      }
    }

    items.sort((a, b) => a.item.createdAt.localeCompare(b.item.createdAt));
    return items;
  }

  /** List all pending inbox capture items sorted oldest-first. */
  async listPendingCaptures(): Promise<Array<{ path: string; item: InboxItem }>> {
    return (await this.listCaptures()).filter(({ completed }) => !completed).map(({ path, item }) => ({ path, item }));
  }

  async completeCapture(jsonPath: string, item: InboxItem): Promise<void> {
    // Drive and the Android folder bridge can copy this receipt independently of inbox deletions.
    await this.fs.ensureDir(CAPTURE_RECEIPTS_DIR);
    await this.fs.writeText(this.receiptPath(item.id), item.id);
    await this.removeCapture(jsonPath, item);
  }

  /** Remove inbox JSON and its associated payload. */
  async removeCapture(jsonPath: string, item: InboxItem): Promise<void> {
    const audioPath = `${INBOX_DIR}/${item.id}.${mimeToExt(item.audioMimeType ?? "audio/webm")}`;
    if (item.audioVaultPath === audioPath && (await this.fs.exists(audioPath))) {
      await this.fs.deleteFile(audioPath);
    }
    const filePath = joinVaultPath(INBOX_DIR, `${sha256Text(item.id)}.source`);
    if (item.file?.vaultPath === filePath) await this.fs.deleteFile(filePath);
    if (await this.fs.exists(jsonPath)) await this.fs.deleteFile(jsonPath);
  }

  /** Save a deferred conflict package for PC worker AI-merge when local worker is unavailable. */
  async enqueueConflict(pkg: DeferredConflictPackage): Promise<string> {
    await this.fs.ensureDir(CONFLICTS_DIR);
    const jsonPath = joinVaultPath(CONFLICTS_DIR, `${pkg.id}.json`);
    await this.fs.writeText(jsonPath, JSON.stringify(pkg, null, 2));
    return jsonPath;
  }

  async listPendingConflicts(): Promise<Array<{ path: string; pkg: DeferredConflictPackage }>> {
    const files = await this.fs.listFiles(CONFLICTS_DIR);
    const prefix = `${CONFLICTS_DIR}/`;
    const items: Array<{ path: string; pkg: DeferredConflictPackage }> = [];

    for (const file of files) {
      const norm = normalizeVaultPath(file.path);
      if (!norm.startsWith(prefix) || !norm.endsWith(".json")) continue;
      try {
        const raw = await this.fs.readText(norm);
        const parsed = JSON.parse(raw) as DeferredConflictPackage;
        if (parsed && parsed.version === 1 && parsed.id && parsed.filePath) {
          items.push({ path: norm, pkg: parsed });
        }
      } catch {
        // Ignore malformed/partially synced JSON
      }
    }

    items.sort((a, b) => a.pkg.createdAt.localeCompare(b.pkg.createdAt));
    return items;
  }

  async removeConflict(jsonPath: string): Promise<void> {
    if (await this.fs.exists(jsonPath)) {
      await this.fs.deleteFile(jsonPath);
    }
  }
}
