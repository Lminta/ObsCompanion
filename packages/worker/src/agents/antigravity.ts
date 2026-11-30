import type { AgentCapabilities, AgentOutcome, MergeOutcome } from "@obs-companion/core";
import type { WorkerConfig } from "../config.ts";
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
    return parseSecretaryOutcome(await this.run(ctx, effortArgs), this.displayName);
  }

  async runMerge(ctx: AgentRunContext): Promise<MergeOutcome> {
    return parseMergeOutcome(await this.run(ctx, []), this.displayName);
  }

  private async run(ctx: AgentRunContext, effortArgs: string[]): Promise<ExecResult> {
    const deny = ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"];
    if (!ctx.mediaFilePath && !ctx.imageFilePath) deny.push("read_file(*)");
    const settings = JSON.stringify({
      agentMode: "",
      toolPermission: "request-review",
      allowNonWorkspaceAccess: false,
      permissions: { allow: [], ask: [], deny },
    });
    const result = await execProcess(
      this.binary,
      ["--settings", settings, "--disable-slash-commands", "--input-format", "stream-json", "--output-format", "stream-json", ...effortArgs],
      {
        cwd: ctx.vaultPath,
        timeoutMs: ctx.timeoutMs,
        stdin: `${JSON.stringify({ event: "user", message: { content: ctx.prompt } })}\n`,
      },
    );
    if (result.timedOut) return result;
    for (const line of result.stdout.trimEnd().split("\n").reverse()) {
      try {
        const { event, result: terminal } = JSON.parse(line) as {
          event?: string;
          result?: { status?: string; response?: string; error?: string };
        };
        if (event !== "result" || !terminal) continue;
        if (terminal.status === "SUCCESS" && result.code === 0) return { ...result, stdout: terminal.response ?? "" };
        return { ...result, code: result.code || 1, stdout: "", stderr: terminal.error || result.stderr };
      } catch {
        // Skip non-JSON diagnostics.
      }
    }
    return { ...result, code: result.code || 1, stdout: "", stderr: result.stderr || "No terminal result from the restricted CLI session." };
  }
}
