import type { AgentCapabilities, AgentOutcome, MergeOutcome } from "@obs-companion/core";
import {
  type AgentAdapter,
  type AgentRunContext,
  checkBinary,
  execProcess,
  parseMergeOutcome,
  parseSecretaryOutcome,
} from "./base.ts";

export class AntigravityAdapter implements AgentAdapter {
  readonly id = "antigravity" as const;
  readonly displayName = "Google Antigravity (agy)";
  readonly capabilities: AgentCapabilities = {
    audio: true,
    vaultTools: true,
  };

  private readonly binary: string;

  constructor(binary = "agy") {
    this.binary = binary;
  }

  async isAvailable(): Promise<{ available: boolean; reason?: string }> {
    return checkBinary(this.binary);
  }

  async runSecretary(ctx: AgentRunContext): Promise<AgentOutcome> {
    const res = await execProcess(
      this.binary,
      ["-p", ctx.prompt, "--dangerously-skip-permissions", "--output-format", "json"],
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
      ["-p", ctx.prompt, "--output-format", "json"],
      {
        cwd: ctx.vaultPath,
        timeoutMs: ctx.timeoutMs,
      },
    );
    return parseMergeOutcome(res, this.displayName);
  }
}
