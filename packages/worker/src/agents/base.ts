import { spawn } from "node:child_process";
import type {
  AgentCapabilities,
  AgentId,
  AgentOutcome,
  MergeOutcome,
  SecretaryNoteDraft,
} from "@obs-companion/core";

export interface AgentRunContext {
  vaultPath: string;
  prompt: string;
  timeoutMs: number;
  mediaFilePath?: string;
  imageFilePath?: string;
  capture?: boolean;
}

export interface AgentAdapter {
  readonly id: AgentId;
  readonly displayName: string;
  readonly capabilities: AgentCapabilities;
  isAvailable(): Promise<{ available: boolean; reason?: string }>;
  runSecretary(ctx: AgentRunContext): Promise<AgentOutcome>;
  runMerge(ctx: AgentRunContext): Promise<MergeOutcome>;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function execProcess(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; stdin?: string; env?: NodeJS.ProcessEnv },
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3_000).unref();
    }, options.timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    // Some CLI versions reject options before reading stdin.
    child.stdin.on("error", () => {});

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

export async function checkBinary(binary: string): Promise<{ available: boolean; reason?: string }> {
  try {
    const res = await execProcess(binary, ["--version"], {
      cwd: process.cwd(),
      timeoutMs: 5_000,
    });
    if (res.code === 0 || res.stdout.trim().length > 0 || res.stderr.trim().length > 0) {
      return { available: true };
    }
    return { available: false, reason: `Exit code ${res.code}` };
  } catch (err) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export function effortFlag(binary: string, effort: string): (cwd: string) => Promise<string[]> {
  let supported: Promise<boolean> | undefined;
  return async (cwd) => {
    if (effort === "default") return [];
    supported ??= execProcess(binary, ["--help"], { cwd, timeoutMs: 2500 }).then(
      ({ stdout, stderr }) => /(?:^|\s)--effort(?:\s|$)/.test(`${stdout}\n${stderr}`),
      () => false,
    );
    return (await supported) ? ["--effort", effort] : [];
  };
}

/**
 * Extracts the last valid JSON object from an agent's stdout.
 * Handles:
 *  - Direct JSON output
 *  - CLI JSON envelopes like `{"result": "text with ```json {...} ```"}`
 *  - Fenced ```json ... ``` blocks embedded in Markdown prose
 */
export function extractAgentJson<T extends Record<string, unknown>>(rawStdout: string): T | null {
  const trimmed = rawStdout.trim();
  if (!trimmed) return null;

  // 1. Try direct JSON parse (might be the final payload or a CLI wrapper envelope)
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (["done", "merged", "needs_clarification", "error"].includes(String(parsed.status))) {
        return parsed as T;
      }
      // Unwrap common CLI --output-format json envelopes (claude / agy)
      const innerText =
        (typeof parsed.result === "string" && parsed.result) ||
        (typeof parsed.response === "string" && parsed.response) ||
        (typeof parsed.text === "string" && parsed.text) ||
        (typeof parsed.output === "string" && parsed.output);
      if (innerText) {
        const inner = extractAgentJson<T>(innerText);
        if (inner) return inner;
      }
      if (typeof parsed.status === "string") return parsed as T;
    }
  } catch {
    // Fall through to block/brace scanning
  }

  // 2. Scan fenced ```json ... ``` blocks from last to first
  const fenceRegex = /```(?:json)?\s*\n?([\s\S]*?)```/gi;
  const matches = Array.from(trimmed.matchAll(fenceRegex));
  for (let i = matches.length - 1; i >= 0; i--) {
    const candidate = matches[i][1].trim();
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && typeof parsed.status === "string") {
        return parsed as T;
      }
    } catch {
      // continue
    }
  }

  // 3. Fallback: scan JSON objects by matching balanced braces from the end
  for (let end = trimmed.lastIndexOf("}"); end >= 0; end = trimmed.lastIndexOf("}", end - 1)) {
    let depth = 0;
    let inStr = false;
    let escaped = false;
    for (let start = end; start >= 0; start--) {
      const ch = trimmed[start];
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === "}") {
        depth++;
      } else if (ch === "{") {
        depth--;
        if (depth === 0) {
          const slice = trimmed.slice(start, end + 1);
          try {
            const parsed = JSON.parse(slice) as Record<string, unknown>;
            if (parsed && typeof parsed === "object" && typeof parsed.status === "string") {
              return parsed as T;
            }
          } catch {
            // keep searching
          }
          break;
        }
      }
    }
  }

  return null;
}

