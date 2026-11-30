import { App, Notice, Platform, PluginSettingTab, Setting } from "obsidian";
import type { AgentId, GoogleDriveCredentials } from "@obs-companion/core";
import { generateId } from "@obs-companion/core";
import type ObsCompanionPlugin from "./main.ts";

export interface ObsCompanionSettings {
  deviceId: string;
  activeAgent: AgentId;
  translateToEnglish: boolean;
  deferCommentary: boolean;
  workerUrl: string;
  workerToken: string;
  syncEnabled: boolean;
  syncIntervalSeconds: number;
  syncOnStartup: boolean;
  extraIgnorePatterns: string;
  googleDrive: GoogleDriveCredentials | null;
}

export function createDefaultSettings(): ObsCompanionSettings {
  const platformTag = Platform.isAndroidApp ? "android" : Platform.isDesktopApp ? "linux" : "device";
  return {
    deviceId: generateId(platformTag),
    activeAgent: "antigravity",
    translateToEnglish: false,
    deferCommentary: true,
    workerUrl: "http://127.0.0.1:27182",
    workerToken: "",
    syncEnabled: false,
    syncIntervalSeconds: 120,
    syncOnStartup: true,
    extraIgnorePatterns: "",
    googleDrive: null,
  };
}

export class ObsCompanionSettingTab extends PluginSettingTab {
  private readonly plugin: ObsCompanionPlugin;

