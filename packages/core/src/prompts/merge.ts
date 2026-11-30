import type { MergeRequest } from "../types.ts";
import { SECRETARY_SCOPE } from "./secretary.ts";

export function buildMergePrompt(req: MergeRequest): string {
  const sections: string[] = [
    SECRETARY_SCOPE,
    "Reconcile existing note versions. Preserve source text already present, including any code examples in those versions.",
    "",
    "## Task",
    `Merge two diverged versions of the Markdown note \`${req.filePath}\` into a single, clean, coherent file.`,
    "",
    "## Strict 3-Way Merge Rules",
    "1. **DO NOT LOSE DATA.** Preserve all meaningful additions and edits from both versions (`LOCAL` and `REMOTE`).",
    "2. If a `BASE` (common ancestor) version is provided:",
    "   - A deletion made on only one side (while the other side left it unchanged) should be kept as a deletion.",
    "   - Independent additions from both sides should be combined cleanly.",
    "3. Merge YAML frontmatter cleanly: union array fields (`tags`, `aliases`) without duplicates and keep the newer `updated`/`modified` timestamp.",
    "4. For task checkboxes (`- [ ]` / `- [x]`): if a task was checked off on at least one side (while unchecked in `BASE`), keep it checked `- [x]`.",
    "5. Preserve all collapsed `> [!raw]- ...` blocks from both versions if they differ.",
    "6. Never emit conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) in the merged output.",
    "7. **DO NOT edit files on disk yourself** — return the merged text strictly in the JSON output.",
    "8. Return `needs_clarification` ONLY in extreme cases where both sides modified the exact same critical fact in mutually exclusive ways (e.g. conflicting deadlines or amounts) and keeping both without clarification would lose meaning.",
    "",
  ];

  if (req.baseContent !== undefined) {
    sections.push("### BASE (common ancestor)", "````markdown", req.baseContent, "````", "");
  } else {
    sections.push("### BASE", "_No common ancestor available — perform a careful lossless 2-way merge._", "");
  }

  sections.push("### LOCAL (local version)", "````markdown", req.localContent, "````", "");
  sections.push("### REMOTE (cloud version from Google Drive)", "````markdown", req.remoteContent, "````", "");

  if (req.clarificationAnswer) {
    sections.push("### User Clarification", req.clarificationAnswer, "");
  }

  sections.push(
    "## Output Format (STRICT JSON)",
    "Output a SINGLE JSON object (optionally in a ```json ... ``` fence):",
    "",
    "On successful merge:",
    "```json",
    '{"status":"merged","summary":"Brief summary of merged changes","mergedContent":"<full merged markdown>"}',
    "```",
    "",
    "ONLY in an unresolvable extreme edge case:",
    "```json",
    '{"status":"needs_clarification","question":"Short question","options":["Option A","Option B"],"context":"Description of the contradiction"}',
    "```",
  );

  return sections.join("\n");
}
