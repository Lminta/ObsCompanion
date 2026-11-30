import type { AgentCapabilities, AgentOutcome, MergeOutcome } from "@obs-companion/core";
import type { WorkerConfig } from "../config.ts";
import {
  type AgentAdapter,
  type AgentRunContext,
  checkBinary,
  effortFlag,
  execProcess,
  parseMergeOutcome,
  parseSecretaryOutcome,
} from "./base.ts";

export class AntigravityAdapter implements AgentAdapter {
  readonly id = "antigravity" as const;
  readonly displayName = "Google Antigravity (agy)";
  readonly capabilities: AgentCapabilities = {
    audio: true,
    image: true,
    video: true,
    vaultTools: true,
  };

  private readonly binary: string;
  private readonly captureEffortArgs;

  constructor(binary = "agy", captureEffort: WorkerConfig["antigravityCaptureEffort"] = "low") {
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
      ["-p", ctx.prompt, ...(ctx.readOnly ? ["--mode", "plan"] : ["--dangerously-skip-permissions"]), "--output-format", "json", ...effortArgs],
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
