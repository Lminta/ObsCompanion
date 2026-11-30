import type { AgentCapabilities, SourceFileKind } from "../types.ts";
import { CAPTURE_SOURCES_DIR } from "../types.ts";
import { sha256Text } from "../utils/hash.ts";
import { joinVaultPath } from "../utils/path.ts";

const EXTENSIONS: Record<SourceFileKind, string[]> = {
  text: ["txt", "md", "markdown", "csv", "tsv", "json", "yaml", "yml", "log"],
  audio: ["webm", "ogg", "oga", "m4a", "mp3", "wav", "flac", "aac", "opus"],
  image: ["png", "jpg", "jpeg", "webp", "gif"],
  video: ["mp4"],
};

export const SOURCE_FILE_LIMITS = { text: 64 * 1024, media: 30 * 1024 * 1024 };

export function decodeSourceDocument(bytes: Uint8Array): string {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.includes("\0") && text.trim()) return text;
  } catch {
    // Some file pickers provide no reliable MIME type.
  }
  throw new Error("Choose a nonempty UTF-8 plain-text document.");
}

export function sourceFileKind(fileName: string, mimeType = ""): SourceFileKind | undefined {
  const extension = fileName.split(".").pop()?.toLowerCase();
  if (!extension || !fileName.includes(".")) return undefined;
  if (extension === "webm" && mimeType.startsWith("video/")) return undefined;
  return (Object.keys(EXTENSIONS) as SourceFileKind[]).find((kind) => EXTENSIONS[kind].includes(extension));
}

export function sourceFileError(
  kind: SourceFileKind | undefined,
  size: number,
  capabilities: Pick<AgentCapabilities, "audio" | "image" | "video">,
): string | undefined {
  if (!kind) return "Unsupported file type. Choose a plain-text document or a media file supported by the selected agent.";
  if (kind !== "text" && !capabilities[kind]) return `The selected agent does not support ${kind} files.`;
  if (!size) return "The file is empty.";
  if (size > (kind === "text" ? SOURCE_FILE_LIMITS.text : SOURCE_FILE_LIMITS.media)) {
    return `Choose a file up to ${kind === "text" ? "64 KB" : "30 MB"}.`;
  }
}

export function sourceFileAccept(capabilities: Pick<AgentCapabilities, "audio" | "image" | "video">): string {
  return (Object.keys(EXTENSIONS) as SourceFileKind[])
    .filter((kind) => kind === "text" || capabilities[kind])
    .flatMap((kind) => EXTENSIONS[kind].map((extension) => `.${extension}`)).join(",");
}

export function retainedSourcePath(id: string, originalName: string): string {
  const leaf = originalName.split(/[\\/]/).pop() ?? "";
  const extension = leaf.match(/\.[a-z\d]{1,10}$/i)?.[0] ?? "";
  const stem = leaf.slice(0, leaf.length - extension.length)
    .replace(/[\u0000-\u001f<>:"|?*\[\]#^%]/g, "_").replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 80);
  return joinVaultPath(CAPTURE_SOURCES_DIR, sha256Text(id).slice(0, 24), `${stem || "Source"}${extension}`);
}
