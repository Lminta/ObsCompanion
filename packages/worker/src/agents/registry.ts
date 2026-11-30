import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AgentDescriptor,
  AgentId,
  AgentOutcome,
  CaptureRequest,
  MergeOutcome,
  MergeRequest,
} from "@obs-companion/core";
import {
  SECRETARY_RULES_FILE,
  base64ToBytes,
  buildMergePrompt,
  buildSecretaryPrompt,
} from "@obs-companion/core";
import type { WorkerConfig } from "../config.ts";
import { NodeVaultFS } from "../node-adapters.ts";
import { AntigravityAdapter } from "./antigravity.ts";
import type { AgentAdapter } from "./base.ts";
import { ClaudeAdapter } from "./claude.ts";
import { CodexAdapter } from "./codex.ts";

export class AgentRegistry {
  private readonly adapters: Map<AgentId, AgentAdapter>;
  private readonly config: WorkerConfig;
  private readonly vaultFs: NodeVaultFS;
  private cachedDescriptors: AgentDescriptor[] | null = null;
  private cachedAt = 0;
  private pendingRefresh: Promise<AgentDescriptor[]> | null = null;
  private readonly cacheTtlMs = 5 * 60 * 1000;

  constructor(config: WorkerConfig, customAdapters?: Partial<Record<AgentId, AgentAdapter>>) {
    this.config = config;
    this.vaultFs = new NodeVaultFS(config.vaultPath);
    this.adapters = new Map<AgentId, AgentAdapter>([
      [
        "antigravity",
        customAdapters?.antigravity ??
          new AntigravityAdapter(config.binaries.antigravity, config.antigravityCaptureEffort),
      ],
      ["claude", customAdapters?.claude ?? new ClaudeAdapter(config.binaries.claude, config.claudeCaptureEffort)],
      ["codex", customAdapters?.codex ?? new CodexAdapter(config.binaries.codex, config.codexCaptureEffort)],
    ]);
  }

  getAdapter(id?: AgentId): AgentAdapter {
    const target = id ?? this.config.activeAgent;
    const adapter = this.adapters.get(target);
    if (!adapter) {
      throw new Error(`Unknown agent: ${target}`);
    }
    return adapter;
  }

  /**
   * Returns available agent descriptors. Cached in memory with stale-while-revalidate
   * so `GET /health` always responds in <5ms instead of spawning 3 CLI `--version` subprocesses.
   */
  async listDescriptors(forceRefresh = false): Promise<AgentDescriptor[]> {
    const now = Date.now();
    const isFresh = Boolean(this.cachedDescriptors && now - this.cachedAt < this.cacheTtlMs);
    if (!forceRefresh && isFresh) {
      return this.cachedDescriptors!;
    }

    const startRefresh = () => {
      if (this.pendingRefresh) return this.pendingRefresh;
      const adapters = Array.from(this.adapters.values());
      this.pendingRefresh = Promise.all(
        adapters.map(async (adapter): Promise<AgentDescriptor> => {
          const check = await adapter.isAvailable();
          return {
            id: adapter.id,
            displayName: adapter.displayName,
            capabilities: { ...adapter.capabilities },
            available: check.available,
            reason: check.reason,
          };
        }),
      )
        .then((results) => {
          this.cachedDescriptors = results;
          this.cachedAt = Date.now();
          return results;
        })
        .finally(() => {
          this.pendingRefresh = null;
        });
      return this.pendingRefresh;
    };

    // Stale-while-revalidate: serve cached result immediately while refreshing in background
    if (!forceRefresh && this.cachedDescriptors) {
      void startRefresh();
      return this.cachedDescriptors;
    }

    return startRefresh();
  }

  private async readCustomRules(): Promise<string | undefined> {
    if (await this.vaultFs.exists(SECRETARY_RULES_FILE)) {
      return this.vaultFs.readText(SECRETARY_RULES_FILE);
    }
    return undefined;
  }

  async processCapture(request: CaptureRequest): Promise<AgentOutcome> {
    const adapter = this.getAdapter(request.agent);

    let tempAudioPath: string | undefined;
    let resolvedAudioPath: string | undefined;

    if (request.audio) {
      if (!adapter.capabilities.audio) {
        return {
          status: "error",
          message: `Agent ${adapter.displayName} does not support direct audio file input in headless mode.`,
        };
      }

      if (request.audio.vaultPath) {
        resolvedAudioPath = this.vaultFs.resolvePath(request.audio.vaultPath);
      } else if (request.audio.base64) {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "obs-companion-audio-"));
        const safeName = path.basename(request.audio.fileName || "voice.webm");
        tempAudioPath = path.join(tmpDir, safeName);
        await fs.writeFile(tempAudioPath, base64ToBytes(request.audio.base64));
        resolvedAudioPath = tempAudioPath;
      }
    }

    try {
      const customRules = await this.readCustomRules();
      const prompt = buildSecretaryPrompt({
        request,
        customRules,
        audioFilePath: resolvedAudioPath,
        translateToEnglish: request.translateToEnglish ?? this.config.translateToEnglish,
      });

      return await adapter.runSecretary({
        vaultPath: this.config.vaultPath,
        prompt,
        timeoutMs: this.config.agentTimeoutMs,
        audioFilePath: resolvedAudioPath,
      });
    } finally {
      if (tempAudioPath) {
        await fs.rm(path.dirname(tempAudioPath), { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async processMerge(request: MergeRequest): Promise<MergeOutcome> {
    const adapter = this.getAdapter(request.agent);
    const prompt = buildMergePrompt(request);
    return adapter.runMerge({
      vaultPath: this.config.vaultPath,
      prompt,
      timeoutMs: this.config.agentTimeoutMs,
    });
  }
}
