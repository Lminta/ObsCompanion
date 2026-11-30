import type { AgentCapabilities, AgentOutcome, MergeOutcome } from "@obs-companion/core";
import type { CaptureEffort } from "../config.ts";
import {
  type AgentAdapter,
  type AgentRunContext,
  type ExecResult,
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
    return parseSecretaryOutcome(await this.run(ctx, effortArgs), this.displayName);
  }

  async runMerge(ctx: AgentRunContext): Promise<MergeOutcome> {
    return parseMergeOutcome(await this.run(ctx, []), this.displayName);
  }

  private run(ctx: AgentRunContext, effortArgs: string[]): Promise<ExecResult> {
    return execProcess(
      this.binary,
      [
        "-p", "--output-format", "json", "--safe-mode", "--setting-sources", "",
        "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
        ...effortArgs,
      ],
      {
        cwd: ctx.vaultPath,
        timeoutMs: ctx.timeoutMs,
        stdin: ctx.prompt,
      },
    );
  }
}
