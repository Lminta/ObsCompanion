import type {
  AgentId,
  AgentCapabilities,
  AgentOutcome,
  CaptureRequest,
  HttpClient,
  MergeOutcome,
  MergeRequest,
  WorkerHealthResponse,
  WorkerQueueResponse,
} from "@obs-companion/core";

const DEFAULT_AUDIO_CAPABILITY: Record<AgentId, boolean> = {
  antigravity: true,
  claude: false,
  codex: false,
};

export interface BridgeConfig {
  workerUrl: string;
  workerToken: string;
  activeAgent: AgentId;
}

export class WorkerQueueHttpError extends Error {
  constructor(readonly status: number) {
    super(`Worker queue returned HTTP ${status}`);
  }
}

export class BridgeClient {
  private readonly http: HttpClient;
  private getConfig: () => BridgeConfig;
  private lastHealth: WorkerHealthResponse | null = null;

  constructor(http: HttpClient, getConfig: () => BridgeConfig) {
    this.http = http;
    this.getConfig = getConfig;
  }

  private baseUrl(): string {
    return this.getConfig().workerUrl.replace(/\/+$/, "");
  }

  private authHeaders(): Record<string, string> {
    const token = this.getConfig().workerToken.trim();
    return {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  getCachedHealth(): WorkerHealthResponse | null {
    return this.lastHealth;
  }

  /**
   * Checks whether the local worker (Linux PC or Omalauncher Arch proot) is reachable.
   * Uses a short timeout so offline fallback to Google Drive inbox stays snappy.
   */
  async checkHealth(timeoutMs = 1500): Promise<WorkerHealthResponse | null> {
    const base = this.baseUrl();
    if (!base) {
      this.lastHealth = null;
      return null;
    }

    try {
      const res = await this.http.request({
        url: `${base}/health`,
        method: "GET",
        timeoutMs,
      });
      if (res.status >= 200 && res.status < 300) {
        const parsed = res.json<WorkerHealthResponse>();
        if (parsed && parsed.ok) {
          this.lastHealth = parsed;
          return parsed;
        }
      }
    } catch {
      // Worker offline or unreachable -> caller falls back to Google Drive inbox
    }
    this.lastHealth = null;
    return null;
  }

  /**
   * Returns true ONLY when the selected agent natively supports audio file input.
   * When false (Claude Code / Codex), the UI hides the microphone button.
   */
  getCaptureCapabilities(agentId?: AgentId): Pick<AgentCapabilities, "audio" | "image" | "video"> {
    const id = agentId ?? this.getConfig().activeAgent;
    const live = this.lastHealth?.agents.find((a) => a.id === id);
    return live?.capabilities ?? {
      audio: DEFAULT_AUDIO_CAPABILITY[id] ?? false,
      image: id === "codex" || id === "antigravity",
      video: id === "antigravity",
    };
  }

  async sendCapture(request: CaptureRequest): Promise<AgentOutcome> {
    const res = await this.http.request({
      url: `${this.baseUrl()}/capture`,
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify(request),
      timeoutMs: 310_000,
    });
    if (res.status < 200 || res.status >= 300) {
      return {
        status: "error",
        message: `Worker HTTP ${res.status}: ${res.text().slice(0, 300)}`,
      };
    }
    return res.json<AgentOutcome>();
  }

  async getQueue(): Promise<WorkerQueueResponse | null> {
    const base = this.baseUrl();
    if (!base) return null;
    const res = await this.http.request({
      url: `${base}/queue`,
      method: "GET",
      headers: this.authHeaders(),
      timeoutMs: 2500,
    });
    if (res.status !== 200) throw new WorkerQueueHttpError(res.status);
    return res.json<WorkerQueueResponse>();
  }

  async retryBackgroundJobs(): Promise<{ processedInbox: string[]; resolvedConflicts: string[]; errors: string[] }> {
    const res = await this.http.request({
      url: `${this.baseUrl()}/sync?retryFailed=true`,
      method: "POST",
      headers: this.authHeaders(),
    });
    if (res.status !== 200) throw new Error(`Worker returned HTTP ${res.status}.`);
    return res.json();
  }

  async summarize(content: string): Promise<string> {
    const res = await this.http.request({
      url: `${this.baseUrl()}/summarize`,
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify({ content, agent: this.getConfig().activeAgent }),
      timeoutMs: 310_000,
    });
    if (res.status === 404) throw new Error("Update the local worker to generate a summary.");
    if (res.status === 401) throw new Error("The local worker rejected the plugin’s bearer token.");
    const outcome = res.json<AgentOutcome>();
    if (outcome.status === "done") return outcome.summary;
    if (outcome.status === "needs_clarification") throw new Error(outcome.question);
    throw new Error(outcome.message || `The worker returned HTTP ${res.status}.`);
  }

  async sendMerge(request: MergeRequest): Promise<MergeOutcome> {
    const res = await this.http.request({
      url: `${this.baseUrl()}/merge`,
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify(request),
      timeoutMs: 180_000,
    });
    if (res.status < 200 || res.status >= 300) {
      return {
        status: "error",
        message: `Worker merge HTTP ${res.status}: ${res.text().slice(0, 300)}`,
      };
    }
    return res.json<MergeOutcome>();
  }
}