  constructor(app: App, plugin: ObsCompanionPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "ObsCompanion — AI Secretary & Sync" });

    new Setting(containerEl)
      .setName("Setup & Update GUI")
      .setDesc(
        "Open the ObsCompanion web GUI hosted by your local worker to configure vault, Google Drive, autostart, or update ObsCompanion in one click.",
      )
      .addButton((btn) =>
        btn
          .setButtonText("Open Setup GUI")
          .setCta()
          .onClick(async () => {
            await this.plugin.openSetupGui();
          }),
      );

    // ── Agent & Local Worker ──────────────────────────────────────────────────
    containerEl.createEl("h3", { text: "AI Agent & Local Worker" });

    new Setting(containerEl)
      .setName("Active AI Agent")
      .setDesc(
        "The microphone button is shown only when the selected agent natively supports headless audio input (Antigravity: yes; Claude/Codex: hidden).",
      )
      .addDropdown((dd) =>
        dd
          .addOption("antigravity", "Google Antigravity (agy) — text, audio, images, video")
          .addOption("claude", "Claude Code — text")
          .addOption("codex", "OpenAI Codex CLI — text + images")
          .setValue(this.plugin.settings.activeAgent)
          .onChange(async (val) => {
            this.plugin.settings.activeAgent = val as AgentId;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Translate all text to English")
      .setDesc(
        "Instructs the AI agent to write all structured notes, titles, and tags in English while keeping the collapsed Raw input block verbatim in its original language. Turn off to keep the original language everywhere.",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.translateToEnglish).onChange(async (val) => {
          this.plugin.settings.translateToEnglish = val;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Review captured notes after the queue drains")
      .setDesc("One agent pass adds useful commentary and organizes links across the completed batch.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.deferCommentary).onChange(async (val) => {
          this.plugin.settings.deferCommentary = val;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Local Worker URL")
      .setDesc(
        "Usually http://127.0.0.1:27182 (works on Linux PC and Omalauncher Arch proot on Android). When unreachable, captures queue into Google Drive automatically.",
      )
      .addText((text) =>
        text
          .setPlaceholder("http://127.0.0.1:27182")
          .setValue(this.plugin.settings.workerUrl)
          .onChange(async (val) => {
            this.plugin.settings.workerUrl = val.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Worker Bearer Token")
      .setDesc("Token from ~/.config/obs-companion/worker.json (auto-filled by setup.sh).")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("Paste authToken")
          .setValue(this.plugin.settings.workerToken)
          .onChange(async (val) => {
            this.plugin.settings.workerToken = val.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Test Worker Connection")
      .setDesc("Checks /health and lists available agents.")
      .addButton((btn) =>
        btn.setButtonText("Test").onClick(async () => {
          btn.setDisabled(true);
          const health = await this.plugin.bridge.checkHealth(2500);
          btn.setDisabled(false);
          if (!health) {
            new Notice("Worker unreachable — plugin will use the offline Google Drive queue.");
            return;
          }
          const summary = health.agents
            .map((a) => `${a.id}: ${a.available ? "OK" : "missing"} (audio=${a.capabilities.audio})`)
            .join(" | ");
          new Notice(`Worker online (${health.activeAgent}) — ${summary}`, 7000);
        }),
      );

    new Setting(containerEl)
      .setName("Secretary Rules (SECRETARY.md)")
      .setDesc("Describe your folder layout, tag rules, and note style in SECRETARY.md at the vault root.")
      .addButton((btn) =>
        btn.setButtonText("Open / Create").onClick(async () => {
          await this.plugin.openOrCreateSecretaryRules();
        }),
      );

    // ── Google Drive Sync ─────────────────────────────────────────────────────
    containerEl.createEl("h3", { text: "Direct Plugin Google Drive Sync (Optional)" });

    new Setting(containerEl)
      .setName("Enable Direct Plugin Sync")
      .setDesc(
        "Optional direct Google Drive 3-way sync inside Obsidian (not needed when syncing via the rclone worker).",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncEnabled).onChange(async (val) => {
          this.plugin.settings.syncEnabled = val;
          await this.plugin.saveSettings();
          this.plugin.restartSyncScheduler();
        }),
      );

    new Setting(containerEl)
      .setName("Sync on Obsidian Startup")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncOnStartup).onChange(async (val) => {
          this.plugin.settings.syncOnStartup = val;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Auto-Sync Interval (seconds)")
      .setDesc("Minimum 30 seconds. Set to 0 for manual and post-capture sync only.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.syncIntervalSeconds))
          .onChange(async (val) => {
            const parsed = Number(val);
            if (!Number.isNaN(parsed) && parsed >= 0) {
              this.plugin.settings.syncIntervalSeconds = parsed === 0 ? 0 : Math.max(30, parsed);
              await this.plugin.saveSettings();
              this.plugin.restartSyncScheduler();
            }
          }),
      );

    const gdriveStatus = this.plugin.settings.googleDrive?.refreshToken
      ? `Connected (${this.plugin.settings.googleDrive.rootFolderName}/${this.plugin.settings.googleDrive.vaultFolderName})`
      : "Not connected";

    new Setting(containerEl)
      .setName("Google Drive Status")
      .setDesc(gdriveStatus)
      .addButton((btn) =>
        btn.setButtonText("Sync Now").onClick(async () => {
          await this.plugin.runSyncNow(true);
        }),
      );

    // Fast import of credentials JSON produced by `obs-companion-worker oauth-gdrive`
    const importSetting = new Setting(containerEl)
      .setName("Quick Import Google Drive JSON")
      .setDesc("Paste the JSON snippet from `obs-companion-worker oauth-gdrive` to connect without browser OAuth.");
    let importValue = "";
    importSetting.addTextArea((ta) => {
      ta.inputEl.addClass("obs-companion-import-area");
      ta.setPlaceholder('{"clientId":"...","refreshToken":"...","rootFolderName":"ObsCompanion","vaultFolderName":"Vault"}');
      ta.onChange((v) => {
        importValue = v;
      });
    });
    importSetting.addButton((btn) =>
      btn.setButtonText("Import").setCta().onClick(async () => {
        try {
          const parsed = JSON.parse(importValue) as Partial<GoogleDriveCredentials>;
          if (!parsed.clientId || !parsed.refreshToken) {
            new Notice("JSON must include clientId and refreshToken.");
            return;
          }
          this.plugin.settings.googleDrive = {
            clientId: parsed.clientId,
            clientSecret: parsed.clientSecret,
            refreshToken: parsed.refreshToken,
            accessToken: parsed.accessToken,
            accessTokenExpiresAt: parsed.accessTokenExpiresAt,
            rootFolderName: parsed.rootFolderName || "ObsCompanion",
            vaultFolderName: parsed.vaultFolderName || this.app.vault.getName(),
            vaultFolderId: parsed.vaultFolderId,
          };
          this.plugin.settings.syncEnabled = true;
          await this.plugin.saveSettings();
          this.plugin.restartSyncScheduler();
          new Notice("Google Drive connected!");
          this.display();
        } catch (err) {
          new Notice(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );

    // Optional direct PKCE OAuth via obsidian://obs-companion-oauth
    let pkceClientId = this.plugin.settings.googleDrive?.clientId ?? "";
    let pkceClientSecret = this.plugin.settings.googleDrive?.clientSecret ?? "";
    new Setting(containerEl)
      .setName("Or Sign In via Browser (OAuth PKCE)")
      .setDesc("Requires an OAuth Client ID with redirect URI `obsidian://obs-companion-oauth`.")
      .addText((t) =>
        t
          .setPlaceholder("Google OAuth Client ID")
          .setValue(pkceClientId)
          .onChange((v) => {
            pkceClientId = v.trim();
          }),
      )
      .addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder("Client Secret (optional)")
          .setValue(pkceClientSecret)
          .onChange((v) => {
            pkceClientSecret = v.trim();
          });
      })
      .addButton((btn) =>
        btn.setButtonText("Authorize").onClick(() => {
          if (!pkceClientId) {
            new Notice("Enter a Google OAuth Client ID.");
            return;
          }
          this.plugin.startBrowserPkceOAuth(pkceClientId, pkceClientSecret || undefined);
        }),
      );

    new Setting(containerEl)
      .setName("Extra Sync Ignore Patterns")
      .setDesc("One path or folder per line (e.g. `Templates/Private`).")
      .addTextArea((ta) =>
        ta
          .setValue(this.plugin.settings.extraIgnorePatterns)
          .onChange(async (val) => {
            this.plugin.settings.extraIgnorePatterns = val;
            await this.plugin.saveSettings();
          }),
      );
  }
}