export function parseSecretaryOutcome(res: ExecResult, agentName: string): AgentOutcome {
  if (res.timedOut) {
    return { status: "error", message: `${agentName} timed out.`, timedOut: true };
  }
  const parsed = extractAgentJson<Record<string, unknown>>(res.stdout);
  if (parsed) {
    if (parsed.status === "done") {
      return {
        status: "done",
        summary: String(parsed.summary ?? "Note processed"),
        createdFiles: Array.isArray(parsed.createdFiles)
          ? parsed.createdFiles.map(String)
          : [],
        modifiedFiles: Array.isArray(parsed.modifiedFiles)
          ? parsed.modifiedFiles.map(String)
          : [],
        topicFiles: Array.isArray(parsed.topicFiles) ? parsed.topicFiles.filter((file): file is string => typeof file === "string") : undefined,
        noteDrafts: Array.isArray(parsed.noteDrafts) ? parsed.noteDrafts as SecretaryNoteDraft[] : undefined,
        transcript: typeof parsed.transcript === "string" ? parsed.transcript : undefined,
        example: typeof parsed.example === "string" ? parsed.example : undefined,
        commentary: Array.isArray(parsed.commentary)
          ? parsed.commentary.filter((entry) => entry && Number.isInteger(entry.note) && typeof entry.text === "string")
          : undefined,
        organization: Array.isArray(parsed.organization)
          ? parsed.organization.filter((entry) => entry && Number.isInteger(entry.note) && Array.isArray(entry.links) && entry.links.every(Number.isInteger))
          : undefined,
        tagsUsed: Array.isArray(parsed.tagsUsed) ? parsed.tagsUsed.map(String) : undefined,
        linkedNotes: Array.isArray(parsed.linkedNotes)
          ? parsed.linkedNotes.map(String)
          : undefined,
      };
    }
    if (parsed.status === "needs_clarification") {
      return {
        status: "needs_clarification",
        question: String(parsed.question ?? "Please clarify where to save this note."),
        options: Array.isArray(parsed.options) ? parsed.options.map(String) : undefined,
        context: typeof parsed.context === "string" ? parsed.context : undefined,
        draftPath: typeof parsed.draftPath === "string" ? parsed.draftPath : undefined,
      };
    }
    if (parsed.status === "error") {
      return { status: "error", message: String(parsed.message ?? "Agent returned error") };
    }
  }

  if (res.code !== 0) {
    return {
      status: "error",
      message: `${agentName} exited with code ${res.code}: ${(res.stderr || res.stdout).slice(0, 600)}`,
    };
  }

  // Agent succeeded (exit 0) but didn't emit strict JSON — treat as done with summary fallback
  return {
    status: "done",
    summary: res.stdout.trim().slice(0, 300) || "Note processed by agent",
    createdFiles: [],
    modifiedFiles: [],
  };
}

export function parseMergeOutcome(res: ExecResult, agentName: string): MergeOutcome {
  if (res.timedOut) {
    return { status: "error", message: `${agentName} merge timed out.` };
  }
  const parsed = extractAgentJson<Record<string, unknown>>(res.stdout);
  if (parsed) {
    if (parsed.status === "merged" && typeof parsed.mergedContent === "string") {
      return {
        status: "merged",
        mergedContent: parsed.mergedContent,
        summary: String(parsed.summary ?? "Conflict merged successfully"),
      };
    }
    if (parsed.status === "needs_clarification") {
      return {
        status: "needs_clarification",
        question: String(parsed.question ?? "Could not automatically resolve the conflict."),
        options: Array.isArray(parsed.options) ? parsed.options.map(String) : undefined,
        context: typeof parsed.context === "string" ? parsed.context : undefined,
      };
    }
  }

  return {
    status: "error",
    message: `${agentName} failed to produce valid merge JSON (code ${res.code}): ${(res.stderr || res.stdout).slice(0, 600)}`,
  };
}
