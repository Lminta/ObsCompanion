import fs from "node:fs/promises";
import { constants } from "node:fs";
import type { AgentOutcome } from "@obs-companion/core";
import { CAPTURE_SOURCES_DIR, isMarkdownPath, normalizeVaultPath } from "@obs-companion/core";
import type { NodeVaultFS } from "./node-adapters.ts";

type CompletedCapture = Extract<AgentOutcome, { status: "done" }>;

export function captureNotePaths(outcome: CompletedCapture): string[] {
  const paths = new Set<string>();
  for (const candidate of outcome.topicFiles ?? [...outcome.createdFiles, ...outcome.modifiedFiles]) {
    if (!candidate || candidate.startsWith("/") || /^[a-z]:/i.test(candidate)) continue;
    try {
      const note = normalizeVaultPath(candidate);
      if (!isMarkdownPath(note) || note.startsWith(`${CAPTURE_SOURCES_DIR}/`)) continue;
      if (note.split("/").some((part) => part.startsWith("."))) continue;
      paths.add(note);
    } catch {
      // Results can contain paths outside the vault. Only vault notes are eligible.
    }
  }
  return [...paths];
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
