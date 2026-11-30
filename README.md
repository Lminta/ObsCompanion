# ObsCompanion

**An AI-powered Obsidian secretary and 3-way Google Drive sync engine powered by full coding agents (`Antigravity`, `Claude Code`, `Codex`) — built for Linux and Android.**

![Platform: Linux & Android](https://img.shields.io/badge/platform-Linux%20%7C%20Android-blue)
![Obsidian: Desktop & Mobile](https://img.shields.io/badge/Obsidian-Desktop%20%26%20Mobile-7c3aed)
![Agents: Antigravity · Claude · Codex](https://img.shields.io/badge/agents-Antigravity%20%C2%B7%20Claude%20%C2%B7%20Codex-10b981)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178c6)

> [!WARNING]
> **AI-Generated Project Disclaimer**
> This repository was designed and written collaboratively with AI coding agents. It is an experimental personal productivity system — **always keep independent backups of your Obsidian vault** (e.g., Git or periodic archive copies) before enabling unattended AI editing or cloud sync, and review changes as you adopt it into your workflow.

---

## What It Does

Dump raw ideas, plans, tasks, or voice memos — and let a real AI agent organize your Obsidian vault on **autopilot**:

- **Raw + Structured, Always Together**: Preserves your exact original input (or verbatim voice transcript) in a collapsed Obsidian callout (`> [!raw]- Raw input`) while writing a clean, structured note above it.
- **Vault-aware filing**. The worker shares matching Markdown paths and excerpts with the selected agent. The agent drafts notes and links and the worker saves the validated result.
- **Autopilot First**: Runs unattended by default and only prompts for clarification (`needs_clarification`) in extreme edge cases where intent or a merge conflict is genuinely ambiguous.
- **Capture and queue**. Use one window to submit text, record a voice memo, or attach a file and follow it through processing. The queue shows upload, wait, and agent times when available.
- **Original sources**. Generated notes can share a link to one original recording or upload. **Manage source attachments** shows storage use and previews which links a cleanup would affect before moving files to vault trash.
- **Context export**. Use **Export context for an agent** from an open note. Include the full note or selected excerpt, pick related notes by wikilink, tag, or folder, and preview, copy, or save the Markdown bundle. A local worker can also generate a summary.
- **Google Drive 3-Way Sync + AI Conflict Merge**: Syncs your vault directly with Google Drive (no external backend required). When two devices diverge on a Markdown note, both versions are backed up first and the AI agent performs a lossless 3-way merge (`Base` + `Local` + `Remote`).
- **Zero-Network Hassle on Linux & Android**:
  - Runs the local worker on `localhost` both on **Linux PC** and on **Android tablets** via [Omalauncher](https://github.com/SimonSchubert/omalauncher) (rootless Arch Linux proot).
  - Whenever a local worker isn't reachable (e.g., on a phone on the go), raw captures and conflict packages automatically queue into Google Drive (`.obs-companion/inbox/` and `.obs-companion/conflicts/`) for your PC worker to process automatically.

---

## Architecture

```mermaid
flowchart LR
    subgraph Device["Obsidian Plugin (Linux / Android)"]
        UI["Capture and Queue\n(Text, Voice, Files)"]
        SYNC["3-Way SyncEngine\n(Google Drive)"]
        BRIDGE["Local Bridge Client\n(127.0.0.1:27182)"]
    end

    subgraph Worker["ObsCompanion Worker (Linux PC / Omalauncher Arch proot)"]
        HTTP["Local HTTP API\n(Bearer Auth)"]
        POLL["Drive Inbox &\nConflict Poller"]
        AGENTS["Agent Adapters\n(Antigravity · Claude · Codex)"]
        VAULT[("Local Vault")]
    end

    GD[("Google Drive\nVault + .obs-companion/inbox\n+ .obs-companion/conflicts")]

    UI -->|"1. Worker online"| BRIDGE --> HTTP --> AGENTS
    UI -->|"2. Worker offline"| SYNC
    SYNC <-->|"3-way sync"| GD
    POLL <-->|"Sync + drain queues"| GD
    POLL --> AGENTS
    AGENTS -->|"Markdown drafts"| POLL
    POLL -->|"Save validated notes"| VAULT
```

### Supported Agents

| Agent | CLI | Capture input |
|---|---|---|
| **Google Antigravity** | `agy` | Text, voice recordings, audio, images, MP4 video |
| **Claude Code** | `claude` | Text |
| **OpenAI Codex** | `codex` | Text, images |

All backends accept plain-text uploads such as Markdown and TXT (up to 64 KB). The media limit is 30 MB. Captured originals are stored under `ObsCompanion Sources/` and sync alongside other vault files.

In the plugin settings, **Review captured notes after the queue drains** enables one follow-up for the entire completed batch. The review can add collapsed commentary and organize links between the batch notes. Failed background captures and merges stay in the vault for an explicit **Retry paused worker jobs** command.

For Codex, set `"codexCaptureFastMode": true` in the worker configuration and restart it to opt into the fast service tier for capture runs.

---

## Monorepo Layout

```text
ObsCompanion/
├── packages/
│   ├── core/      # Zero-Node-dep TypeScript core (SyncEngine, GoogleDriveProvider, InboxQueue, prompts)
│   ├── worker/    # Zero-external-runtime-dep Node daemon (HTTP bridge, agent adapters, Drive poller)
│   └── plugin/    # Cross-platform Obsidian plugin (isDesktopOnly: false, bundled to main.js)
├── deploy/
│   └── obs-companion-worker.service   # systemd --user unit template for Linux
└── scripts/
    └── install-plugin.sh              # One-command plugin installer for a local Obsidian vault
```

---

## Quick Start

### One-Click Setup on Linux (Recommended)

Run a single command — it downloads, builds, adds **ObsCompanion** to your app launcher, and opens a sleek setup window:

```bash
curl -fsSL https://raw.githubusercontent.com/Lminta/ObsCompanion/main/install.sh | bash
```

Or if you already cloned the repo:

```bash
./setup.sh
```

The setup window asks only for:
1. **Obsidian vault path** (auto-detected from Obsidian's config, or pick via folder dialog)
2. **Active agent** (auto-detected `agy` / `claude` / `codex`), **Translate all text to English** toggle, and **Autostart at login** toggle (`systemd --user` vs manual)
3. **Google Drive login (via `rclone`)** — click **Sign in to Google Drive** to sign in with your regular Google account in the browser (no Google Cloud Console, no Client ID / Client Secret!)

Clicking **Install & Configure Everything** automatically writes `worker.json`, installs and enables the plugin in Obsidian with all settings pre-filled, starts the worker service, and adds an **ObsCompanion** desktop launcher entry.

### Android Setup (Omalauncher)

On Android, ObsCompanion targets **[Omalauncher](https://github.com/SimonSchubert/omalauncher)** (rootless Arch Linux ARM with `omalauncher` CLI):

1. Grant Omalauncher access to your Android Obsidian Vault folder once in **Omalauncher → Settings → Permissions → Folders**.
2. Open the Omalauncher terminal and run the **exact same 1-line installer**:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/Lminta/ObsCompanion/main/install.sh | bash
   ```
3. In the setup window, ObsCompanion automatically detects Omalauncher and lists your permitted Android folders (`omalauncher folders`), auto-installs `rclone` via `pacman`, lets you sign in to Google Drive in 1 click, and pushes the pre-configured Obsidian plugin straight to your Android vault via `omalauncher put`.
4. **Two-way sync + Android Share Sheet**:
   - The worker bridges your Android Obsidian folder (`omalauncher get/put`) ↔ Omalauncher Linux vault ↔ Google Drive (`rclone`) with full 3-way AI conflict merging.
   - Share any link or text from any Android app to **Omalauncher** (`~/Downloads/shared-*.txt`) and ObsCompanion automatically files it into Obsidian!

### Manual CLI Setup (Advanced)

```bash
git clone https://github.com/Lminta/ObsCompanion.git
cd ObsCompanion
npm install
npm run build
npm test

# Manual worker init + Google Drive OAuth + start
node packages/worker/dist/cli.js init --vault /path/to/ObsidianVault --agent antigravity
node packages/worker/dist/cli.js oauth-gdrive --client-id "YOUR_CLIENT_ID" --client-secret "YOUR_CLIENT_SECRET"
node packages/worker/dist/cli.js start
```

---

## Customizing Your Secretary (`SECRETARY.md`)

Run the command **ObsCompanion: Open / Create SECRETARY.md Rules** inside Obsidian to define your own folder taxonomy, tag conventions, and note templates. The agent automatically loads `SECRETARY.md` from your vault root on every run.

### Fast Capture Shortcuts
- **Obsidian URI**: trigger `obsidian://obs-companion-capture` from a Linux desktop hotkey or an Android home-screen shortcut to jump straight into the capture modal.

---

## Safety & Conflict Handling

- **Backups First**: Before any AI merge overwrites a conflicted note, both `local` and `remote` versions are saved locally under `.obs-companion/backups/`.
- **Soft Deletes**: Deletions propagated to Google Drive move files to Drive Trash rather than permanently purging them.
- **Secretary scope**. Captures record ideas and tasks. A short requested example can appear in a note. The worker gives the agent relevant note excerpts and runs it in a separate directory with restricted tools. The worker validates and saves Markdown drafts and preserves raw input as literal text.
- **Local Auth**: All mutating local bridge endpoints (`/capture`, `/merge`, `/sync`) require a randomly generated `Bearer` token.
