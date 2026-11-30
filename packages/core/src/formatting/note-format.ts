import { NEEDS_REVIEW_DIR, type CaptureSource } from "../types.ts";
import { joinVaultPath } from "../utils/path.ts";

/**
 * Formats a collapsed Obsidian callout block containing the verbatim raw input.
 * Every line is prefixed with `> ` so multi-line raw dumps stay inside the callout.
 */
export function formatRawCallout(
  rawText: string,
  options?: { title?: string; timestamp?: string; source?: CaptureSource; literal?: boolean },
): string {
  const title = options?.title ?? "Raw input";
  const metaSuffix = options?.timestamp
    ? ` (${options.source ?? "text"}, ${options.timestamp})`
    : "";
  if (options?.literal) {
    const literal = rawText.split(/(\r\n|\n|\r)/).map((part, index) => index % 2 === 0 ? `>     ${part}` : part).join("");
    return `> [!raw]- ${title}${metaSuffix}\n>\n${literal}`;
  }
  const lines = rawText.replace(/\r\n/g, "\n").trim().split("\n");
  const quoted = lines.map((line) => (line.length > 0 ? `> ${line}` : ">")).join("\n");
  return `> [!raw]- ${title}${metaSuffix}\n${quoted}`;
}

/**
 * Formats a complete fallback Markdown note when creating a review note for
 * `needs_clarification` during asynchronous background processing.
 */
export function formatNeedsReviewNote(params: {
  id: string;
  createdAt: string;
  question: string;
  options?: string[];
  context?: string;
  rawText?: string;
  source?: CaptureSource;
  relatedFilePath?: string;
}): { path: string; content: string } {
  const safeStamp = params.createdAt.replace(/[:.]/g, "-").slice(0, 19);
  const path = joinVaultPath(NEEDS_REVIEW_DIR, `${safeStamp}_${params.id}.md`);

  const lines: string[] = [
    "---",
    "tags: [obs-companion, needs-review]",
    `created: ${params.createdAt}`,
    `review_id: "${params.id}"`,
    ...(params.relatedFilePath ? [`related: "[[${params.relatedFilePath.replace(/\.md$/i, "")}]]"`] : []),
    "---",
    "",
    "# Clarification Required",
    "",
    "> [!question] Secretary Question",
    ...params.question.split("\n").map((l) => `> ${l}`),
    "",
  ];

  if (params.options && params.options.length > 0) {
    lines.push("## Options", "");
    for (const opt of params.options) {
      lines.push(`- [ ] ${opt}`);
    }
    lines.push("");
  }

  if (params.context) {
    lines.push("## Context", "", params.context.trim(), "");
  }

  if (params.rawText) {
    lines.push(
      formatRawCallout(params.rawText, {
        timestamp: params.createdAt,
        source: params.source,
      }),
      "",
    );
  }

  return { path, content: lines.join("\n") };
}
