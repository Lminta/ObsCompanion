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

  constructor(app: App, opts: CaptureModalOptions) {
    super(app);
    this.opts = opts;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("obs-companion-capture-modal");

    contentEl.createEl("h3", { text: "ObsCompanion — ИИ-секретарь" });

    const badgeText = this.opts.workerOnline
      ? `Локальный агент: ${this.opts.activeAgent}`
      : `Агент оффлайн → очередь Google Drive (${this.opts.activeAgent})`;
    const badge = contentEl.createDiv({
      text: badgeText,
      cls: `obs-companion-route-badge ${this.opts.workerOnline ? "is-online" : ""}`,
    });
    badge.setAttr("aria-label", badgeText);

    const textarea = contentEl.createEl("textarea", {
      cls: "obs-companion-textarea",
      attr: {
        placeholder:
          "Изложи идею, план, список дел или мысль... (Ctrl+Enter для отправки в автопилот)",
      },
    });

    const actions = contentEl.createDiv({ cls: "obs-companion-actions" });

    // Microphone button is ONLY rendered when the active agent supports audio input
    if (this.opts.audioSupported) {
      const voiceRow = actions.createDiv({ cls: "obs-companion-voice-row" });
      const recordBtn = voiceRow.createEl("button", {
        text: "🎙 Записать голос",
        cls: "obs-companion-record-btn",
      });
      const voiceStatus = voiceRow.createSpan({ cls: "obs-companion-voice-status" });

      recordBtn.addEventListener("click", async () => {
        if (this.mediaRecorder && this.mediaRecorder.state === "recording") {
          this.mediaRecorder.stop();
          recordBtn.removeClass("is-recording");
          recordBtn.setText("🎙 Перезаписать");
          return;
        }

        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
          new Notice("Запись аудио недоступна на этом устройстве.");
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
            const blob = new Blob(this.chunks, { type: this.recordedMime });
            const ab = await blob.arrayBuffer();
            this.recordedBytes = new Uint8Array(ab);
            const kb = Math.max(1, Math.round(this.recordedBytes.byteLength / 1024));
            voiceStatus.setText(`Записано: ${this.recordSeconds}с (${kb} КБ)`);
          };

          this.recordSeconds = 0;
          voiceStatus.setText("Запись: 0с...");
          this.recordTimer = window.setInterval(() => {
            this.recordSeconds++;
            voiceStatus.setText(`Запись: ${this.recordSeconds}с...`);
          }, 1000);

          this.mediaRecorder.start();
          recordBtn.addClass("is-recording");
          recordBtn.setText("⏹ Остановить");
        } catch (err) {
          this.stopTimer();
          this.stopStream();
          const msg = err instanceof Error ? err.message : String(err);
          new Notice(`Ошибка доступа к микрофону: ${msg}`);
        }
      });
    } else {
      actions.createDiv();
    }

    const submitBtn = actions.createEl("button", {
      text: "Отправить секретарю",
      cls: "mod-cta",
    });

    const handleSubmit = async () => {
      if (this.mediaRecorder && this.mediaRecorder.state === "recording") {
        new Notice("Сначала останови запись голоса.");
        return;
      }
      const text = textarea.value.trim();
      const hasAudio = Boolean(this.recordedBytes && this.recordedBytes.byteLength > 0);
      if (!text && !hasAudio) {
        new Notice("Введи текст или запиши голосовое сообщение.");
        return;
      }

      submitBtn.disabled = true;
      submitBtn.setText("Отправка...");
      this.close();

      await this.opts.onSubmit({
        source: hasAudio ? "voice" : "text",
        text: text || undefined,
        audioBytes: this.recordedBytes ?? undefined,
        audioMimeType: hasAudio ? this.recordedMime : undefined,
      });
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
