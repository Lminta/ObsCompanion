import { App, Modal, Notice, setIcon } from "obsidian";
import { sourceFileAccept, sourceFileError, sourceFileKind } from "@obs-companion/core";
import type { AgentCapabilities, CaptureSource } from "@obs-companion/core";
import { CaptureQueue, type QueueSnapshot } from "./queue-view.ts";

export interface CaptureSubmitPayload {
  source: CaptureSource;
  text?: string;
  audioBytes?: Uint8Array;
  audioMimeType?: string;
  file?: { fileName: string; mimeType: string; bytes: Uint8Array };
}

export type CapturePanel = "capture" | "queue";

export interface CaptureModalOptions {
  panel: CapturePanel;
  capabilities: Pick<AgentCapabilities, "audio" | "image" | "video">;
  loadQueue: () => Promise<QueueSnapshot>;
  onRetryFailed?: () => Promise<void>;
  onSubmit: (payload: CaptureSubmitPayload) => Promise<void>;
  onClosed: () => void;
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
  private queue?: CaptureQueue;
  private captureTab?: HTMLButtonElement;
  private queueTab?: HTMLButtonElement;
  private textarea?: HTMLTextAreaElement;
  private activityPanel?: HTMLElement;
  private captureVisible = false;

  constructor(app: App, opts: CaptureModalOptions) {
    super(app);
    this.opts = opts;
  }

