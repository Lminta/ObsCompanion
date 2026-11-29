import { App, Modal } from "obsidian";

export interface ClarifyModalOptions {
  question: string;
  options?: string[];
  context?: string;
  onSubmit: (answer: string) => void;
}

/**
 * Shown ONLY in the rare edge case where the autopilot agent returns
 * `status: "needs_clarification"` and genuinely cannot proceed without user input.
 */
export class ClarifyModal extends Modal {
  private readonly opts: ClarifyModalOptions;

  constructor(app: App, opts: ClarifyModalOptions) {
    super(app);
    this.opts = opts;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: "Секретарю нужно уточнение" });
    contentEl.createEl("p", { text: this.opts.question });

    if (this.opts.context) {
      const ctx = contentEl.createEl("p");
      ctx.style.color = "var(--text-muted)";
      ctx.style.fontSize = "13px";
      ctx.setText(this.opts.context);
    }

    if (this.opts.options && this.opts.options.length > 0) {
      const optionsBox = contentEl.createDiv({ cls: "obs-companion-clarify-options" });
      for (const option of this.opts.options) {
        const btn = optionsBox.createEl("button", {
          text: option,
          cls: "obs-companion-clarify-option-btn",
        });
        btn.addEventListener("click", () => {
          this.close();
          this.opts.onSubmit(option);
        });
      }
    }

    const input = contentEl.createEl("textarea", {
      cls: "obs-companion-textarea",
      attr: { placeholder: "Или напиши свой ответ..." },
    });
    input.style.minHeight = "80px";

    const actions = contentEl.createDiv({ cls: "obs-companion-actions" });
    const cancelBtn = actions.createEl("button", { text: "Отмена" });
    cancelBtn.addEventListener("click", () => this.close());

    const submitBtn = actions.createEl("button", { text: "Отправить", cls: "mod-cta" });
    submitBtn.addEventListener("click", () => {
      const answer = input.value.trim();
      if (!answer) return;
      this.close();
      this.opts.onSubmit(answer);
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
