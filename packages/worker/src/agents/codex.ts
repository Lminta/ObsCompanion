import type { AgentCapabilities, AgentOutcome, MergeOutcome } from "@obs-companion/core";
import type { CaptureEffort } from "../config.ts";
import {
  type AgentAdapter,
  type AgentRunContext,
  checkBinary,
  execProcess,
  parseMergeOutcome,
  parseSecretaryOutcome,
} from "./base.ts";

export class CodexAdapter implements AgentAdapter {
  readonly id = "codex" as const;
  readonly displayName = "OpenAI Codex CLI";
  readonly capabilities: AgentCapabilities = {
    audio: false,
    vaultTools: true,
  };

  private readonly binary: string;
  private readonly captureEffort: CaptureEffort;

  constructor(binary = "codex", captureEffort: CaptureEffort = "low") {
    this.binary = binary;
    this.captureEffort = captureEffort;
  }

  async isAvailable(): Promise<{ available: boolean; reason?: string }> {
    return checkBinary(this.binary);
  }

  async runSecretary(ctx: AgentRunContext): Promise<AgentOutcome> {
    const effortArgs = this.captureEffort === "default"
      ? []
      : ["-c", `model_reasoning_effort=${JSON.stringify(this.captureEffort)}`];
    const res = await execProcess(
      this.binary,
      [
        "exec",
        "--sandbox",
        "workspace-write",
        "-c",
        'approval_policy="never"',
        ...effortArgs,
        "--skip-git-repo-check",
        "-C",
        ctx.vaultPath,
        "-",
      ],
      {
        cwd: ctx.vaultPath,
        timeoutMs: ctx.timeoutMs,
        stdin: ctx.prompt,
      },
    );
    return parseSecretaryOutcome(res, this.displayName);
  }

  async runMerge(ctx: AgentRunContext): Promise<MergeOutcome> {
    const res = await execProcess(
      this.binary,
      [
        "exec",
        "--sandbox",
        "read-only",
        "--skip-git-repo-check",
        "-C",
        ctx.vaultPath,
        "-",
      ],
      {
        cwd: ctx.vaultPath,
        timeoutMs: ctx.timeoutMs,
        stdin: ctx.prompt,
      },
    );
    return parseMergeOutcome(res, this.displayName);
  }
}
