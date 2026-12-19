import { setIcon } from "obsidian";
import type { CaptureActivity } from "@obs-companion/core";

export const LEGACY_QUEUE_VIEW = "obs-companion-queue";

export interface QueueSnapshot {
  agentStatus: string;
  agentAvailable: boolean;
  syncing: boolean;
  warning?: string;
  captures: CaptureActivity[];
  localCaptures: CaptureActivity[];
}

const STATE_LABEL: Record<CaptureActivity["state"], string> = {
  queued: "Queued",
  processing: "Processing",
  done: "Completed",
  needs_clarification: "Needs input",
  error: "Failed",
  timed_out: "Timed out",
};

const COMMENTARY_LABEL = {
  queued: "Batch review waiting for the queue to finish",
  processing: "Reviewing the completed batch",
  done: "Batch review added commentary or links",
  omitted: "Batch review finished",
  error: "Batch review failed. The notes are available.",
};

function isLongRunning(capture: CaptureActivity): boolean {
  return capture.state === "processing" && Boolean(capture.startedAt) && Date.now() - Date.parse(capture.startedAt!) >= 60_000;
}

function formatDuration(milliseconds: number): string {
  return milliseconds < 1000 ? `${milliseconds} ms` : `${(milliseconds / 1000).toFixed(1)} s`;
}

export class CaptureQueue {
  private timer?: number;
  private refreshing = false;
  private snapshotKey = "";

  constructor(
    private readonly element: HTMLElement,
    private readonly load: () => Promise<QueueSnapshot>,
    private readonly updateSummary: (activeCount: number, snapshot: QueueSnapshot) => void,
    private readonly onRetryFailed?: () => Promise<void>,
  ) {}

  start(): void {
    this.element.setText("Loading queue…");
    this.timer = window.setInterval(() => void this.refresh(), 3000);
    void this.refresh();
  }

  stop(): void {
    window.clearInterval(this.timer);
    this.timer = undefined;
  }

  async refresh(): Promise<void> {
    if (this.timer === undefined || this.refreshing) return;
    this.refreshing = true;
    try {
      const snapshot = await this.load();
      if (this.timer === undefined) return;
      const key = JSON.stringify([snapshot, snapshot.captures.map(isLongRunning)]);
      if (key === this.snapshotKey) return;
      this.render(snapshot);
      this.snapshotKey = key;
    } catch {
      if (this.timer !== undefined) {
        this.snapshotKey = "";
        this.element.setText("Could not read the queue. Retrying…");
      }
    } finally {
      this.refreshing = false;
    }
  }

  private render(snapshot: QueueSnapshot): void {
    const { syncing, warning, captures, localCaptures } = snapshot;
    const { element } = this;
    element.empty();
    const active = captures.filter(({ state }) => state === "queued" || state === "processing");
    const recent = captures.filter(({ state }) => state !== "queued" && state !== "processing");
    this.updateSummary(active.length, snapshot);

    if (syncing) element.createDiv({ text: "Syncing with Google Drive…", cls: "obs-companion-queue-status" });
    if (warning) element.createDiv({ text: warning, cls: "obs-companion-queue-status" });
    const failedCount = captures.filter(({ state }) => state === "error" || state === "timed_out").length;
    if (failedCount > 0 && this.onRetryFailed) {
      const retryRow = element.createDiv({ cls: "obs-companion-queue-actions" });
      const retryBtn = retryRow.createEl("button", {
        text: `Retry failed (${failedCount})`,
        attr: { type: "button" },
      });
      retryBtn.addEventListener("click", async () => {
        retryBtn.disabled = true;
        retryBtn.setText("Retrying…");
        try {
          await this.onRetryFailed?.();
          this.snapshotKey = "";
          await this.refresh();
        } finally {
          retryBtn.disabled = false;
          retryBtn.setText(`Retry failed (${failedCount})`);
        }
      });
    }
    if (!captures.length && !localCaptures.length) {
      const empty = element.createDiv({ cls: "obs-companion-queue-empty" });
      setIcon(empty.createSpan({ cls: "obs-companion-empty-icon" }), "inbox");
      empty.createEl("strong", { text: warning || !snapshot.agentAvailable ? "No local captures" : "No captures in the queue" });
      if (!syncing) empty.createEl("p", { text: "Send a capture to follow its progress here." });
      return;
    }
    this.renderGroup("Active", active);
    this.renderGroup("Local inbox", localCaptures, "Awaiting confirmation");
    this.renderGroup("Recent activity", recent);
  }

  private renderGroup(label: string, captures: CaptureActivity[], stateLabel?: string): void {
    if (!captures.length) return;
    this.element.createEl("h4", { text: label, cls: "obs-companion-queue-group" });
    const list = this.element.createEl("ul", { cls: "obs-companion-queue-list" });
    for (const capture of captures) {
      const row = list.createEl("li", { cls: "obs-companion-queue-row" });
      const heading = row.createDiv({ cls: "obs-companion-queue-heading" });
      heading.createEl("strong", { text: capture.title });
      heading.createSpan({
        text: stateLabel ?? (isLongRunning(capture) ? "Still processing" : STATE_LABEL[capture.state]),
        cls: `obs-companion-state obs-companion-state-${capture.state}`,
      });
      const timestamp = capture.state === "processing" && capture.startedAt
        ? `Started ${new Date(capture.startedAt).toLocaleTimeString()}`
        : new Date(capture.createdAt).toLocaleString();
      const metadata = [capture.agent, timestamp].filter(Boolean).join(" · ");
      row.createDiv({ text: metadata, cls: "obs-companion-queue-status" });
      if (capture.detail) row.createDiv({ text: capture.detail, cls: "obs-companion-queue-detail" });
      if (capture.nextRetryAt && (capture.state === "error" || capture.state === "timed_out")) {
        row.createDiv({
          text: `Next auto-retry · ${new Date(capture.nextRetryAt).toLocaleTimeString()}`,
          cls: "obs-companion-queue-status",
        });
      }
      const { uploadMs, queueMs, agentMs } = capture.timings ?? {};
      const timings = [
        uploadMs === undefined ? undefined : `Upload ${formatDuration(uploadMs)}`,
        queueMs === undefined ? undefined : `Queue ${formatDuration(queueMs)}`,
        agentMs === undefined ? undefined : `Agent ${formatDuration(agentMs)}`,
      ].filter(Boolean);
      if (timings.length) row.createDiv({ text: timings.join(" · "), cls: "obs-companion-queue-status" });
      if (capture.commentary) row.createDiv({ text: COMMENTARY_LABEL[capture.commentary], cls: "obs-companion-queue-status" });
    }
  }
}
