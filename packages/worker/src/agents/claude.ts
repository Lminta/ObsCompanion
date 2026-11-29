import type { AgentCapabilities, AgentOutcome, MergeOutcome } from "@obs-companion/core";
import {
  type AgentAdapter,
  type AgentRunContext,
  checkBinary,
  execProcess,
  parseMergeOutcome,
  parseSecretaryOutcome,
} from "./base.ts";

export class ClaudeAdapter implements AgentAdapter {
  readonly id = "claude" as const;
  readonly displayName = "Claude Code";
  readonly capabilities: AgentCapabilities = {
    audio: false,
    vaultTools: true,
  };

  private readonly binary: string;

  constructor(binary = "claude") {
    this.binary = binary;
  }

  async isAvailable(): Promise<{ available: boolean; reason?: string }> {
    return checkBinary(this.binary);
  }

  async runSecretary(ctx: AgentRunContext): Promise<AgentOutcome> {
    const res = await execProcess(
      this.binary,
      [
        "-p",
        ctx.prompt,
        "--output-format",
        "json",
        "--allowedTools",
        "Read,Glob,Grep,Edit,Write",
      ],
      {
        cwd: ctx.vaultPath,
        timeoutMs: ctx.timeoutMs,
      },
    );
    return parseSecretaryOutcome(res, this.displayName);
  }

  async runMerge(ctx: AgentRunContext): Promise<MergeOutcome> {
    const res = await execProcess(
      this.binary,
      [
        "-p",
        ctx.prompt,
        "--output-format",
        "json",
        "--allowedTools",
        "Read",
      ],
      {
        cwd: ctx.vaultPath,
        timeoutMs: ctx.timeoutMs,
      },
    );
    return parseMergeOutcome(res, this.displayName);
  }
}
