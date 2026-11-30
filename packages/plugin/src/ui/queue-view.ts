import { ItemView, type WorkspaceLeaf } from "obsidian";
import type { CaptureActivity } from "@obs-companion/core";
import type ObsCompanionPlugin from "../main.ts";

export const QUEUE_VIEW = "obs-companion-queue";

const STATE_LABEL: Record<CaptureActivity["state"], string> = {
  queued: "Queued",
  processing: "Processing",
  done: "Completed",
  needs_clarification: "Needs input",
  error: "Failed",
  timed_out: "Timed out",
};

export class QueueView extends ItemView {
  private open = false;
  private refreshing = false;
  private snapshotKey = "";

  constructor(leaf: WorkspaceLeaf, private readonly plugin: ObsCompanionPlugin) {
    super(leaf);
  }

  getViewType(): string { return QUEUE_VIEW; }
  getDisplayText(): string { return "ObsCompanion Queue"; }
  getIcon(): string { return "list-checks"; }

  async onOpen(): Promise<void> {
    this.open = true;
    this.contentEl.addClass("obs-companion-queue");
    this.contentEl.setText("Loading processing queue…");
    this.registerInterval(window.setInterval(() => void this.refresh(), 3000));
    await this.refresh();
  }

  async onClose(): Promise<void> {
    this.open = false;
  }

  private async refresh(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const snapshot = await this.plugin.getQueueSnapshot();
      if (!this.open) return;
      const key = JSON.stringify(snapshot);
      if (key === this.snapshotKey) return;
      this.snapshotKey = key;

      const { contentEl } = this;
      contentEl.empty();
      const header = contentEl.createDiv({ cls: "obs-companion-queue-header" });
      header.createEl("h2", { text: "Processing queue" });
      header.createEl("button", { text: "New capture", cls: "mod-cta" })
        .addEventListener("click", () => void this.plugin.openCaptureModal());
      contentEl.createEl("p", { text: snapshot.agentStatus, cls: "obs-companion-queue-status" });
      if (snapshot.syncing) {
        contentEl.createEl("p", { text: "Syncing with Google Drive…" });
      }
      if (snapshot.warning) {
        contentEl.createEl("p", { text: snapshot.warning, cls: "obs-companion-queue-status" });
      }
      if (!snapshot.captures.length) {
        contentEl.createEl("p", { text: "No captures in the queue." });
        return;
      }
      const list = contentEl.createEl("ul", { cls: "obs-companion-queue-list" });
      for (const capture of snapshot.captures) {
        const row = list.createEl("li", { cls: "obs-companion-queue-row" });
        const heading = row.createDiv({ cls: "obs-companion-queue-heading" });
        heading.createEl("strong", { text: capture.title });
        heading.createSpan({ text: STATE_LABEL[capture.state], cls: `obs-companion-state-${capture.state}` });
        const started = capture.state === "processing" && capture.startedAt
          ? `Started ${new Date(capture.startedAt).toLocaleTimeString()}`
          : undefined;
        const metadata = [capture.agent, new Date(capture.createdAt).toLocaleString(), started].filter(Boolean).join(" · ");
        row.createDiv({ text: metadata, cls: "obs-companion-queue-status" });
        if (capture.detail) row.createDiv({ text: capture.detail, cls: "obs-companion-queue-detail" });
      }
    } catch {
      if (this.open) {
        this.snapshotKey = "";
        this.contentEl.setText("Could not read the processing queue. Retrying…");
      }
    } finally {
      this.refreshing = false;
    }
  }
}
