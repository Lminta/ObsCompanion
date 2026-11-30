import type { AgentCapabilities, AgentOutcome, MergeOutcome } from "@obs-companion/core";
import type { CaptureEffort } from "../config.ts";
import {
  type AgentAdapter,
  type AgentRunContext,
  checkBinary,
  effortFlag,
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
  private readonly captureEffortArgs;

  constructor(binary = "claude", captureEffort: CaptureEffort = "low") {
    this.binary = binary;
    this.captureEffortArgs = effortFlag(binary, captureEffort);
  }

  async isAvailable(): Promise<{ available: boolean; reason?: string }> {
    return checkBinary(this.binary);
  }

  async runSecretary(ctx: AgentRunContext): Promise<AgentOutcome> {
    const effortArgs = await this.captureEffortArgs(ctx.vaultPath);
    const res = await execProcess(
      this.binary,
      [
        "-p",
        ctx.prompt,
        "--output-format",
        "json",
        ...(ctx.readOnly ? ["--tools", ""] : ["--allowedTools", "Read,Glob,Grep,Edit,Write"]),
        ...effortArgs,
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
