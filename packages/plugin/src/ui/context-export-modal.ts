import { App, Modal, Notice, TFile, getAllTags, parseLinktext } from "obsidian";
import { CAPTURE_SOURCES_DIR, generateId } from "@obs-companion/core";

type RelatedBy = "wikilinks" | "tag" | "folder";

export class ContextExportModal extends Modal {
  private revision = 0;

  constructor(
    app: App,
    private readonly note: TFile,
    private readonly selection: string,
    private readonly summarize: (content: string) => Promise<string>,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("Export context");
    this.modalEl.addClass("obs-companion-task-modal");
    const { app, contentEl, note, selection } = this;
    const candidates = app.vault.getMarkdownFiles().filter((file) =>
      file !== note && !file.path.startsWith(`${CAPTURE_SOURCES_DIR}/`),
    );
    const chosen = new Set<TFile>();
    const tags = new Map(candidates.map((file) => [file, getAllTags(app.metadataCache.getFileCache(file) ?? {}) ?? []]));
    const noteTags = getAllTags(app.metadataCache.getFileCache(note) ?? {}) ?? [];
    const allTags = [...new Set([...noteTags, ...[...tags.values()].flat()])].sort();
    const noteFolders = [...new Set(candidates.flatMap((file) => {
      const segments = file.path.split("/").slice(0, -1);
      return segments.map((_, index) => segments.slice(0, index + 1).join("/"));
    }))].sort();

    contentEl.createEl("p", { text: note.path });
    const filters = contentEl.createDiv({ cls: "obs-companion-export-filters" });
    const primary = filters.createEl("select", { attr: { "aria-label": "Primary content" } });
    if (selection) primary.createEl("option", { value: "selection", text: "Selected excerpt" });
    primary.createEl("option", { value: "note", text: "Full note" });
    const method = filters.createEl("select", { attr: { "aria-label": "Find related notes by" } });
    method.createEl("option", { value: "wikilinks", text: "Find by wikilink" });
    method.createEl("option", { value: "tag", text: "Find by tag" });
    method.createEl("option", { value: "folder", text: "Find by folder" });
    const filter = filters.createEl("select", { attr: { "aria-label": "Tag or folder" } });
    const matches = contentEl.createDiv({ cls: "obs-companion-selection-list" });
    const chosenText = contentEl.createDiv({ cls: "obs-companion-queue-status", attr: { role: "status" } });
    const selected = contentEl.createDiv({ cls: "obs-companion-export-filters" });
    const preview = contentEl.createEl("textarea", {
      cls: "obs-companion-export-preview",
      attr: { readonly: "", "aria-label": "Export preview", spellcheck: "false" },
    });
    const status = contentEl.createDiv({ cls: "obs-companion-queue-status", attr: { role: "status" } });
    const actions = contentEl.createDiv({ cls: "obs-companion-task-actions" });
    const summaryButton = actions.createEl("button", { text: "Generate summary" });
    const copyButton = actions.createEl("button", { text: "Copy" });
    const saveButton = actions.createEl("button", { text: "Save Markdown to vault", cls: "mod-cta" });
    let bundle = "";
    let showingSummary = false;

    const setEnabled = (enabled: boolean) => {
      summaryButton.disabled = copyButton.disabled = saveButton.disabled = !enabled;
    };

    const refresh = async () => {
      const revision = ++this.revision;
      setEnabled(false);
      showingSummary = false;
      summaryButton.setText("Generate summary");
      status.setText("Preparing preview…");
      chosenText.setText(`${chosen.size} related ${chosen.size === 1 ? "note" : "notes"} selected`);
      selected.empty();
      for (const file of chosen) {
        const remove = selected.createEl("button", { text: file.path, attr: { "aria-label": `Remove ${file.path}` } });
        remove.addEventListener("click", () => {
          chosen.delete(file);
          renderMatches();
          void refresh();
        });
      }
      try {
        const excerpt = primary.value === "selection";
        const text = excerpt ? selection : await app.vault.cachedRead(note);
        const sections = await Promise.all([...chosen].map(async (file) => `## ${file.path}\n\n${await app.vault.cachedRead(file)}`));
        if (revision !== this.revision) return;
        bundle = [`# ${note.path}${excerpt ? " (excerpt)" : ""}\n\n${text}`, ...sections].join("\n\n---\n\n");
        preview.value = bundle;
        status.empty();
        setEnabled(true);
      } catch {
        if (revision !== this.revision) return;
        preview.value = "";
        status.setText("Could not read the selected notes.");
      }
    };

    const wikilinkTargets = this.wikilinkTargets(note);
    const wikilinks = candidates.filter((file) => wikilinkTargets.has(file.path) || (
      app.metadataCache.resolvedLinks[file.path]?.[note.path] && this.wikilinkTargets(file).has(note.path)
    ));
    const renderMatches = () => {
      matches.empty();
      const value = filter.value.toLowerCase();
      const mode = method.value as RelatedBy;
      const files = mode === "wikilinks" ? wikilinks : candidates.filter((file) => mode === "tag"
        ? Boolean(value && tags.get(file)?.some((tag) => tag.toLowerCase() === value || tag.toLowerCase().startsWith(`${value}/`)))
        : filter.value === "" ? !file.path.includes("/") : file.path.startsWith(`${filter.value}/`));
      if (!files.length) matches.setText("No matching notes.");
      for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
        const row = matches.createEl("label", { cls: "obs-companion-selection-row" });
        const checkbox = row.createEl("input", { type: "checkbox" });
        checkbox.checked = chosen.has(file);
        row.createSpan({ text: file.path });
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) chosen.add(file);
          else chosen.delete(file);
          void refresh();
        });
      }
    };

    const updateFilter = () => {
      filter.empty();
      filter.hidden = method.value === "wikilinks";
      if (method.value === "tag") {
        for (const tag of allTags) filter.createEl("option", { value: tag, text: tag });
        if (noteTags[0]) filter.value = noteTags[0];
      } else if (method.value === "folder") {
        filter.createEl("option", { value: "", text: "Vault root" });
        for (const folder of noteFolders) filter.createEl("option", { value: folder, text: folder });
        if (note.parent && noteFolders.includes(note.parent.path)) filter.value = note.parent.path;
      }
      renderMatches();
    };

    primary.addEventListener("change", () => void refresh());
    method.addEventListener("change", updateFilter);
    filter.addEventListener("change", renderMatches);
    summaryButton.addEventListener("click", async () => {
      if (showingSummary) {
        preview.value = bundle;
        summaryButton.setText("Generate summary");
        showingSummary = false;
        return;
      }
      const revision = this.revision;
      summaryButton.disabled = true;
      status.setText("Generating summary with the selected agent…");
      try {
        const summary = await this.summarize(bundle);
        if (revision !== this.revision) return;
        const sources = [note, ...chosen].map((file) => `- ${file.path}`).join("\n");
        preview.value = `# ${note.basename} — Summary\n\n${summary}\n\n## Sources\n\n${sources}\n`;
        showingSummary = true;
        summaryButton.setText("Show full bundle");
        status.empty();
      } catch (err) {
        if (revision === this.revision) status.setText(err instanceof Error ? err.message : String(err));
      } finally {
        if (revision === this.revision) summaryButton.disabled = false;
      }
    });
    copyButton.addEventListener("click", async () => {
      const document = preview.ownerDocument;
      try {
        const clipboard = document.defaultView?.navigator.clipboard;
        if (!clipboard) throw new Error("Clipboard unavailable");
        await clipboard.writeText(preview.value);
        new Notice("Context copied.");
      } catch {
        preview.focus();
        preview.select();
        try {
          if (document.execCommand("copy")) {
            new Notice("Context copied.");
            return;
          }
        } catch {
          // The preview remains selected for manual copying.
        }
        status.setText("Copy the selected text from the preview.");
      }
    });
    saveButton.addEventListener("click", async () => {
      const content = preview.value;
      saveButton.disabled = true;
      try {
        const name = `${generateId(showingSummary ? "summary" : "context")}.md`;
        const file = await app.vault.create(name, content);
        new Notice(`Saved ${file.path}`);
      } catch (err) {
        status.setText(`Could not save the export. ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        saveButton.disabled = false;
      }
    });

    updateFilter();
    void refresh();
  }

  private wikilinkTargets(file: TFile): Set<string> {
    const cache = this.app.metadataCache.getFileCache(file);
    const targets = new Set<string>();
    for (const { link, original } of [...(cache?.links ?? []), ...(cache?.embeds ?? []), ...(cache?.frontmatterLinks ?? [])]) {
      if (!/^!?\[\[/.test(original)) continue;
      const target = this.app.metadataCache.getFirstLinkpathDest(parseLinktext(link).path, file.path);
      if (target instanceof TFile && target.extension === "md") targets.add(target.path);
    }
    return targets;
  }

  onClose(): void {
    this.revision++;
    this.contentEl.empty();
  }
}