  onOpen(): void {
    const { contentEl } = this;
    this.captureVisible = true;
    contentEl.empty();
    this.modalEl.addClass("obs-companion-capture-dialog");
    contentEl.addClass("obs-companion-capture-modal");

    const header = contentEl.createDiv({ cls: "obs-companion-header" });
    const brand = header.createDiv({ cls: "obs-companion-brand" });
    setIcon(brand.createSpan({ cls: "obs-companion-brand-icon" }), "sparkles");
    brand.createEl("h2", { text: "ObsCompanion" });

    const workerStatus = header.createDiv({
      text: "Checking worker…",
      cls: "obs-companion-route-badge",
    });
    const nav = contentEl.createDiv({ cls: "obs-companion-nav" });
    this.captureTab = nav.createEl("button", { text: "Capture", attr: { type: "button" } });
    this.queueTab = nav.createEl("button", { text: "Queue", attr: { type: "button" } });
    this.captureTab.addEventListener("click", () => this.selectPanel("capture"));
    this.queueTab.addEventListener("click", () => this.selectPanel("queue"));

    const panels = contentEl.createDiv({ cls: "obs-companion-panels" });
    const composer = panels.createEl("section", { cls: "obs-companion-composer" });
    composer.createEl("h3", { text: "New capture" });
    const editor = composer.createDiv({ cls: "obs-companion-editor" });
    const textarea = editor.createEl("textarea", {
      cls: "obs-companion-textarea",
      attr: {
        placeholder: "Write an idea, task, or note…",
        "aria-label": "Capture text",
      },
    });
    this.textarea = textarea;

    const actions = editor.createDiv({ cls: "obs-companion-actions" });
    const { capabilities } = this.opts;
    let selectedFile: File | undefined;
    let voiceStatus: HTMLElement | undefined;
    let recordButton: HTMLButtonElement | undefined;
    let removeRecording: HTMLButtonElement | undefined;

    // Microphone button is ONLY rendered when the active agent supports audio input
    if (capabilities.audio) {
      const voiceRow = actions.createDiv({ cls: "obs-companion-voice-row" });
      const recordBtn = voiceRow.createEl("button", { text: "Record voice", cls: "obs-companion-record-btn" });
      recordButton = recordBtn;
      const status = composer.createDiv({ cls: "obs-companion-voice-status", attr: { role: "status" } });
      voiceStatus = status;
      removeRecording = voiceRow.createEl("button", { text: "Remove recording", attr: { type: "button" } });
      removeRecording.hidden = true;
      removeRecording.addEventListener("click", () => {
        this.recordedBytes = null;
        status.empty();
        recordBtn.setText("Record voice");
        removeRecording!.hidden = true;
      });

      recordBtn.addEventListener("click", async () => {
        if (this.finishingRecording || selectedFile) return;
        if (this.mediaRecorder && this.mediaRecorder.state === "recording") {
          this.finishingRecording = true;
          this.mediaRecorder.stop();
          recordBtn.removeClass("is-recording");
          recordBtn.setText("Record again");
          return;
        }

        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
          new Notice("Audio recording is not available on this device.");
          return;
        }

        try {
          this.recordedBytes = null;
          removeRecording!.hidden = true;
          this.chunks = [];
          recordBtn.disabled = true;
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          if (!this.captureVisible || submitBtn.disabled || selectedFile) {
            stream.getTracks().forEach((track) => track.stop());
            return;
          }
          this.mediaStream = stream;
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
              status.setText(`Voice recording ready · ${this.recordSeconds}s · ${kb} KB`);
              removeRecording!.hidden = false;
            } catch {
              new Notice("Could not read the recording. Please record again.");
            } finally {
              this.finishingRecording = false;
            }
          };

          this.recordSeconds = 0;
          status.setText("Recording · 0s");
          this.recordTimer = window.setInterval(() => {
            this.recordSeconds++;
            status.setText(`Recording · ${this.recordSeconds}s`);
          }, 1000);

          this.mediaRecorder.start();
          recordBtn.addClass("is-recording");
          recordBtn.setText("Stop recording");
        } catch (err) {
          this.stopTimer();
          this.stopStream();
          const msg = err instanceof Error ? err.message : String(err);
          new Notice(`Microphone access error: ${msg}`);
        } finally {
          if (!submitBtn.disabled) recordBtn.disabled = false;
        }
      });
    }

    const picker = actions.createEl("input", { type: "file" });
    picker.accept = sourceFileAccept(capabilities);
    picker.hidden = true;
    const attachButton = actions.createEl("button", { text: "Attach file", attr: { type: "button" } });
    const fileRow = composer.createDiv({ cls: "obs-companion-attachment" });
    fileRow.hidden = true;
    const fileLabel = fileRow.createSpan({ attr: { role: "status" } });
    const removeFile = fileRow.createEl("button", { text: "Remove file", attr: { type: "button" } });
    const fileError = composer.createDiv({ cls: "obs-companion-attachment-error", attr: { role: "status" } });

    const clearFile = () => {
      selectedFile = undefined;
      fileRow.hidden = true;
      attachButton.disabled = false;
      if (recordButton) recordButton.disabled = false;
      fileError.empty();
    };
    removeFile.addEventListener("click", clearFile);
    attachButton.addEventListener("click", () => {
      if (this.recordedBytes || this.finishingRecording || this.mediaRecorder?.state === "recording") {
        fileError.setText("Send or remove the voice recording before attaching a file.");
        return;
      }
      picker.click();
    });
    picker.addEventListener("change", () => {
      const file = picker.files?.[0];
      picker.value = "";
      if (!file) return;
      const kind = sourceFileKind(file.name, file.type);
      const error = sourceFileError(kind, file.size, capabilities);
      fileError.setText(error ?? "");
      if (error) return;
      selectedFile = file;
      fileLabel.setText(`${file.name} · ${Math.max(1, Math.round(file.size / 1024))} KB`);
      fileRow.hidden = false;
      attachButton.disabled = true;
      if (recordButton) recordButton.disabled = true;
    });

    const submitBtn = actions.createEl("button", {
      text: "Send capture",
      cls: "mod-cta obs-companion-send",
      attr: { title: "Send capture (Ctrl or Command + Enter)" },
    });

    const activity = panels.createEl("section", {
      cls: "obs-companion-activity",
      attr: { tabindex: "-1", "aria-label": "Processing queue" },
    });
    this.activityPanel = activity;
    const queueHeader = activity.createDiv({ cls: "obs-companion-queue-header" });
    queueHeader.createEl("h3", { text: "Processing queue" });
    const queueCount = queueHeader.createSpan({ cls: "obs-companion-queue-count" });
    queueCount.hidden = true;
    this.queue = new CaptureQueue(activity.createDiv({ cls: "obs-companion-queue" }), this.opts.loadQueue, (count, snapshot) => {
      queueCount.hidden = count === 0;
      queueCount.setText(`${count} active`);
      this.queueTab?.setText(count ? `Queue (${count})` : "Queue");
      workerStatus.setText(snapshot.agentStatus);
      workerStatus.toggleClass("is-online", snapshot.agentAvailable);
    }, this.opts.onRetryFailed);
    this.queue.start();

    const handleSubmit = async () => {
      if (submitBtn.disabled) return;
      if (this.finishingRecording) return;
      if (this.mediaRecorder && this.mediaRecorder.state === "recording") {
        new Notice("Stop voice recording first.");
        return;
      }
      const text = textarea.value;
      const hasAudio = Boolean(this.recordedBytes && this.recordedBytes.byteLength > 0);
      if (!text.trim() && !hasAudio && !selectedFile) {
        new Notice("Enter text, attach a file, or record a voice memo first.");
        return;
      }

      submitBtn.disabled = true;
      textarea.readOnly = true;
      if (recordButton) recordButton.disabled = true;
      if (removeRecording) removeRecording.disabled = true;
      attachButton.disabled = true;
      removeFile.disabled = true;
      submitBtn.setText("Sending...");
      this.selectPanel("queue");
      try {
        const file = selectedFile;
        const payload: CaptureSubmitPayload = {
          source: file ? "file" : hasAudio ? "voice" : "text",
          text: text.trim() ? text : undefined,
          audioBytes: this.recordedBytes ?? undefined,
          audioMimeType: hasAudio ? this.recordedMime : undefined,
          file: file && { fileName: file.name, mimeType: file.type, bytes: new Uint8Array(await file.arrayBuffer()) },
        };
        await this.opts.onSubmit(payload);
        textarea.value = "";
        this.recordedBytes = null;
        clearFile();
        if (removeRecording) removeRecording.hidden = true;
        recordButton?.setText("Record voice");
        voiceStatus?.empty();
      } catch (err) {
        new Notice(`Could not save capture: ${err instanceof Error ? err.message : String(err)}`, 7000);
        if (this.captureVisible) this.selectPanel("capture");
      } finally {
        if (recordButton) recordButton.disabled = Boolean(selectedFile);
        if (removeRecording) removeRecording.disabled = false;
        attachButton.disabled = Boolean(selectedFile);
        removeFile.disabled = false;
        textarea.readOnly = false;
        submitBtn.disabled = false;
        submitBtn.setText("Send capture");
        void this.queue?.refresh();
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

    this.selectPanel(this.opts.panel);
  }

  selectPanel(panel: CapturePanel): void {
    this.contentEl.dataset.panel = panel;
    this.captureTab?.setAttr("aria-pressed", String(panel === "capture"));
    this.queueTab?.setAttr("aria-pressed", String(panel === "queue"));
    if (panel === "capture") {
      this.textarea?.focus();
    } else {
      this.activityPanel?.focus();
      void this.queue?.refresh();
    }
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
    this.captureVisible = false;
    this.queue?.stop();
    this.stopTimer();
    if (this.mediaRecorder && this.mediaRecorder.state === "recording") {
      this.mediaRecorder.stop();
    }
    this.stopStream();
    this.contentEl.empty();
    this.opts.onClosed();
  }
}
