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
          "## Language Policy: ENGLISH NOTES (Keep Raw Input Verbatim)",
          "- **All structured notes in this Obsidian vault are maintained strictly in English.**",
          "- Translate the file name, headings, structured content, action items, YAML frontmatter tags, summary, and any clarification question into clear, natural **English**.",
          "- **IMPORTANT EXCEPTION**: Do **NOT** translate the collapsed `> [!raw]- Raw input` block! Always preserve the user's exact verbatim original text (or verbatim voice transcript in the original spoken language) inside `> [!raw]- Raw input` as-is.",
          "",
        ]
      : [
          "## Language Policy",
          "- Keep notes in the same language as the user's input unless specified otherwise in user rules.",
          "",
        ]),
    "## Workflow",
    "1. Inspect the folder structure, existing tags, and related notes in the vault (ignore hidden folders `.obsidian/`, `.obs-companion/`, `.git/`, `.trash/`).",
    "2. If the input belongs to an existing note (e.g. a task list, active project, or daily note), append/update it cleanly. Otherwise, create a new note in the most appropriate semantic folder (e.g. `Projects/`, `Tasks/`, `Ideas/`, `Notes/`, `Daily/`, or a new topic folder — avoid dumping categorized notes into a generic `Inbox/`).",
    "3. Format the note cleanly in Obsidian style:",
    "   - YAML frontmatter with `tags` (reuse existing tags from the vault to avoid duplicates), `created`, and `source`.",
    "   - Clear structured content (headings, bullet points, `- [ ]` checkboxes for action items/tasks, key takeaways).",
    "   - Insert relevant `[[wikilinks]]` to genuinely existing notes in the vault (verify that target notes exist).",
    "   - **REQUIRED**: preserve the exact verbatim raw input (or verbatim voice transcript in its original spoken language, NEVER translated or rewritten) at the bottom of the note inside a collapsed callout block:",
    "     ```markdown",
    `     ${rawCalloutHeader}`,
    "     > <verbatim original text or verbatim original-language voice transcript, untouched>",
    "     ```",
    `   - When appending to an existing note, add the new structured section and attach a collapsed \`${rawCalloutHeader} (<date>)\` block without removing previous content.`,
    "4. **Proactive Vault Maintenance & Organization**:",
    "   - **Update related existing notes** whenever the context of the new input implies an update or when doing so naturally improves the vault (e.g., adding reciprocal `[[wikilinks]]`, updating a project/index/MOC note, marking tasks done, or reflecting new decisions/status).",
    "   - **Reorganize freely**: do not hesitate to move notes into more fitting folders (or split emerging topics into new folders), refine/normalize tags across related notes, and improve structure as the vault evolves.",
    "   - Whenever you move or rename a note, update any affected `[[wikilinks]]` if needed, and **never discard existing user content or `> [!raw]- Raw input` blocks**.",
    `5. Never edit or delete files inside \`${OBS_COMPANION_DIR}/\` or \`.obsidian/\`.`,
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
      `Listen to and verbatim-transcribe the audio file in its original spoken language: \`${audioFilePath}\`.`,
      translateToEnglish
        ? `Put the untouched verbatim original-language transcript inside the collapsed block \`${rawCalloutHeader}\` (do NOT translate it), and write the structured note above it in English.`
        : `Put the untouched verbatim transcript inside the collapsed block \`${rawCalloutHeader}\`, and write the structured note above it.`,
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
