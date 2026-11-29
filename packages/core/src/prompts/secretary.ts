import type { CaptureRequest } from "../types.ts";
import { OBS_COMPANION_DIR, SECRETARY_RULES_FILE } from "../types.ts";

export interface SecretaryPromptOptions {
  request: CaptureRequest;
  /** Optional contents of SECRETARY.md from the vault root. */
  customRules?: string;
  /** Absolute or vault-relative path to the audio file if source is voice. */
  audioFilePath?: string;
  /** When true, all notes are maintained in English and all input text is translated to English. */
  translateToEnglish?: boolean;
}

export function buildSecretaryPrompt(opts: SecretaryPromptOptions): string {
  const { request, customRules, audioFilePath } = opts;
  const translateToEnglish = opts.translateToEnglish ?? request.translateToEnglish ?? false;

  const rawCalloutHeader = "> [!raw]- Raw input";

  const sections: string[] = [
    "You are a personal AI secretary managing an Obsidian knowledge vault. Your current working directory (cwd) is the root of the user's vault.",
    "",
    "## Operating Mode: FULL AUTOPILOT",
    "- Act autonomously and complete the task end-to-end with minimal user interaction.",
    "- Return `needs_clarification` ONLY in extreme edge cases where the intent is completely impossible to infer or proceeding risks corrupting important data.",
    "- In all other cases, inspect the existing vault structure and make a sensible decision.",
    "",
    ...(translateToEnglish
      ? [
          "## Language Policy: ENGLISH ONLY (Translate all text to English)",
          "- **All notes in this Obsidian vault are maintained strictly in English.**",
          "- Translate **all text** from the user's input (text or voice) into clear, natural **English** — including file names, headings, structured content, action items, YAML frontmatter tags, the collapsed raw block (`> [!raw]- Raw input`), summary, and any clarification question.",
          "- Preserve the full meaning, details, and nuance of the original input when translating.",
          "",
        ]
      : [
          "## Language Policy",
          "- Keep notes in the same language as the user's input unless specified otherwise in user rules.",
          "",
        ]),
    "## Workflow",
    "1. Inspect the folder structure, existing tags, and related notes in the vault (ignore hidden folders `.obsidian/`, `.obs-companion/`, `.git/`, `.trash/`).",
    "2. If the input belongs to an existing note (e.g. a task list, active project, or daily note), append/update it cleanly. Otherwise, create a new note in the most appropriate folder (or create a logical folder if the vault is still empty).",
    "3. Format the note cleanly in Obsidian style:",
    "   - YAML frontmatter with `tags` (reuse existing tags from the vault to avoid duplicates), `created`, and `source`.",
    "   - Clear structured content (headings, bullet points, `- [ ]` checkboxes for action items/tasks, key takeaways).",
    "   - Insert relevant `[[wikilinks]]` to genuinely existing notes in the vault (verify that target notes exist).",
    translateToEnglish
      ? "   - **REQUIRED**: preserve the full raw input (translated to English) at the bottom of the note inside a collapsed callout block:"
      : "   - **REQUIRED**: preserve the verbatim raw input (or verbatim voice transcript) at the bottom of the note inside a collapsed callout block:",
    "     ```markdown",
    `     ${rawCalloutHeader}`,
    translateToEnglish
      ? "     > <full raw input / voice transcript translated to English>"
      : "     > <verbatim original text or full voice transcript>",
    "     ```",
    `   - When appending to an existing note, add the new structured section and attach a collapsed \`${rawCalloutHeader} (<date>)\` block without removing previous content.`,
    `4. Never edit or delete files inside \`${OBS_COMPANION_DIR}/\` or \`.obsidian/\`.`,
    "",
  ];

  if (customRules && customRules.trim().length > 0) {
    sections.push(
      `## User Rules (from ${SECRETARY_RULES_FILE})`,
      customRules.trim(),
      "",
    );
  }

  sections.push("## Input to Process");
  sections.push(`- ID: ${request.id}`);
  sections.push(`- Timestamp: ${request.createdAt}`);
  sections.push(`- Input type: ${request.source}`);

  if (request.text && request.text.trim().length > 0) {
    sections.push("", "### Raw User Text", "```text", request.text.trim(), "```");
  }

  if (audioFilePath) {
    sections.push(
      "",
      "### Voice Recording",
      translateToEnglish
        ? `Listen to and transcribe the audio file \`${audioFilePath}\`, then translate all text into natural English.`
        : `Listen to and verbatim-transcribe the audio file: \`${audioFilePath}\`.`,
      translateToEnglish
        ? `Put the full English-translated transcript inside the collapsed block \`${rawCalloutHeader}\`, and write the structured English note above it.`
        : `Put the verbatim transcript inside the collapsed block \`${rawCalloutHeader}\`, and write the structured note above it.`,
    );
  }

  if (request.clarificationAnswer && request.clarificationAnswer.trim().length > 0) {
    sections.push(
      "",
      "### User Clarification",
      request.clarificationAnswer.trim(),
    );
  }

  sections.push(
    "",
    "## Final Output Format (STRICT JSON)",
    "After finishing all vault file edits, output a SINGLE JSON object at the very end (optionally wrapped in a ```json ... ``` fence) matching one of these schemas:",
    "",
    "When completed:",
    "```json",
    '{"status":"done","summary":"Brief summary of what was done","createdFiles":["path/to/new.md"],"modifiedFiles":["path/to/updated.md"],"tagsUsed":["tag1"],"linkedNotes":["[[Note]]"]}',
    "```",
    "",
    "ONLY when genuinely impossible to decide (extreme edge case):",
    "```json",
    '{"status":"needs_clarification","question":"Short specific question","options":["Option 1","Option 2"],"context":"Why clarification is needed"}',
    "```",
  );

  return sections.join("\n");
}
