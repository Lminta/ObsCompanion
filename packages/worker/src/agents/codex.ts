import type { AgentCapabilities, AgentOutcome, MergeOutcome } from "@obs-companion/core";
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

  constructor(binary = "codex") {
    this.binary = binary;
  }

  async isAvailable(): Promise<{ available: boolean; reason?: string }> {
    return checkBinary(this.binary);
  }

  async runSecretary(ctx: AgentRunContext): Promise<AgentOutcome> {
    const res = await execProcess(
      this.binary,
      ["exec", "--full-auto", "--skip-git-repo-check", "-C", ctx.vaultPath, "-"],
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
