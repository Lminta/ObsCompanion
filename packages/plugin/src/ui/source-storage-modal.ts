import { App, Modal, Notice } from "obsidian";
import { CAPTURE_SOURCES_DIR } from "@obs-companion/core";
import type { VaultFS, VaultFileStat } from "@obs-companion/core";

interface SourceEntry extends VaultFileStat {
  notes: string[];
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export class SourceStorageModal extends Modal {
  private opened = false;

  constructor(app: App, private readonly vaultFiles: VaultFS) {
    super(app);
  }

  onOpen(): void {
    this.opened = true;
    this.setTitle("Source attachments");
    this.modalEl.addClass("obs-companion-task-modal");
    void this.reload();
  }

  private async inventory(): Promise<SourceEntry[]> {
    const files = await this.vaultFiles.listFiles(CAPTURE_SOURCES_DIR);
    const sources = new Map<string, SourceEntry>();
    for (const file of files) {
      const [folder, id, name, ...rest] = file.path.split("/");
      if (folder === CAPTURE_SOURCES_DIR && /^[0-9a-f]{24}$/.test(id) && name && !name.startsWith(".") && !rest.length) {
        sources.set(file.path, { ...file, notes: [] });
      }
    }
    if (!sources.size) return [];

    for (const note of this.app.vault.getMarkdownFiles()) {
      if (note.path.startsWith(`${CAPTURE_SOURCES_DIR}/`)) continue;
      const paths = new Set(Object.keys(this.app.metadataCache.resolvedLinks[note.path] ?? {}));
      const content = await this.app.vault.read(note);
      for (const match of content.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) {
        const target = match[1].trim();
        const resolved = sources.has(target) ? target : this.app.metadataCache.getFirstLinkpathDest(target, note.path)?.path;
        if (resolved) paths.add(resolved);
      }
      for (const path of paths) sources.get(path)?.notes.push(note.path);
    }
    return [...sources.values()].map((entry) => ({ ...entry, notes: entry.notes.sort() }))
      .sort((a, b) => b.size - a.size || a.path.localeCompare(b.path));
  }

  private async reload(message?: string): Promise<void> {
    this.contentEl.empty();
    this.contentEl.createEl("p", { text: "Reading attachment storage…" });
    try {
      const entries = await this.inventory();
      if (!this.opened) return;
      this.render(entries, message);
    } catch (err) {
      if (!this.opened) return;
      this.contentEl.empty();
      this.contentEl.createEl("p", { text: `Could not read attachments. ${err instanceof Error ? err.message : String(err)}` });
      this.contentEl.createEl("button", { text: "Retry" }).addEventListener("click", () => void this.reload());
    }
  }

  private render(entries: SourceEntry[], message?: string): void {
    const { contentEl } = this;
    contentEl.empty();
    const bytes = entries.reduce((sum, file) => sum + file.size, 0);
    contentEl.createEl("p", { text: `${entries.length} source ${entries.length === 1 ? "file" : "files"} · ${formatSize(bytes)}` });
    if (message) contentEl.createEl("p", { text: message, attr: { role: "status" } });
    if (!entries.length) return;

    const selected = new Set<string>();
    const list = contentEl.createDiv({ cls: "obs-companion-selection-list" });
    const actions = contentEl.createDiv({ cls: "obs-companion-task-actions" });
    const preview = actions.createEl("button", { text: "Preview cleanup" });
    preview.disabled = true;
    for (const entry of entries) {
      const row = list.createEl("label", { cls: "obs-companion-selection-row" });
      const check = row.createEl("input", { type: "checkbox" });
      const detail = row.createDiv();
      detail.createEl("strong", { text: `${entry.path.split("/").pop()} · ${formatSize(entry.size)}` });
      detail.createDiv({ text: entry.notes.length ? entry.notes.join(", ") : "No note links", cls: "obs-companion-queue-status" });
      check.addEventListener("change", () => {
        if (check.checked) selected.add(entry.path);
        else selected.delete(entry.path);
        preview.disabled = !selected.size;
      });
    }
    preview.addEventListener("click", async () => {
      preview.disabled = true;
      try {
        const current = (await this.inventory()).filter(({ path }) => selected.has(path));
        if (!this.opened) return;
        if (!current.length) await this.reload("The selected attachments are already gone.");
        else this.preview(current);
      } catch (err) {
        if (this.opened) await this.reload(`Could not prepare cleanup. ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  private preview(entries: SourceEntry[]): void {
    const { contentEl } = this;
    contentEl.empty();
    const bytes = entries.reduce((sum, file) => sum + file.size, 0);
    contentEl.createEl("p", { text: `Move ${entries.length} selected ${entries.length === 1 ? "file" : "files"} (${formatSize(bytes)}) to the vault trash?` });
    if (entries.some(({ notes }) => notes.length)) {
      contentEl.createEl("p", { text: "The listed notes will keep their links. Restore a source file from trash to make its links work again." });
    }
    const list = contentEl.createEl("ul", { cls: "obs-companion-selection-list" });
    for (const entry of entries) {
      const row = list.createEl("li");
      row.createEl("strong", { text: entry.path });
      row.createDiv({ text: entry.notes.length ? entry.notes.join(", ") : "No note links", cls: "obs-companion-queue-status" });
    }
    const actions = contentEl.createDiv({ cls: "obs-companion-task-actions" });
    const back = actions.createEl("button", { text: "Back" });
    const confirm = actions.createEl("button", { text: "Move to trash", cls: "mod-warning" });
    back.addEventListener("click", () => void this.reload());
    confirm.addEventListener("click", async () => {
      confirm.disabled = back.disabled = true;
      try {
        const paths = new Set(entries.map(({ path }) => path));
        const current = (await this.inventory()).filter(({ path }) => paths.has(path));
        if (!this.opened) return;
        if (JSON.stringify(current) !== JSON.stringify(entries)) {
          await this.reload("Attachment sizes or note links changed. Review a new cleanup preview.");
          return;
        }
        let moved = 0;
        const failed: string[] = [];
        for (const entry of current) {
          try {
            await this.app.vault.adapter.trashLocal(entry.path);
            moved++;
          } catch {
            failed.push(entry.path);
          }
        }
        const message = `Moved ${moved} ${moved === 1 ? "file" : "files"} to vault trash.`;
        new Notice(message);
        if (this.opened) await this.reload(failed.length ? `${message} Failed to move ${failed.join(", ")}.` : message);
      } catch (err) {
        if (this.opened) await this.reload(`Cleanup failed. ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  onClose(): void {
    this.opened = false;
    this.contentEl.empty();
  }
}
