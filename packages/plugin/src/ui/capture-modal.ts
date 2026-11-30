import { App, Modal, Notice } from "obsidian";
import type { AgentId } from "@obs-companion/core";

export interface CaptureSubmitPayload {
  source: "text" | "voice";
  text?: string;
  audioBytes?: Uint8Array;
  audioMimeType?: string;
}

export interface CaptureModalOptions {
  activeAgent: AgentId;
  workerOnline: boolean;
  agentAvailable?: boolean;
  audioSupported: boolean;
  onSubmit: (payload: CaptureSubmitPayload) => Promise<void>;
}

function pickSupportedAudioMime(): string {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/mp4",
  ];
  if (typeof MediaRecorder === "undefined") return "audio/webm";
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return "";
}

export class CaptureModal extends Modal {
  private readonly opts: CaptureModalOptions;
  private mediaRecorder: MediaRecorder | null = null;
  private mediaStream: MediaStream | null = null;
  private chunks: BlobPart[] = [];
  private recordedBytes: Uint8Array | null = null;
  private recordedMime = "audio/webm";
  private recordTimer: number | null = null;
  private recordSeconds = 0;
  private finishingRecording = false;
  private draftText = "";

  constructor(app: App, opts: CaptureModalOptions) {
    super(app);
    this.opts = opts;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.modalEl.addClass("obs-companion-capture-dialog");
    contentEl.addClass("obs-companion-capture-modal");

    contentEl.createEl("h3", { text: "ObsCompanion — AI Secretary" });

    const badgeText = this.opts.workerOnline
      ? `${this.opts.activeAgent} · ${this.opts.agentAvailable === false ? "Unavailable" : "Local worker online"}`
      : `Worker offline · Vault inbox (${this.opts.activeAgent})`;
    const badge = contentEl.createDiv({
      text: badgeText,
      cls: `obs-companion-route-badge ${this.opts.workerOnline && this.opts.agentAvailable !== false ? "is-online" : ""}`,
    });
    badge.setAttr("aria-label", badgeText);

    const textarea = contentEl.createEl("textarea", {
      cls: "obs-companion-textarea",
      attr: {
        placeholder:
          "Write an idea, plan, task list, or thought... (Ctrl+Enter to send on autopilot)",
      },
    });
    textarea.value = this.draftText;

    const actions = contentEl.createDiv({ cls: "obs-companion-actions" });

    // Microphone button is ONLY rendered when the active agent supports audio input
    if (this.opts.audioSupported) {
      const voiceRow = actions.createDiv({ cls: "obs-companion-voice-row" });
      const recordBtn = voiceRow.createEl("button", {
        text: "🎙 Record voice",
        cls: "obs-companion-record-btn",
      });
      const voiceStatus = voiceRow.createSpan({ cls: "obs-companion-voice-status" });

      recordBtn.addEventListener("click", async () => {
        if (this.finishingRecording) return;
        if (this.mediaRecorder && this.mediaRecorder.state === "recording") {
          this.finishingRecording = true;
          this.mediaRecorder.stop();
          recordBtn.removeClass("is-recording");
          recordBtn.setText("🎙 Re-record");
          return;
        }

        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
          new Notice("Audio recording is not available on this device.");
          return;
        }

        try {
          this.recordedBytes = null;
          this.chunks = [];
          this.mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
          const mime = pickSupportedAudioMime();
          this.recordedMime = mime || "audio/webm";
          this.mediaRecorder = mime
            ? new MediaRecorder(this.mediaStream, { mimeType: mime })
            : new MediaRecorder(this.mediaStream);

          this.mediaRecorder.ondataavailable = (ev) => {
            if (ev.data.size > 0) this.chunks.push(ev.data);
          };

          this.mediaRecorder.onstop = async () => {
            this.stopTimer();
            this.stopStream();
            try {
              const blob = new Blob(this.chunks, { type: this.recordedMime });
              this.recordedBytes = new Uint8Array(await blob.arrayBuffer());
              const kb = Math.max(1, Math.round(this.recordedBytes.byteLength / 1024));
              voiceStatus.setText(`Recorded: ${this.recordSeconds}s (${kb} KB)`);
            } catch {
              new Notice("Could not read the recording. Please record again.");
            } finally {
              this.finishingRecording = false;
            }
          };

          this.recordSeconds = 0;
          voiceStatus.setText("Recording: 0s...");
          this.recordTimer = window.setInterval(() => {
            this.recordSeconds++;
            voiceStatus.setText(`Recording: ${this.recordSeconds}s...`);
          }, 1000);

          this.mediaRecorder.start();
          recordBtn.addClass("is-recording");
          recordBtn.setText("⏹ Stop");
        } catch (err) {
          this.stopTimer();
          this.stopStream();
          const msg = err instanceof Error ? err.message : String(err);
          new Notice(`Microphone access error: ${msg}`);
        }
      });
    } else {
      actions.createDiv();
    }

    const submitBtn = actions.createEl("button", {
      text: "Send to Secretary",
      cls: "mod-cta",
    });

    const handleSubmit = async () => {
      if (submitBtn.disabled) return;
      if (this.finishingRecording) return;
      if (this.mediaRecorder && this.mediaRecorder.state === "recording") {
        new Notice("Stop voice recording first.");
        return;
      }
      const text = textarea.value;
      const hasAudio = Boolean(this.recordedBytes && this.recordedBytes.byteLength > 0);
      if (!text.trim() && !hasAudio) {
        new Notice("Enter text or record a voice memo first.");
        return;
      }

      submitBtn.disabled = true;
      submitBtn.setText("Sending...");
      const payload: CaptureSubmitPayload = {
        source: hasAudio ? "voice" : "text",
        text: text.trim() ? text : undefined,
        audioBytes: this.recordedBytes ?? undefined,
        audioMimeType: hasAudio ? this.recordedMime : undefined,
      };
      this.draftText = text;
      this.close();
      try {
        await this.opts.onSubmit(payload);
      } catch (err) {
        new Notice(`Could not save capture: ${err instanceof Error ? err.message : String(err)}`, 7000);
        this.open();
      }
    };

    submitBtn.addEventListener("click", () => {
      void handleSubmit();
    });

    textarea.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        void handleSubmit();
      }
    });

    window.setTimeout(() => textarea.focus(), 50);
  }

  private stopTimer(): void {
    if (this.recordTimer !== null) {
      window.clearInterval(this.recordTimer);
      this.recordTimer = null;
    }
  }

  private stopStream(): void {
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        track.stop();
      }
      this.mediaStream = null;
    }
  }

  onClose(): void {
    this.stopTimer();
    if (this.mediaRecorder && this.mediaRecorder.state === "recording") {
      this.mediaRecorder.stop();
    }
    this.stopStream();
    this.contentEl.empty();
  }
}
