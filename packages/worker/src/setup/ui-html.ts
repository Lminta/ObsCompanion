export function renderSetupHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ObsCompanion — Setup</title>
  <style>
    :root {
      --bg: #11111b;
      --surface: #181825;
      --surface-2: #1e1e2e;
      --border: #313244;
      --text: #cdd6f4;
      --muted: #9399b2;
      --accent: #8b5cf6;
      --accent-hover: #7c3aed;
      --ok: #22c55e;
      --warn: #f59e0b;
      --err: #ef4444;
      --radius: 12px;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      padding: 24px 16px 40px;
    }
    .container {
      max-width: 640px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .logo {
      width: 40px;
      height: 40px;
      border-radius: 10px;
      background: linear-gradient(135deg, #7c3aed, #4f46e5);
      display: grid;
      place-items: center;
      font-size: 20px;
    }
    h1 {
      margin: 0;
      font-size: 20px;
      font-weight: 650;
    }
    .subtitle {
      margin: 2px 0 0;
      font-size: 13px;
      color: var(--muted);
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .card-title {
      font-size: 14px;
      font-weight: 600;
      margin: 0;
    }
    .badge {
      font-size: 12px;
      padding: 3px 9px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--muted);
      white-space: nowrap;
    }
    .badge.ok { color: var(--ok); border-color: rgba(34,197,94,.4); }
    .badge.warn { color: var(--warn); border-color: rgba(245,158,11,.4); }
    .badge.err { color: var(--err); border-color: rgba(239,68,68,.5); }
    .row {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    input[type="text"], input[type="password"] {
      width: 100%;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 14px;
      outline: none;
    }
    input:focus { border-color: var(--accent); }
    button {
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 8px;
      padding: 9px 14px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: background .15s, border-color .15s;
      white-space: nowrap;
    }
    button:hover:not(:disabled) {
      border-color: var(--accent);
      background: #242438;
    }
    button:disabled { opacity: .55; cursor: not-allowed; }
    button.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
      font-size: 15px;
      font-weight: 600;
      padding: 13px 18px;
      width: 100%;
    }
    button.primary:hover:not(:disabled) {
      background: var(--accent-hover);
      border-color: var(--accent-hover);
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .chip {
      font-size: 12px;
      padding: 5px 10px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      cursor: pointer;
    }
    .chip.selected {
      border-color: var(--accent);
      background: rgba(139,92,246,.16);
      color: #fff;
    }
    .agents-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 8px;
    }
    .agent-card {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 4px;
      text-align: left;
    }
    .agent-card.selected {
      border-color: var(--accent);
      background: rgba(139,92,246,.15);
    }
    .agent-name { font-size: 13px; font-weight: 600; }
    .agent-meta { font-size: 11px; color: var(--muted); }
    .toggle-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .toggle-label {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .hint { font-size: 12px; color: var(--muted); }
    .switch {
      position: relative;
      display: inline-block;
      width: 44px;
      height: 24px;
      flex-shrink: 0;
    }
    .switch input { opacity: 0; width: 0; height: 0; }
    .slider {
      position: absolute;
      inset: 0;
      background: var(--border);
      border-radius: 999px;
      cursor: pointer;
      transition: .2s;
    }
    .slider:before {
      content: "";
      position: absolute;
      width: 18px;
      height: 18px;
      left: 3px;
      bottom: 3px;
      background: #fff;
      border-radius: 50%;
      transition: .2s;
    }
    .switch input:checked + .slider { background: var(--accent); }
    .switch input:checked + .slider:before { transform: translateX(20px); }
    .steps {
      list-style: none;
      padding: 0;
      margin: 0;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .steps li {
      font-size: 13px;
      display: flex;
      gap: 8px;
      align-items: flex-start;
    }
    .step-ok { color: var(--ok); }
    .step-err { color: var(--err); }
    .hidden { display: none !important; }
    .error-banner {
      background: rgba(239,68,68,.12);
      border: 1px solid rgba(239,68,68,.4);
      color: #fca5a5;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 13px;
    }
    details summary {
      cursor: pointer;
      font-size: 12px;
      color: var(--muted);
      user-select: none;
    }
    @media (max-width: 520px) {
      .agents-grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div class="brand">
        <div class="logo">✦</div>
        <div>
          <h1>ObsCompanion</h1>
          <p class="subtitle">One-click AI Secretary &amp; Google Drive Sync setup</p>
        </div>
      </div>
      <div class="row">
        <button id="updateBtn" type="button">Update</button>
        <span id="workerBadge" class="badge">Checking...</span>
      </div>
    </header>

    <div id="infoBox" class="card hidden" style="border-color:rgba(34,197,94,.4);padding:12px 14px;font-size:13px;"></div>

    <!-- 1. Vault -->
    <section class="card">
      <div class="card-header">
        <h2 class="card-title">1. Obsidian Vault</h2>
        <span class="hint">Plugin is installed and enabled automatically</span>
      </div>
      <div id="vaultChips" class="chips hidden"></div>
      <div class="row">
        <input id="vaultPath" type="text" placeholder="/home/user/Documents/ObsidianVault" />
        <button id="browseBtn" type="button">Browse...</button>
      </div>
    </section>

    <!-- 1b. Omalauncher Android Bridge (shown automatically inside Omalauncher) -->
    <section id="omalauncherCard" class="card hidden">
      <div class="card-header">
        <h2 class="card-title">Omalauncher (Android) — Obsidian Folder Bridge</h2>
        <span class="badge ok">Omalauncher detected ✓</span>
      </div>
      <span class="hint">
        Select a permitted Android folder (configured in <b>Omalauncher → Permissions → Folders</b>). The plugin is installed and synced via <code>omalauncher get/put</code>.
      </span>
      <div id="omalauncherChips" class="chips hidden"></div>
      <div class="row">
        <input id="androidVaultFolder" type="text" placeholder="Permitted folder name in Omalauncher (e.g. ObsidianVault)" />
      </div>
      <div class="toggle-row">
        <div class="toggle-label">
          <span style="font-size:14px;">Watch Android Share Sheet</span>
          <span class="hint">Automatically process notes and links shared to Omalauncher (<code>~/Downloads/shared-*.txt</code>)</span>
        </div>
        <label class="switch">
          <input id="watchShareToggle" type="checkbox" checked />
          <span class="slider"></span>
        </label>
      </div>
    </section>

    <!-- 2. Agent & Startup -->
    <section class="card">
      <div class="card-header">
        <h2 class="card-title">2. AI Agent &amp; Worker Startup</h2>
        <div class="row">
          <button id="startWorkerBtn" type="button" class="hidden">Start</button>
          <button id="stopWorkerBtn" type="button" class="hidden">Stop</button>
        </div>
      </div>

      <div id="agentsGrid" class="agents-grid"></div>

      <div class="toggle-row">
        <div class="toggle-label">
          <span style="font-size:14px;">Start worker automatically on boot</span>
          <span class="hint">Turn off to start the worker manually from this window</span>
        </div>
        <label class="switch">
          <input id="autostartToggle" type="checkbox" checked />
          <span class="slider"></span>
        </label>
      </div>

      <div class="toggle-row">
        <div class="toggle-label">
          <span style="font-size:14px;">Translate all text to English</span>
          <span class="hint">Structured notes are kept in English (Raw input stays verbatim as-is); turn off to keep original language</span>
        </div>
        <label class="switch">
          <input id="translateToEnglishToggle" type="checkbox" />
          <span class="slider"></span>
        </label>
      </div>
    </section>

    <!-- 3. Google Drive (rclone — zero Cloud Console!) -->
    <section class="card">
      <div class="card-header">
        <h2 class="card-title">3. Google Drive Sync (via rclone)</h2>
        <span id="gdriveBadge" class="badge">Not connected</span>
      </div>
      <div id="rcloneMissingHint" class="error-banner hidden">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
          <span><b>rclone</b> is required to sign in to Google Drive without Google Cloud Console.</span>
          <button id="installRcloneBtn" type="button">Install rclone automatically</button>
        </div>
      </div>
      <div class="row">
        <input id="remoteFolder" type="text" placeholder="ObsCompanion/MyVault" />
        <button id="rcloneAuthBtn" type="button">Sign in to Google Drive</button>
      </div>
      <span class="hint">
        Opens regular Google sign-in in your browser via rclone — no Client ID or Cloud Console required.
      </span>
      <details>
        <summary>Advanced: custom Google Cloud OAuth Client ID (optional)</summary>
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:10px;">
          <div class="row">
            <input id="clientId" type="text" placeholder="Google OAuth Client ID" />
          </div>
          <div class="row">
            <input id="clientSecret" type="password" placeholder="Google OAuth Client Secret" />
            <button id="oauthBtn" type="button">Sign in with custom OAuth</button>
          </div>
        </div>
      </details>
    </section>

    <div id="errorBox" class="error-banner hidden"></div>

    <button id="applyBtn" class="primary" type="button">Install &amp; Configure Everything</button>

    <!-- Result -->
    <section id="resultCard" class="card hidden">
      <div class="card-header">
        <h2 id="resultTitle" class="card-title">All Set!</h2>
        <span id="resultBadge" class="badge ok">Configured ✓</span>
      </div>
      <ul id="resultSteps" class="steps"></ul>
      <p id="resultHint" class="hint" style="margin:0;">
        Restart Obsidian (if it is currently open) — the <b>ObsCompanion</b> plugin is already enabled and configured.
      </p>
      <div id="androidExportRow" class="row hidden">
        <button id="copyAndroidBtn" type="button">Copy Google Drive JSON for Android</button>
        <span id="copyStatus" class="hint"></span>
      </div>
    </section>
  </div>

  <script>
    const state = {
      activeAgent: "antigravity",
      omalauncherDetected: false,
      rclone: null,
      rcloneConfigured: false,
      googleDrive: null,
      androidExportJson: null,
      authToken: "",
    };

    // Read Bearer token from URL fragment (#token=...) when opened from Obsidian plugin
    (function initTokenFromHash() {
      const hash = window.location.hash || "";
      const match = hash.match(/token=([^&]+)/);
      if (match) {
        state.authToken = decodeURIComponent(match[1]);
        try {
          sessionStorage.setItem("obs_companion_token", state.authToken);
          history.replaceState(null, "", window.location.pathname + window.location.search);
        } catch {}
      } else {
        try {
          state.authToken = sessionStorage.getItem("obs_companion_token") || "";
        } catch {}
      }
    })();

    const $ = (id) => document.getElementById(id);

    function apiFetch(url, options) {
      const opts = Object.assign({}, options || {});
      const headers = Object.assign({}, opts.headers || {});
      if (state.authToken) {
        headers["Authorization"] = "Bearer " + state.authToken;
      }
      opts.headers = headers;
      return fetch(url, opts);
    }

    function showError(msg) {
      const box = $("errorBox");
      if (!msg) { box.classList.add("hidden"); return; }
      box.textContent = msg;
      box.classList.remove("hidden");
    }

    function showInfo(msg) {
      const box = $("infoBox");
      if (!msg) { box.classList.add("hidden"); return; }
      box.textContent = msg;
      box.classList.remove("hidden");
    }

    function renderAgents(binaries) {
      const defs = [
        { id: "antigravity", name: "Antigravity", bin: binaries.antigravity, audio: true },
        { id: "claude", name: "Claude Code", bin: binaries.claude, audio: false },
        { id: "codex", name: "OpenAI Codex", bin: binaries.codex, audio: false },
      ];
      const grid = $("agentsGrid");
      grid.innerHTML = "";
      for (const d of defs) {
        const card = document.createElement("button");
        card.type = "button";
        card.className = "agent-card" + (state.activeAgent === d.id ? " selected" : "");
        card.innerHTML =
          '<span class="agent-name">' + d.name + '</span>' +
          '<span class="agent-meta">' + (d.bin ? "✓ Found" : "Not found") + (d.audio ? " · 🎙 Voice" : " · Text") + '</span>';
        card.onclick = () => {
          state.activeAgent = d.id;
          renderAgents(binaries);
        };
        grid.appendChild(card);
      }
    }

    function renderWorkerStatus(svc) {
      const badge = $("workerBadge");
      const startBtn = $("startWorkerBtn");
      const stopBtn = $("stopWorkerBtn");
      if (svc.running) {
        badge.textContent = "Worker running";
        badge.className = "badge ok";
        startBtn.classList.add("hidden");
        stopBtn.classList.remove("hidden");
      } else {
        badge.textContent = "Worker stopped";
        badge.className = "badge warn";
        startBtn.classList.remove("hidden");
        stopBtn.classList.add("hidden");
      }
    }

    function updateGDriveBadge() {
      const badge = $("gdriveBadge");
      if (state.rclone && state.rcloneConfigured) {
        badge.textContent = "Connected (rclone) ✓";
        badge.className = "badge ok";
      } else if (state.googleDrive && state.googleDrive.refreshToken) {
        badge.textContent = "Connected (OAuth) ✓";
        badge.className = "badge ok";
      } else {
        badge.textContent = "Not connected";
        badge.className = "badge";
      }
    }

    async function loadState() {
      const res = await apiFetch("/api/state");
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to load setup state");

      if (data.vaults && data.vaults.length > 0) {
        const chips = $("vaultChips");
        chips.innerHTML = "";
        chips.classList.remove("hidden");
        for (const v of data.vaults) {
          const c = document.createElement("button");
          c.type = "button";
          c.className = "chip";
          c.textContent = "📁 " + v.name;
          c.title = v.path;
          c.onclick = () => {
            $("vaultPath").value = v.path;
            for (const el of chips.children) el.classList.remove("selected");
            c.classList.add("selected");
          };
          chips.appendChild(c);
        }
      }

      if (data.config && data.config.vaultPath) {
        $("vaultPath").value = data.config.vaultPath;
      } else if (data.vaults && data.vaults.length > 0) {
        $("vaultPath").value = data.vaults[0].path;
      }

      if (data.config && data.config.activeAgent) {
        state.activeAgent = data.config.activeAgent;
      } else if (data.binaries.antigravity) {
        state.activeAgent = "antigravity";
      } else if (data.binaries.claude) {
        state.activeAgent = "claude";
      } else if (data.binaries.codex) {
        state.activeAgent = "codex";
      }

      state.omalauncherDetected = Boolean(data.omalauncherDetected);
      if (state.omalauncherDetected) {
        $("omalauncherCard").classList.remove("hidden");
        if (!$("vaultPath").value) {
          $("vaultPath").value = "/root/ObsidianVault";
        }
        const chips = $("omalauncherChips");
        if (data.omalauncherFolders && data.omalauncherFolders.length > 0) {
          chips.innerHTML = "";
          chips.classList.remove("hidden");
          for (const folder of data.omalauncherFolders) {
            const c = document.createElement("button");
            c.type = "button";
            c.className = "chip";
            c.textContent = "📱 " + folder;
            c.onclick = () => {
              $("androidVaultFolder").value = folder;
              for (const el of chips.children) el.classList.remove("selected");
              c.classList.add("selected");
              if (!data.config || !data.config.rclone || !data.config.rclone.remoteFolder) {
                $("remoteFolder").value = "ObsCompanion/" + folder;
              }
            };
            chips.appendChild(c);
          }
          if (!$("androidVaultFolder").value && !(data.config && data.config.omalauncher)) {
            $("androidVaultFolder").value = data.omalauncherFolders[0];
          }
        }
        if (data.config && data.config.omalauncher) {
          const savedFolder = data.config.omalauncher.androidVaultFolder || "";
          const looksCorrupted = savedFolder.startsWith("[") || savedFolder.startsWith("{");
          $("androidVaultFolder").value =
            looksCorrupted && data.omalauncherFolders && data.omalauncherFolders.length > 0
              ? data.omalauncherFolders[0]
              : savedFolder;
          $("watchShareToggle").checked = data.config.omalauncher.watchShareSheet !== false;
        }
      }

      if (data.config && data.config.rclone) {
        state.rclone = data.config.rclone;
        state.rcloneConfigured = Boolean(data.rcloneConfigured);
        const savedRemote = data.config.rclone.remoteFolder || "";
        const androidName = state.omalauncherDetected ? $("androidVaultFolder").value.trim() : "";
        $("remoteFolder").value =
          androidName && savedRemote === "ObsCompanion/ObsidianVault"
            ? "ObsCompanion/" + androidName
            : savedRemote;
      } else if (!$("remoteFolder").value) {
        const preferredName =
          (state.omalauncherDetected && $("androidVaultFolder").value.trim()) ||
          ($("vaultPath").value.split("/").filter(Boolean).pop()) ||
          "Vault";
        $("remoteFolder").value = "ObsCompanion/" + preferredName;
      }

      if (!data.binaries.rclone) {
        $("rcloneMissingHint").classList.remove("hidden");
      } else {
        $("rcloneMissingHint").classList.add("hidden");
      }

      if (data.config && data.config.googleDrive) {
        state.googleDrive = data.config.googleDrive;
        $("clientId").value = data.config.googleDrive.clientId || "";
        $("clientSecret").value = data.config.googleDrive.clientSecret || "";
      }

      $("autostartToggle").checked = data.service.autostartEnabled || !data.config;
      $("translateToEnglishToggle").checked = Boolean(data.config && data.config.translateToEnglish);
      renderAgents(data.binaries);
      renderWorkerStatus(data.service);
      updateGDriveBadge();
    }

    $("updateBtn").onclick = async () => {
      showError("");
      showInfo("");
      $("updateBtn").disabled = true;
      $("updateBtn").textContent = "Updating...";
      try {
        const res = await apiFetch("/api/update", { method: "POST" });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.error || data.detail || "Update failed");
        }
        showInfo("✓ " + data.detail);
        if (data.restarting) {
          $("updateBtn").textContent = "Reloading...";
          // Wait for the newly built process to come back up, then hard-reload the page
          await new Promise((r) => setTimeout(r, 1800));
          for (let i = 0; i < 30; i++) {
            try {
              const ping = await apiFetch("/api/state");
              if (ping.ok) {
                window.location.reload();
                return;
              }
            } catch {}
            await new Promise((r) => setTimeout(r, 500));
          }
          window.location.reload();
          return;
        }
        await loadState();
      } catch (err) {
        showError(err.message);
      } finally {
        $("updateBtn").disabled = false;
        $("updateBtn").textContent = "Update";
      }
    };

    $("browseBtn").onclick = async () => {
      $("browseBtn").disabled = true;
      try {
        const res = await apiFetch("/api/pick-folder", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ startDir: $("vaultPath").value || undefined }),
        });
        const data = await res.json();
        if (data.path) $("vaultPath").value = data.path;
      } finally {
        $("browseBtn").disabled = false;
      }
    };

    $("installRcloneBtn").onclick = async () => {
      showError("");
      $("installRcloneBtn").disabled = true;
      $("installRcloneBtn").textContent = "Installing rclone...";
      try {
        const res = await apiFetch("/api/rclone/install", { method: "POST" });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.detail || data.error || "Failed to install rclone");
        }
        await loadState();
      } catch (err) {
        showError(err.message);
      } finally {
        $("installRcloneBtn").disabled = false;
        $("installRcloneBtn").textContent = "Install rclone automatically";
      }
    };

    $("rcloneAuthBtn").onclick = async () => {
      showError("");
      $("rcloneAuthBtn").disabled = true;
      $("rcloneAuthBtn").textContent = "Waiting for browser login...";
      try {
        const res = await apiFetch("/api/rclone/auth/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            remoteFolder: $("remoteFolder").value.trim() || undefined,
            vaultPath: $("vaultPath").value.trim() || undefined,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to start rclone authorize");

        for (let i = 0; i < 120; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          const stRes = await apiFetch("/api/rclone/auth/status");
          const st = await stRes.json();
          if (st.status === "done") {
            state.rclone = st.rclone;
            state.rcloneConfigured = true;
            updateGDriveBadge();
            break;
          }
          if (st.status === "error") {
            throw new Error(st.error || "rclone authorization failed");
          }
        }
      } catch (err) {
        showError(err.message);
      } finally {
        $("rcloneAuthBtn").disabled = false;
        $("rcloneAuthBtn").textContent = "Sign in to Google Drive";
      }
    };

    $("oauthBtn").onclick = async () => {
      showError("");
      const clientId = $("clientId").value.trim();
      const clientSecret = $("clientSecret").value.trim();
      if (!clientId) {
        showError("Enter Google OAuth Client ID first.");
        return;
      }
      $("oauthBtn").disabled = true;
      $("oauthBtn").textContent = "Waiting for browser login...";
      try {
        const res = await apiFetch("/api/oauth/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientSecret: clientSecret || undefined,
            vaultPath: $("vaultPath").value.trim() || undefined,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to start OAuth");
        window.open(data.authUrl, "_blank");

        for (let i = 0; i < 120; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          const stRes = await apiFetch("/api/oauth/status");
          const st = await stRes.json();
          if (st.status === "done") {
            state.googleDrive = st.googleDrive;
            updateGDriveBadge();
            break;
          }
          if (st.status === "error") {
            throw new Error(st.error || "Google authorization failed");
          }
        }
      } catch (err) {
        showError(err.message);
      } finally {
        $("oauthBtn").disabled = false;
        $("oauthBtn").textContent = "Sign in with custom OAuth";
      }
    };

    $("applyBtn").onclick = async () => {
      showError("");
      const vaultPath = $("vaultPath").value.trim();
      if (!vaultPath) {
        showError("Please enter your Obsidian vault path.");
        return;
      }
      $("applyBtn").disabled = true;
      $("applyBtn").textContent = "Configuring...";
      try {
        const res = await apiFetch("/api/apply", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            vaultPath,
            activeAgent: state.activeAgent,
            translateToEnglish: $("translateToEnglishToggle").checked,
            autostart: $("autostartToggle").checked,
            startNow: true,
            rclone: state.rclone
              ? {
                  ...state.rclone,
                  remoteFolder: $("remoteFolder").value.trim() || state.rclone.remoteFolder,
                }
              : undefined,
            omalauncher:
              state.omalauncherDetected && $("androidVaultFolder").value.trim()
                ? {
                    androidVaultFolder: $("androidVaultFolder").value.trim(),
                    watchShareSheet: $("watchShareToggle").checked,
                  }
                : undefined,
            googleDrive: state.googleDrive,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Configuration failed");

        const ul = $("resultSteps");
        ul.innerHTML = "";
        for (const step of data.steps) {
          const li = document.createElement("li");
          li.innerHTML =
            '<span class="' + (step.ok ? "step-ok" : "step-err") + '">' + (step.ok ? "✓" : "✕") + '</span>' +
            '<span><b>' + step.label + ':</b> ' + step.detail + '</span>';
          ul.appendChild(li);
        }

        const allOk = Boolean(data.ok) && data.steps.every((s) => s.ok);
        $("resultTitle").textContent = allOk ? "All Set!" : "Setup Completed with Errors";
        $("resultBadge").textContent = allOk ? "Configured ✓" : "Failed ✕";
        $("resultBadge").className = "badge " + (allOk ? "ok" : "err");
        $("resultHint").innerHTML = allOk
          ? "Restart Obsidian (if it is currently open) — the <b>ObsCompanion</b> plugin is already enabled and configured."
          : "Fix the failed step(s) above and click <b>Install &amp; Configure Everything</b> again.";
        $("resultCard").classList.remove("hidden");

        if (data.androidExportJson) {
          state.androidExportJson = data.androidExportJson;
          $("androidExportRow").classList.remove("hidden");
        }

        await loadState();
      } catch (err) {
        showError(err.message);
      } finally {
        $("applyBtn").disabled = false;
        $("applyBtn").textContent = "Install & Configure Everything";
      }
    };

    $("copyAndroidBtn").onclick = async () => {
      if (!state.androidExportJson) return;
      await navigator.clipboard.writeText(state.androidExportJson);
      $("copyStatus").textContent = "Copied! Paste it into ObsCompanion plugin settings on Android.";
    };

    $("startWorkerBtn").onclick = async () => {
      $("startWorkerBtn").disabled = true;
      await apiFetch("/api/worker/start", { method: "POST" });
      await new Promise((r) => setTimeout(r, 800));
      await loadState();
      $("startWorkerBtn").disabled = false;
    };

    $("stopWorkerBtn").onclick = async () => {
      $("stopWorkerBtn").disabled = true;
      await apiFetch("/api/worker/stop", { method: "POST" });
      await new Promise((r) => setTimeout(r, 600));
      await loadState();
      $("stopWorkerBtn").disabled = false;
    };

    loadState().catch((e) => showError(e.message));
  </script>
</body>
</html>`;
}
