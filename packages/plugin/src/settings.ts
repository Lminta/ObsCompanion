import { App, Notice, Platform, PluginSettingTab, Setting } from "obsidian";
import type { AgentId, GoogleDriveCredentials } from "@obs-companion/core";
import { generateId } from "@obs-companion/core";
import type ObsCompanionPlugin from "./main.ts";

export interface ObsCompanionSettings {
  deviceId: string;
  activeAgent: AgentId;
  translateToEnglish: boolean;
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

    containerEl.createEl("h2", { text: "ObsCompanion — ИИ-секретарь и Sync" });

    // ── Agent & Local Worker ──────────────────────────────────────────────────
    containerEl.createEl("h3", { text: "Агент и локальный воркер" });

    new Setting(containerEl)
      .setName("Активный ИИ-агент")
      .setDesc(
        "Кнопка микрофона показывается только если агент поддерживает прямой ввод аудиофайлов (Antigravity: да; Claude/Codex: скрыта).",
      )
      .addDropdown((dd) =>
        dd
          .addOption("antigravity", "Google Antigravity (agy) — текст + голос")
          .addOption("claude", "Claude Code — текст")
          .addOption("codex", "OpenAI Codex CLI — текст")
          .setValue(this.plugin.settings.activeAgent)
          .onChange(async (val) => {
            this.plugin.settings.activeAgent = val as AgentId;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Translate all text to English")
      .setDesc(
        "Instructs the AI agent that all notes in this vault are kept in English and translates all input text (including voice transcripts and raw blocks) to English. Turn off to keep the original language.",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.translateToEnglish).onChange(async (val) => {
          this.plugin.settings.translateToEnglish = val;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("URL локального воркера")
      .setDesc(
        "Обычно http://127.0.0.1:27182 (работает и на Linux ПК, и в Omalauncher Arch proot на Android). Если воркер недоступен, заметки автоматически уходят в очередь Google Drive.",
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
      .setName("Bearer-токен воркера")
      .setDesc("Токен из `~/.config/obs-companion/worker.json` (создаётся командой `init`).")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("Вставь authToken")
          .setValue(this.plugin.settings.workerToken)
          .onChange(async (val) => {
            this.plugin.settings.workerToken = val.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Проверить связь с воркером")
      .setDesc("Проверяет /health и список доступных агентов.")
      .addButton((btn) =>
        btn.setButtonText("Проверить").onClick(async () => {
          btn.setDisabled(true);
          const health = await this.plugin.bridge.checkHealth(2500);
          btn.setDisabled(false);
          if (!health) {
            new Notice("Воркер недоступен — плагин будет использовать оффлайн-очередь Google Drive.");
            return;
          }
          const summary = health.agents
            .map((a) => `${a.id}: ${a.available ? "OK" : "нет"} (audio=${a.capabilities.audio})`)
            .join(" | ");
          new Notice(`Воркер онлайн (${health.activeAgent}) — ${summary}`, 7000);
        }),
      );

    new Setting(containerEl)
      .setName("Правила секретаря (SECRETARY.md)")
      .setDesc("Опиши свои папки, теги и стиль заметок в файле SECRETARY.md в корне vault.")
      .addButton((btn) =>
        btn.setButtonText("Открыть / создать").onClick(async () => {
          await this.plugin.openOrCreateSecretaryRules();
        }),
      );

    // ── Google Drive Sync ─────────────────────────────────────────────────────
    containerEl.createEl("h3", { text: "Синхронизация с Google Drive + AI-мерж" });

    new Setting(containerEl)
      .setName("Включить синхронизацию с Google Drive")
      .setDesc("Автоматическая 3-way синхронизация vault с ИИ-мержем конфликтов.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncEnabled).onChange(async (val) => {
          this.plugin.settings.syncEnabled = val;
          await this.plugin.saveSettings();
          this.plugin.restartSyncScheduler();
        }),
      );

    new Setting(containerEl)
      .setName("Синхронизировать при запуске Obsidian")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncOnStartup).onChange(async (val) => {
          this.plugin.settings.syncOnStartup = val;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Интервал автосинка (секунды)")
      .setDesc("Минимум 30 секунд. 0 — только ручной и по отправке заметки.")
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
      ? `Подключено (${this.plugin.settings.googleDrive.rootFolderName}/${this.plugin.settings.googleDrive.vaultFolderName})`
      : "Не подключено";

    new Setting(containerEl)
      .setName("Статус Google Drive")
      .setDesc(gdriveStatus)
      .addButton((btn) =>
        btn.setButtonText("Синхронизировать сейчас").onClick(async () => {
          await this.plugin.runSyncNow(true);
        }),
      );

    // Fast import of credentials JSON produced by `obs-companion-worker oauth-gdrive`
    const importSetting = new Setting(containerEl)
      .setName("Быстрый импорт Google Drive JSON (удобно для Android)")
      .setDesc(
        "Выполни `obs-companion-worker oauth-gdrive` на ПК и вставь полученный JSON сюда — не нужно отдельно проходить OAuth на телефоне.",
      );
    let importValue = "";
    importSetting.addTextArea((ta) => {
      ta.inputEl.addClass("obs-companion-import-area");
      ta.setPlaceholder('{"clientId":"...","refreshToken":"...","rootFolderName":"ObsCompanion","vaultFolderName":"Vault"}');
      ta.onChange((v) => {
        importValue = v;
      });
    });
    importSetting.addButton((btn) =>
      btn.setButtonText("Импортировать").setCta().onClick(async () => {
        try {
          const parsed = JSON.parse(importValue) as Partial<GoogleDriveCredentials>;
          if (!parsed.clientId || !parsed.refreshToken) {
            new Notice("JSON должен содержать clientId и refreshToken.");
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
          new Notice("Google Drive успешно подключён!");
          this.display();
        } catch (err) {
          new Notice(`Ошибка JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );

    // Optional direct PKCE OAuth via obsidian://obs-companion-oauth
    let pkceClientId = this.plugin.settings.googleDrive?.clientId ?? "";
    let pkceClientSecret = this.plugin.settings.googleDrive?.clientSecret ?? "";
    new Setting(containerEl)
      .setName("Или вход через браузер (OAuth PKCE)")
      .setDesc("Требует OAuth Client ID с redirect URI `obsidian://obs-companion-oauth`.")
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
        t.setPlaceholder("Client Secret (опц.)")
          .setValue(pkceClientSecret)
          .onChange((v) => {
            pkceClientSecret = v.trim();
          });
      })
      .addButton((btn) =>
        btn.setButtonText("Авторизоваться").onClick(() => {
          if (!pkceClientId) {
            new Notice("Укажи Google OAuth Client ID.");
            return;
          }
          this.plugin.startBrowserPkceOAuth(pkceClientId, pkceClientSecret || undefined);
        }),
      );

    new Setting(containerEl)
      .setName("Дополнительные исключения синка")
      .setDesc("По одному пути/папке на строку (например, `Templates/Private`).")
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
