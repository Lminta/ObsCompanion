import fs from "node:fs/promises";
import { constants } from "node:fs";
import type { AgentOutcome } from "@obs-companion/core";
import {
  CAPTURE_SOURCES_DIR, SECRETARY_RULES_FILE, dirnameVaultPath, formatRawCallout, isMarkdownPath, normalizeVaultPath, sha256Text,
} from "@obs-companion/core";
import type { NodeVaultFS } from "./node-adapters.ts";

type CompletedCapture = Extract<AgentOutcome, { status: "done" }>;
const AGENT_INSTRUCTION_FILES = new Set([SECRETARY_RULES_FILE, "AGENTS.md", "CLAUDE.md", "GEMINI.md"]);

function secretaryNotePath(candidate: string): string | undefined {
  if (typeof candidate !== "string" || !candidate || candidate.startsWith("/") || /[\\:\x00-\x1f\[\]#|]/.test(candidate)) return;
  try {
    const note = normalizeVaultPath(candidate);
    if (note !== candidate || !isMarkdownPath(note) || note.split("/").some((part) => part.startsWith("."))) return;
    if (AGENT_INSTRUCTION_FILES.has(note.split("/").at(-1)!) || note.toLowerCase().startsWith(`${CAPTURE_SOURCES_DIR.toLowerCase()}/`)) return;
    return note;
  } catch {
    return undefined;
  }
}

export function captureNotePaths(outcome: CompletedCapture): string[] {
  const paths = new Set<string>();
  for (const candidate of outcome.topicFiles ?? [...outcome.createdFiles, ...outcome.modifiedFiles]) {
    const note = secretaryNotePath(candidate);
    if (note) paths.add(note);
  }
  return [...paths];
}

export function isSecretaryMarkdown(content: string): boolean {
  return !/(?:^|[\r\n])[ \t>]*(?:`{3,}|~{3,})/.test(content)
    && !/<\s*\/?\s*(?:script|iframe|object|embed)\b|\b(?:javascript|vbscript)\s*:/i.test(content);
}

export async function captureNoteContext(vault: NodeVaultFS, input: string): Promise<Array<{ path: string; excerpt?: string }>> {
  const words = new Set((input.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).slice(0, 120));
  const candidates = (await vault.listFiles()).filter((file) => secretaryNotePath(file.path)).map((file) => {
    const name = file.path.split("/").at(-1)!.toLowerCase();
    const score = (name.match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((word) => words.has(word)).length;
    return { ...file, score };
  }).sort((a, b) => b.score - a.score || b.mtime - a.mtime);

  return Promise.all(candidates.slice(0, 60).map(async (file, index) => {
    let excerpt: string | undefined;
    if (index < 8 && file.size <= 256 * 1024) {
      try {
        const filename = await vault.resolveSafePath(file.path);
        excerpt = (await fs.readFile(filename, "utf8")).slice(0, 1000);
      } catch {
        // A deleted or inaccessible note can still be represented by its path.
      }
    }
    return { path: file.path, excerpt };
  }));
}

export async function saveCaptureDrafts(params: {
  vault: NodeVaultFS;
  outcome: CompletedCapture;
  captureId: string;
  indexedNotes: Set<string>;
  sources: string[];
  sourcePath?: string;
}): Promise<CompletedCapture> {
  const { vault, outcome, indexedNotes, sources, sourcePath } = params;
  if (!outcome.noteDrafts?.length) throw new Error("The agent returned no note drafts to save.");
  const marker = `<!-- obs-companion:capture:${sha256Text(params.captureId)} -->`;
  const seen = new Set<string>();
  const drafts = await Promise.all(outcome.noteDrafts.map(async (draft) => {
    const note = secretaryNotePath(draft?.path);
    if (!note || seen.has(note) || (draft.mode !== "create" && draft.mode !== "append")) {
      throw new Error("The agent proposed an invalid or duplicate Markdown destination.");
    }
    seen.add(note);
    if (typeof draft.markdown !== "string" || !draft.markdown.trim() || draft.markdown.length > 8_000 || !isSecretaryMarkdown(draft.markdown)) {
      throw new Error("The draft exceeded the secretary’s note scope. Keep code in a short, requested example.");
    }
    const filename = await vault.resolveSafePath(note);
    const exists = await vault.exists(note);
    const alreadySaved = exists && (await fs.readFile(filename, "utf8")).includes(marker);
    if (!alreadySaved && (draft.mode === "create" ? exists : !exists || !indexedNotes.has(note))) {
      throw new Error("The agent proposed an unsafe note update or a destination that already exists.");
    }
    return { ...draft, path: note, filename, alreadySaved };
  }));

  const primary = drafts.find((draft) => draft.topic !== false) ?? drafts[0];
  const example = outcome.example?.trim();
  const shortExample = example && example.length <= 480 && example.split(/\r?\n/).length <= 8 ? example : undefined;
  const createdFiles: string[] = [];
  const modifiedFiles: string[] = [];
  const topicFiles: string[] = [];
  for (const draft of drafts) {
    const isTopic = draft === primary || draft.topic !== false;
    if (isTopic) topicFiles.push(draft.path);
    if (!draft.alreadySaved) {
      const sections = [draft.markdown.trimEnd()];
      if (draft === primary) {
        if (shortExample) sections.push(formatRawCallout(shortExample, { title: "Example", literal: true }));
        for (const source of sources) sections.push(formatRawCallout(source, { literal: true }));
      } else if (isTopic && sources.length) {
        const excerpt = draft.rawExcerpt;
        if (typeof excerpt === "string" && excerpt && sources.some((source) => source.includes(excerpt))) {
          sections.push(formatRawCallout(excerpt, { literal: true }));
        }
        sections.push(`[[${primary.path}|Full capture]]`);
      }
      if (sourcePath && isTopic) sections.push(originalSourceLink(sourcePath));
      sections.push(marker);
      const content = sections.join("\n\n");
      if (draft.mode === "create") {
        await vault.ensureDir(dirnameVaultPath(draft.path));
        await fs.writeFile(await vault.resolveSafePath(draft.path), `${content}\n`, { flag: "wx" });
      } else {
        await appendCaptureNote(vault, draft.path, (current) => current.includes(marker) ? undefined : content);
      }
    }
    (draft.mode === "create" ? createdFiles : modifiedFiles).push(draft.path);
  }
  return { status: "done", summary: outcome.summary, createdFiles, modifiedFiles, topicFiles };
}

export async function appendCaptureNote(
  vault: NodeVaultFS,
  note: string,
  addition: (current: string) => string | undefined,
): Promise<boolean> {
  const filename = await vault.resolveSafePath(note);
  const handle = await fs.open(filename, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    const current = await handle.readFile("utf8");
    const text = addition(current);
    if (!text) return false;
    await handle.appendFile(`\n\n${text}\n`, "utf8");
    return true;
  } finally {
    await handle.close();
  }
}

export function originalSourceLink(sourcePath: string): string {
  return `[[${sourcePath}|Original source]]`;
}
