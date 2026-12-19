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
  INBOX_DIR,
  base64ToBytes,
  buildMergePrompt,
  buildSecretaryPrompt,
  decodeSourceDocument,
  retainedSourcePath,
  sha256Text,
  sourceFileError,
  sourceFileKind,
} from "@obs-companion/core";
import type { WorkerConfig } from "../config.ts";
import { NodeVaultFS } from "../node-adapters.ts";
import { captureNoteContext, saveCaptureDrafts } from "../capture-notes.ts";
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
      ["codex", customAdapters?.codex ?? new CodexAdapter(config.binaries.codex, config.codexCaptureEffort, config.codexCaptureFastMode)],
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

  async processCapture(request: CaptureRequest, onAgentTime?: (ms: number) => void): Promise<AgentOutcome> {
    const adapter = this.getAdapter(request.agent);
    return this.withScratchSpace(async (scratch) => {
      let audioFilePath: string | undefined;
      let sourcePath: string | undefined;
      let file: Parameters<typeof buildSecretaryPrompt>[0]["file"];

      if (request.file && request.audio) {
        return { status: "error", message: "Send one attached file or voice recording per capture.", permanent: true };
      }
      if (request.source === "file" && !request.file) {
        return { status: "error", message: "The capture is missing its source file.", permanent: true };
      }
      if (request.file) {
        const { fileName, mimeType, base64, vaultPath } = request.file;
        if (vaultPath && vaultPath !== `${INBOX_DIR}/${sha256Text(request.id)}.source`) {
          return { status: "error", message: "Invalid vault inbox source path.", permanent: true };
        }
        const kind = sourceFileKind(fileName, mimeType);
        const bytes = vaultPath
          ? await fs.readFile(await this.vaultFs.resolveSafePath(vaultPath))
          : base64ToBytes(base64 ?? "");
        const error = sourceFileError(kind, bytes.byteLength, adapter.capabilities);
        if (error || !kind) {
          return { status: "error", message: error ?? "Unsupported file type.", permanent: true };
        }

        const documentText = kind === "text" ? decodeSourceDocument(bytes) : undefined;

        sourcePath = await this.retainSource(request.id, fileName, bytes);
        const source = path.join(scratch, path.basename(sourcePath));
        if (kind !== "text") await fs.writeFile(source, bytes, { mode: 0o600 });
        file = { kind, path: source, name: fileName, text: documentText };
        if (kind === "audio") audioFilePath = source;
      }

      if (request.audio) {
        if (!adapter.capabilities.audio) {
          return {
            status: "error",
            message: `Agent ${adapter.displayName} does not support direct audio file input in headless mode.`,
            permanent: true,
          };
        }
        const { vaultPath, base64, fileName } = request.audio;
        const audioName = path.basename(retainedSourcePath(request.id, fileName || "voice.webm"));
        if (vaultPath && path.posix.dirname(vaultPath) !== INBOX_DIR) {
          return { status: "error", message: "Invalid vault inbox audio path.", permanent: true };
        }
        const bytes = vaultPath
          ? await fs.readFile(await this.vaultFs.resolveSafePath(vaultPath))
          : base64ToBytes(base64 ?? "");
        const error = sourceFileError("audio", bytes.byteLength, adapter.capabilities);
        if (error) return { status: "error", message: error, permanent: true };
        if (request.retainAudio) {
          sourcePath = await this.retainSource(request.id, audioName, bytes);
        }
        audioFilePath = path.join(scratch, audioName);
        await fs.writeFile(audioFilePath, bytes, { mode: 0o600 });
      }

      const [customRules, relatedNotes] = await Promise.all([
        this.readCustomRules(),
        captureNoteContext(this.vaultFs, [request.text, file?.text, request.file?.fileName].filter(Boolean).join(" ")),
      ]);
      const prompt = buildSecretaryPrompt({
        request,
        customRules: customRules?.slice(0, 8000),
        relatedNotes,
        audioFilePath,
        file,
        translateToEnglish: request.translateToEnglish ?? this.config.translateToEnglish,
      });

      const started = performance.now();
      const outcome = await adapter.runSecretary({
        vaultPath: scratch,
        prompt,
        timeoutMs: this.config.agentTimeoutMs,
        mediaFilePath: audioFilePath ?? (file?.kind === "video" ? file.path : undefined),
        imageFilePath: file?.kind === "image" ? file.path : undefined,
        capture: true,
      }).finally(() => onAgentTime?.(Math.round(performance.now() - started)));

      if (outcome.status !== "done") return outcome;
      const isAudioOrVideo = Boolean(audioFilePath || file?.kind === "video");
      if (isAudioOrVideo && !outcome.transcript?.trim()) {
        throw new Error("The agent did not return a transcript for the recording.");
      }
      return saveCaptureDrafts({
        vault: this.vaultFs, outcome, captureId: request.id,
        indexedNotes: new Set(relatedNotes.map(({ path }) => path)),
        sources: [request.text, file?.text, isAudioOrVideo ? outcome.transcript : undefined]
          .filter((source): source is string => typeof source === "string" && source.length > 0),
        sourcePath,
      });
    });
  }

  private async retainSource(id: string, name: string, bytes: Uint8Array): Promise<string> {
    const source = retainedSourcePath(id, name);
    const filename = await this.vaultFs.resolveSafePath(source);
    if (await this.vaultFs.exists(source)) {
      if (!(await fs.readFile(filename)).equals(bytes)) throw new Error("This capture already has a different original file.");
      return source;
    }
    await fs.mkdir(path.dirname(filename), { recursive: true });
    const temporary = await fs.mkdtemp(path.join(path.dirname(filename), ".upload-"));
    try {
      const staged = path.join(temporary, "source");
      await fs.writeFile(staged, bytes, { mode: 0o600 });
      await fs.rename(staged, filename);
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
    }
    return source;
  }

  async generateText(prompt: string, agent?: AgentId): Promise<AgentOutcome> {
    return this.withScratchSpace((vaultPath) => this.getAdapter(agent).runSecretary({
      vaultPath, prompt, timeoutMs: this.config.agentTimeoutMs,
    }));
  }

  private async withScratchSpace<T>(run: (directory: string) => Promise<T>): Promise<T> {
    const vaultPath = await fs.mkdtemp(path.join(os.tmpdir(), "obs-companion-generate-"));
    try {
      return await run(vaultPath);
    } finally {
      await fs.rm(vaultPath, { recursive: true, force: true }).catch(() => {});
    }
  }

  async processMerge(request: MergeRequest): Promise<MergeOutcome> {
    const adapter = this.getAdapter(request.agent);
    const prompt = buildMergePrompt(request);
    return this.withScratchSpace((vaultPath) => adapter.runMerge({
      vaultPath, prompt, timeoutMs: this.config.agentTimeoutMs,
    }));
  }
}
