import type { AgentCapabilities, AgentOutcome, MergeOutcome } from "@obs-companion/core";
import type { CaptureEffort } from "../config.ts";
import {
  type AgentAdapter,
  type AgentRunContext,
  type ExecResult,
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
    image: true,
    vaultTools: true,
  };

  private readonly binary: string;
  private readonly captureEffort: CaptureEffort;
  private readonly fastMode: boolean;

  constructor(binary = "codex", captureEffort: CaptureEffort = "low", fastMode = false) {
    this.binary = binary;
    this.captureEffort = captureEffort;
    this.fastMode = fastMode;
  }

  async isAvailable(): Promise<{ available: boolean; reason?: string }> {
    return checkBinary(this.binary);
  }

  async runSecretary(ctx: AgentRunContext): Promise<AgentOutcome> {
    const effortArgs = this.captureEffort === "default"
      ? []
      : ["-c", `model_reasoning_effort=${JSON.stringify(this.captureEffort)}`];
    const fastArgs = this.fastMode && ctx.capture ? ["-c", 'service_tier="fast"'] : [];
    return parseSecretaryOutcome(await this.run(ctx, [...effortArgs, ...fastArgs]), this.displayName);
  }

  async runMerge(ctx: AgentRunContext): Promise<MergeOutcome> {
    return parseMergeOutcome(await this.run(ctx, []), this.displayName);
  }

  private run(ctx: AgentRunContext, runArgs: string[]): Promise<ExecResult> {
    return execProcess(
      this.binary,
      [
        "exec", "--sandbox", "read-only", "--ignore-user-config", "--ignore-rules", "--ephemeral",
        "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "multi_agent",
        "--disable", "apps", "--disable", "plugins", "--disable", "remote_plugin", "--disable", "hooks",
        "-c", 'approval_policy="never"', "-c", 'web_search="disabled"',
        ...runArgs,
        "--skip-git-repo-check",
        "-C",
        ctx.vaultPath,
        ...(ctx.imageFilePath ? ["--image", ctx.imageFilePath, "--"] : []),
        "-",
      ],
      {
        cwd: ctx.vaultPath,
        timeoutMs: ctx.timeoutMs,
        stdin: ctx.prompt,
      },
    );
  }
}
