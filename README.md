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

- **Raw + Structured, Always Together**: Preserves your exact original input (or verbatim voice transcript) in a collapsed Obsidian callout (`> [!raw]- Исходная запись`) while writing a clean, structured note above it.
- **Vault-Aware Organization**: Because it delegates to real filesystem-capable agents (`agy`, `claude`, `codex`) instead of stateless LLM API calls, the agent inspects your folders, reuses existing tags, links related notes via `[[wikilinks]]`, and appends to existing notes when appropriate.
- **Autopilot First**: Runs unattended by default and only prompts for clarification (`needs_clarification`) in extreme edge cases where intent or a merge conflict is genuinely ambiguous.
- **Native Voice Without Separate STT**: Voice recording appears automatically when the selected agent natively supports audio input (currently **Google Antigravity**) and hides automatically for text-only headless agents (**Claude Code**, **Codex**).
- **Google Drive 3-Way Sync + AI Conflict Merge**: Syncs your vault directly with Google Drive (no external backend required). When two devices diverge on a Markdown note, both versions are backed up first and the AI agent performs a lossless 3-way merge (`Base` + `Local` + `Remote`).
- **Zero-Network Hassle on Linux & Android**:
  - Runs the local worker on `localhost` both on **Linux PC** and on **Android tablets** via [Omalauncher](https://github.com/SimonSchubert/omalauncher) (rootless Arch Linux proot).
  - Whenever a local worker isn't reachable (e.g., on a phone on the go), raw captures and conflict packages automatically queue into Google Drive (`.obs-companion/inbox/` and `.obs-companion/conflicts/`) for your PC worker to process automatically.

---

## Architecture

```mermaid
flowchart LR
    subgraph Device["Obsidian Plugin (Linux / Android)"]
        UI["Capture Modal\n(Text + Mic*)"]
        SYNC["3-Way SyncEngine\n(Google Drive)"]
        BRIDGE["Local Bridge Client\n(127.0.0.1:27182)"]
    end

    subgraph Worker["ObsCompanion Worker (Linux PC / Omalauncher Arch proot)"]
        HTTP["Local HTTP API\n(Bearer Auth)"]
        POLL["Drive Inbox &\nConflict Poller"]
        AGENTS["Agent Adapters\n(Antigravity · Claude · Codex)"]
    end

    GD[("Google Drive\nVault + .obs-companion/inbox\n+ .obs-companion/conflicts")]

    UI -->|"1. Worker online"| BRIDGE --> HTTP --> AGENTS
    UI -->|"2. Worker offline"| SYNC
    SYNC <-->|"3-way sync"| GD
    POLL <-->|"Sync + drain queues"| GD
    POLL --> AGENTS
    AGENTS -->|"Read / Edit Vault"| GD
```

### Supported Agents

| Agent | CLI | Vault Tools | Native Headless Audio | Notes |
|---|---|:---:|:---:|---|
| **Google Antigravity** | `agy` | Yes | Yes | Multimodal audio + text directly in headless mode |
| **Claude Code** | `claude` | Yes | No | Text capture & 3-way AI merge (mic hidden in UI) |
| **OpenAI Codex** | `codex` | Yes | No | Text capture & 3-way AI merge (mic hidden in UI) |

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

### Prerequisites
- **Node.js 22+** (tested on Node 26)
- At least one supported agent CLI installed and signed in: `agy`, `claude`, or `codex`
- (Optional, for sync) A Google Cloud project with **Google Drive API** enabled and a **Desktop OAuth 2.0 Client ID**

### 1. Clone, Install, Build & Test

```bash
git clone https://github.com/Lminta/ObsCompanion.git
cd ObsCompanion
npm install
npm run build
npm test
```

### 2. Initialize & Start the Worker (Linux PC or Omalauncher Arch proot)

```bash
# Create ~/.config/obs-companion/worker.json with a generated Bearer token
node packages/worker/dist/cli.js init \
  --vault /path/to/your/ObsidianVault \
  --agent antigravity
# Tip for Omalauncher proot: pass --host 0.0.0.0 if Android WebView cannot reach 127.0.0.1

# Connect Google Drive via local OAuth2 loopback (also prints a JSON snippet for Android!)
node packages/worker/dist/cli.js oauth-gdrive \
  --client-id "YOUR_CLIENT_ID.apps.googleusercontent.com" \
  --client-secret "YOUR_CLIENT_SECRET"

# Start the local bridge + Google Drive background poller
node packages/worker/dist/cli.js start
```

#### Optional: Run as a Linux `systemd --user` Service

```bash
mkdir -p ~/.config/systemd/user
cp deploy/obs-companion-worker.service ~/.config/systemd/user/
# Edit ExecStart path in ~/.config/systemd/user/obs-companion-worker.service to match your clone path
systemctl --user daemon-reload
systemctl --user enable --now obs-companion-worker.service
```

### 3. Install the Obsidian Plugin (Linux & Android)

**Linux:**
```bash
./scripts/install-plugin.sh /path/to/your/ObsidianVault
```

**Android:**
Copy these three files into `<YourVault>/.obsidian/plugins/obs-companion/`:
- `packages/plugin/manifest.json`
- `packages/plugin/main.js`
- `packages/plugin/styles.css`

Then restart Obsidian, enable **ObsCompanion** under *Settings → Community Plugins*, and configure:
1. **Worker URL & Bearer Token** (from `~/.config/obs-companion/worker.json`) if running a local worker on that device.
2. **Google Drive Config**: paste the JSON output from `obs-companion-worker oauth-gdrive` into **Quick Import Google Drive JSON** (no mobile OAuth browser friction required — though direct `obsidian://obs-companion-oauth` PKCE login is also supported).

---

## Customizing Your Secretary (`SECRETARY.md`)

Run the command **ObsCompanion: Open / Create SECRETARY.md Rules** inside Obsidian to define your own folder taxonomy, tag conventions, and note templates. The agent automatically loads `SECRETARY.md` from your vault root on every run.

### Fast Capture Shortcuts
- **Obsidian URI**: trigger `obsidian://obs-companion-capture` from a Linux desktop hotkey or an Android home-screen shortcut to jump straight into the capture modal.

---

## Safety & Conflict Handling

- **Backups First**: Before any AI merge overwrites a conflicted note, both `local` and `remote` versions are saved locally under `.obs-companion/backups/`.
- **Soft Deletes**: Deletions propagated to Google Drive move files to Drive Trash rather than permanently purging them.
- **Tool Scoping**: Claude and Codex adapters are restricted to vault file tools (no arbitrary shell execution during secretary runs).
- **Local Auth**: All mutating local bridge endpoints (`/capture`, `/merge`, `/sync`) require a randomly generated `Bearer` token.
