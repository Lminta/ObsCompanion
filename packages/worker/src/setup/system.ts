import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentId, GoogleDriveCredentials } from "@obs-companion/core";
import { createDefaultConfig, defaultConfigPath, saveWorkerConfig, type WorkerConfig } from "../config.ts";
import { NodeVaultFS } from "../node-adapters.ts";
import {
  type OmalauncherConfig,
  OmalauncherFolderBridge,
} from "../sync/omalauncher.ts";
import type { RcloneSyncConfig } from "../sync/rclone.ts";

const execFileAsync = promisify(execFile);

export interface DiscoveredVault {
  name: string;
  path: string;
  open?: boolean;
}

export interface DetectedBinaries {
  node: string;
  rclone?: string;
  omalauncher?: string;
  antigravity?: string;
  claude?: string;
  codex?: string;
}

export interface WorkerServiceStatus {
  running: boolean;
  autostartEnabled: boolean;
  systemdAvailable: boolean;
}

export interface ApplySetupInput {
  vaultPath: string;
  activeAgent: AgentId;
  translateToEnglish?: boolean;
  autostart: boolean;
  startNow: boolean;
  host?: string;
  port?: number;
  rclone?: RcloneSyncConfig | null;
  omalauncher?: OmalauncherConfig | null;
  googleDrive?: GoogleDriveCredentials | null;
}

export interface ApplySetupStep {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface ApplySetupResult {
  ok: boolean;
  configPath: string;
  workerUrl: string;
  authToken: string;
  steps: ApplySetupStep[];
  androidExportJson?: string;
}

/** Find an executable in PATH + common user locations (including mise shims). */
export async function resolveBinaryPath(name: string): Promise<string | undefined> {
  const home = os.homedir();
  const candidates = new Set<string>();

  const envPath = process.env.PATH ?? "";
  for (const dir of envPath.split(path.delimiter)) {
    if (dir) candidates.add(path.join(dir, name));
  }

  for (const extraDir of [
    path.join(home, ".local/share/mise/shims"),
    path.join(home, ".local/bin"),
    path.join(home, ".gemini/antigravity/bin"),
    "/usr/local/bin",
    "/usr/bin",
  ]) {
    candidates.add(path.join(extraDir, name));
  }

  for (const candidate of candidates) {
    try {
      await fs.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return undefined;
}

export async function detectAllBinaries(): Promise<DetectedBinaries> {
  const [rclone, omalauncher, antigravity, claude, codex] = await Promise.all([
    resolveBinaryPath("rclone"),
    resolveBinaryPath("omalauncher"),
    resolveBinaryPath("agy"),
    resolveBinaryPath("claude"),
    resolveBinaryPath("codex"),
  ]);
  return {
    node: process.execPath,
    rclone,
    omalauncher,
    antigravity,
    claude,
    codex,
  };
}

/**
 * Installs `rclone` automatically using the host package manager.
 * Works both inside Omalauncher Arch proot (root) and desktop Linux (via pkexec/sudo).
 */
export async function installRcloneAuto(): Promise<{
  ok: boolean;
  binary?: string;
  detail: string;
}> {
  const existing = await resolveBinaryPath("rclone");
  if (existing) {
    return { ok: true, binary: existing, detail: `rclone is already installed (${existing})` };
  }

  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const [pacman, aptGet, dnf, pkexec] = await Promise.all([
    resolveBinaryPath("pacman"),
    resolveBinaryPath("apt-get"),
    resolveBinaryPath("dnf"),
    resolveBinaryPath("pkexec"),
  ]);

  let cmd: string | undefined;
  let args: string[] = [];

  if (pacman) {
    if (isRoot) {
      cmd = pacman;
      args = ["-Sy", "--noconfirm", "--needed", "rclone"];
    } else if (pkexec) {
      cmd = pkexec;
      args = [pacman, "-Sy", "--noconfirm", "--needed", "rclone"];
    }
  } else if (aptGet) {
    if (isRoot) {
      cmd = aptGet;
      args = ["install", "-y", "rclone"];
    } else if (pkexec) {
      cmd = pkexec;
      args = [aptGet, "install", "-y", "rclone"];
    }
  } else if (dnf) {
    if (isRoot) {
      cmd = dnf;
      args = ["install", "-y", "rclone"];
    } else if (pkexec) {
      cmd = pkexec;
      args = [dnf, "install", "-y", "rclone"];
    }
  }

  if (!cmd) {
    return {
      ok: false,
      detail:
        "Could not auto-install rclone (pacman/apt/dnf or pkexec not available). Install manually: sudo pacman -S rclone",
    };
  }

  try {
    await execFileAsync(cmd, args, { timeout: 180_000 });
    const installed = await resolveBinaryPath("rclone");
    if (!installed) {
      return { ok: false, detail: "Installation finished, but the rclone binary was not found in PATH." };
    }
    return { ok: true, binary: installed, detail: `rclone installed (${installed})` };
  } catch (err) {
    return {
      ok: false,
      detail: `Failed to install rclone: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** Reads Obsidian's global config to list existing vaults automatically. */
export async function discoverObsidianVaults(
  obsidianConfigPaths?: string[],
): Promise<DiscoveredVault[]> {
  const home = os.homedir();
  const paths = obsidianConfigPaths ?? [
    path.join(home, ".config/obsidian/obsidian.json"),
    path.join(home, ".var/app/md.obsidian.Obsidian/config/obsidian/obsidian.json"),
  ];

  const found = new Map<string, DiscoveredVault>();

  for (const cfgPath of paths) {
    try {
      const raw = await fs.readFile(cfgPath, "utf8");
      const parsed = JSON.parse(raw) as {
        vaults?: Record<string, { path?: string; open?: boolean }>;
      };
      if (!parsed.vaults) continue;

      for (const entry of Object.values(parsed.vaults)) {
        if (!entry.path) continue;
        const resolved = path.resolve(entry.path);
        try {
          const st = await fs.stat(resolved);
          if (st.isDirectory()) {
            found.set(resolved, {
              name: path.basename(resolved),
              path: resolved,
              open: entry.open,
            });
          }
        } catch {
          // Vault directory no longer exists on disk
        }
      }
    } catch {
      // Config not present
    }
  }

  return Array.from(found.values()).sort((a, b) => Number(Boolean(b.open)) - Number(Boolean(a.open)));
}

/** Opens a native Linux folder picker dialog if zenity/kdialog/yad is installed. */
export async function pickFolderNative(startDir = os.homedir()): Promise<string | null> {
  const pickers: Array<{ bin: string; args: string[] }> = [
    { bin: "zenity", args: ["--file-selection", "--directory", "--title=Select Obsidian Vault Folder", `--filename=${startDir}/`] },
    { bin: "kdialog", args: ["--getexistingdirectory", startDir, "--title", "Select Obsidian Vault Folder"] },
    { bin: "yad", args: ["--file", "--directory", "--title=Select Obsidian Vault Folder", `--filename=${startDir}/`] },
  ];

  for (const picker of pickers) {
    const resolved = await resolveBinaryPath(picker.bin);
    if (!resolved) continue;
    try {
      const { stdout } = await execFileAsync(resolved, picker.args, { timeout: 120_000 });
      const selected = stdout.trim();
      return selected || null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Installs the compiled Obsidian plugin into `<vault>/.obsidian/plugins/obs-companion/`,
 * writes pre-configured `data.json`, and enables `"obs-companion"` in `community-plugins.json`.
 */
export async function installAndConfigurePlugin(params: {
  repoRoot: string;
  vaultPath: string;
  workerUrl: string;
  workerToken: string;
  activeAgent: AgentId;
  translateToEnglish?: boolean;
  googleDrive?: GoogleDriveCredentials | null;
}): Promise<{ pluginDir: string; enabledInObsidian: boolean }> {
  const srcPluginDir = path.join(params.repoRoot, "packages/plugin");
  const obsidianDir = path.join(params.vaultPath, ".obsidian");
  const targetPluginDir = path.join(obsidianDir, "plugins/obs-companion");

  await fs.mkdir(targetPluginDir, { recursive: true });

  for (const fileName of ["manifest.json", "main.js", "styles.css"]) {
    const src = path.join(srcPluginDir, fileName);
    await fs.copyFile(src, path.join(targetPluginDir, fileName));
  }

  // Merge with existing plugin data.json if present so user tweaks aren't lost
  const dataJsonPath = path.join(targetPluginDir, "data.json");
  let existingData: Record<string, unknown> = {};
  try {
    existingData = JSON.parse(await fs.readFile(dataJsonPath, "utf8")) as Record<string, unknown>;
  } catch {
    // First-time install
  }

  const nextData: Record<string, unknown> = {
    deviceId: typeof existingData.deviceId === "string" ? existingData.deviceId : `linux-${os.hostname()}`,
    syncIntervalSeconds:
      typeof existingData.syncIntervalSeconds === "number" ? existingData.syncIntervalSeconds : 120,
    syncOnStartup:
      typeof existingData.syncOnStartup === "boolean" ? existingData.syncOnStartup : true,
    extraIgnorePatterns:
      typeof existingData.extraIgnorePatterns === "string" ? existingData.extraIgnorePatterns : "",
    ...existingData,
    activeAgent: params.activeAgent,
    translateToEnglish:
      params.translateToEnglish ??
      (typeof existingData.translateToEnglish === "boolean" ? existingData.translateToEnglish : false),
    workerUrl: params.workerUrl,
    workerToken: params.workerToken,
    googleDrive: params.googleDrive ?? existingData.googleDrive ?? null,
    syncEnabled: Boolean(params.googleDrive?.refreshToken || (existingData.googleDrive as GoogleDriveCredentials | null)?.refreshToken),
  };

  await fs.writeFile(dataJsonPath, JSON.stringify(nextData, null, 2), "utf8");

  // Auto-enable obs-companion in .obsidian/community-plugins.json
  const communityPluginsPath = path.join(obsidianDir, "community-plugins.json");
  let enabledList: string[] = [];
  try {
    const parsed = JSON.parse(await fs.readFile(communityPluginsPath, "utf8")) as unknown;
    if (Array.isArray(parsed)) {
      enabledList = parsed.map(String);
    }
  } catch {
    // File does not exist yet
  }

  if (!enabledList.includes("obs-companion")) {
    enabledList.push("obs-companion");
    await fs.writeFile(communityPluginsPath, JSON.stringify(enabledList, null, 2), "utf8");
  }

  return { pluginDir: targetPluginDir, enabledInObsidian: true };
}

function buildServicePathEnv(): string {
  const home = os.homedir();
  const dirs = new Set<string>([
    path.dirname(process.execPath),
    path.join(home, ".local/share/mise/shims"),
    path.join(home, ".local/bin"),
    path.join(home, ".gemini/antigravity/bin"),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ]);
  for (const d of (process.env.PATH ?? "").split(path.delimiter)) {
    if (d) dirs.add(d);
  }
  return Array.from(dirs).join(":");
}

const SERVICE_NAME = "obs-companion-worker.service";
const PROOT_AUTOSTART_BEGIN = "# >>> obs-companion autostart >>>";
const PROOT_AUTOSTART_END = "# <<< obs-companion autostart <<<";

function prootStateDir(home = os.homedir()): string {
  return path.join(home, ".local/state/obs-companion");
}

function prootEnsureScriptPath(home = os.homedir()): string {
  return path.join(home, ".local/bin/obs-companion-ensure-running.sh");
}

function updateMarkedBlock(content: string, enabled: boolean, blockBody: string): string {
  const regex = new RegExp(
    `\\n?${PROOT_AUTOSTART_BEGIN}[\\s\\S]*?${PROOT_AUTOSTART_END}\\n?`,
    "g",
  );
  const stripped = content.replace(regex, "\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  if (!enabled) {
    return stripped ? `${stripped}\n` : "";
  }
  const block = `${PROOT_AUTOSTART_BEGIN}\n${blockBody}\n${PROOT_AUTOSTART_END}\n`;
  return stripped ? `${stripped}\n\n${block}` : block;
}

/**
 * Configures idempotent autostart for non-systemd Linux environments (such as Omalauncher Arch proot).
 * Writes a lightweight PID-guarded launcher script and hooks it into ~/.bashrc and ~/.profile
 * (and ~/.zshrc if present) so the worker automatically comes back up after a tablet reboot.
 */
export async function configureProotAutostart(params: {
  repoRoot: string;
  configPath: string;
  autostart: boolean;
  startNow: boolean;
  homeDir?: string;
}): Promise<{ detail: string; scriptPath: string }> {
  const home = params.homeDir ?? os.homedir();
  const stateDir = prootStateDir(home);
  const pidFile = path.join(stateDir, "worker.pid");
  const logFile = path.join(stateDir, "worker.log");
  const scriptPath = prootEnsureScriptPath(home);
  const cliJs = path.join(params.repoRoot, "packages/worker/dist/cli.js");
  const pathEnv = buildServicePathEnv();

  await fs.mkdir(path.dirname(scriptPath), { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });

  const script = `#!/usr/bin/env bash
set -euo pipefail
export PATH="${pathEnv}"
PID_FILE="${pidFile}"
LOG_FILE="${logFile}"

if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    exit 0
  fi
fi

mkdir -p "$(dirname "$PID_FILE")"
nohup "${process.execPath}" "${cliJs}" start --config "${params.configPath}" >>"$LOG_FILE" 2>&1 </dev/null &
echo $! > "$PID_FILE"
`;

  await fs.writeFile(scriptPath, script, { encoding: "utf8", mode: 0o755 });

  const hookLine = `[ -x "${scriptPath}" ] && "${scriptPath}" >/dev/null 2>&1 || true`;
  const rcTargets = [path.join(home, ".bashrc"), path.join(home, ".profile")];
  const zshrc = path.join(home, ".zshrc");
  if (await fs.stat(zshrc).then(() => true).catch(() => false)) {
    rcTargets.push(zshrc);
  }

  for (const rcPath of rcTargets) {
    let existing = "";
    try {
      existing = await fs.readFile(rcPath, "utf8");
    } catch {
      // Create file if absent for .bashrc/.profile
    }
    const updated = updateMarkedBlock(existing, params.autostart, hookLine);
    await fs.writeFile(rcPath, updated, "utf8");
  }

  if (params.startNow || params.autostart) {
    // Only spawn if not running inside a test with a custom homeDir
    if (!params.homeDir) {
      await execFileAsync(scriptPath, [], { timeout: 10_000 }).catch(() => {});
    }
  } else if (!params.homeDir) {
    await stopWorkerManual();
  }

  return {
    scriptPath,
    detail: params.autostart
      ? "Autostart configured for proot/Omalauncher (~/.bashrc, ~/.profile) and worker started"
      : "Autostart disabled for proot/Omalauncher (manual mode)",
  };
}

export async function isProotAutostartEnabled(homeDir = os.homedir()): Promise<boolean> {
  try {
    const bashrc = await fs.readFile(path.join(homeDir, ".bashrc"), "utf8");
    return bashrc.includes(PROOT_AUTOSTART_BEGIN);
  } catch {
    return false;
  }
}

export async function isSystemdUserAvailable(): Promise<boolean> {
  try {
    await execFileAsync("systemctl", ["--user", "show-environment"], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export async function getWorkerServiceStatus(
  workerUrl = "http://127.0.0.1:27182",
): Promise<WorkerServiceStatus> {
  const systemdAvailable = await isSystemdUserAvailable();
  let autostartEnabled = false;
  let serviceActive = false;

  if (systemdAvailable) {
    try {
      const { stdout } = await execFileAsync("systemctl", ["--user", "is-enabled", SERVICE_NAME], {
        timeout: 3000,
      });
      autostartEnabled = stdout.trim() === "enabled";
    } catch {
      autostartEnabled = false;
    }

    try {
      const { stdout } = await execFileAsync("systemctl", ["--user", "is-active", SERVICE_NAME], {
        timeout: 3000,
      });
      serviceActive = stdout.trim() === "active";
    } catch {
      serviceActive = false;
    }
  } else {
    autostartEnabled = await isProotAutostartEnabled();
  }

  let httpAlive = false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 800);
    const res = await fetch(`${workerUrl.replace(/\/+$/, "")}/health`, { signal: ctrl.signal });
    clearTimeout(timer);
    httpAlive = res.ok;
  } catch {
    httpAlive = false;
  }

  return {
    running: serviceActive || httpAlive,
    autostartEnabled,
    systemdAvailable,
  };
}

export async function configureSystemdWorker(params: {
  repoRoot: string;
  configPath: string;
  autostart: boolean;
  startNow: boolean;
}): Promise<{ detail: string }> {
  const systemdDir = path.join(os.homedir(), ".config/systemd/user");
  const servicePath = path.join(systemdDir, SERVICE_NAME);
  const cliJs = path.join(params.repoRoot, "packages/worker/dist/cli.js");
  const pathEnv = buildServicePathEnv();

  const unitContent = `[Unit]
Description=ObsCompanion AI Secretary & Google Drive Sync Worker
After=network-online.target

[Service]
Type=simple
ExecStart=${process.execPath} ${cliJs} start --config ${params.configPath}
Restart=on-failure
RestartSec=5
Environment=NODE_ENV=production
Environment=PATH=${pathEnv}

[Install]
WantedBy=default.target
`;

  await fs.mkdir(systemdDir, { recursive: true });
  await fs.writeFile(servicePath, unitContent, "utf8");

  await execFileAsync("systemctl", ["--user", "daemon-reload"], { timeout: 10_000 });

  if (params.autostart) {
    await execFileAsync("systemctl", ["--user", "enable", SERVICE_NAME], { timeout: 10_000 });
    await execFileAsync("systemctl", ["--user", "restart", SERVICE_NAME], { timeout: 10_000 });
    return { detail: "Autostart enabled and worker started (systemd --user)" };
  }

  await execFileAsync("systemctl", ["--user", "disable", SERVICE_NAME], { timeout: 10_000 }).catch(
    () => {},
  );
  if (params.startNow) {
    await execFileAsync("systemctl", ["--user", "restart", SERVICE_NAME], { timeout: 10_000 });
    return { detail: "Manual mode: worker started for the current session" };
  }

  await execFileAsync("systemctl", ["--user", "stop", SERVICE_NAME], { timeout: 10_000 }).catch(
    () => {},
  );
  return { detail: "Manual mode: autostart disabled" };
}

export async function startWorkerManual(repoRoot: string, configPath: string): Promise<void> {
  try {
    await execFileAsync("systemctl", ["--user", "restart", SERVICE_NAME], { timeout: 10_000 });
    return;
  } catch {
    // Fallback for environments without systemd user session (e.g. Omalauncher proot)
    const ensureScript = prootEnsureScriptPath();
    if (await fs.stat(ensureScript).then(() => true).catch(() => false)) {
      await execFileAsync(ensureScript, [], { timeout: 10_000 });
      return;
    }
    const cliJs = path.join(repoRoot, "packages/worker/dist/cli.js");
    const child = spawn(process.execPath, [cliJs, "start", "--config", configPath], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }
}

export async function stopWorkerManual(): Promise<void> {
  await execFileAsync("systemctl", ["--user", "stop", SERVICE_NAME], { timeout: 10_000 }).catch(
    () => {},
  );
  // Also stop PID-tracked proot worker if present
  const pidFile = path.join(prootStateDir(), "worker.pid");
  try {
    const pid = Number((await fs.readFile(pidFile, "utf8")).trim());
    if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
      process.kill(pid, "SIGTERM");
    }
    await fs.unlink(pidFile).catch(() => {});
  } catch {
    // Not running via pid file
  }
}

export interface UpdateResult {
  ok: boolean;
  updated: boolean;
  beforeHash: string;
  afterHash: string;
  detail: string;
  restarting: boolean;
}

/**
 * Pulls latest changes from GitHub (`git pull --ff-only`), rebuilds all packages,
 * refreshes the Obsidian plugin files in the configured vault (and Omalauncher Android vault),
 * and schedules a worker restart.
 */
export async function updateObsCompanion(
  repoRoot: string,
  configPath = defaultConfigPath(),
  options?: { restartSelf?: boolean },
): Promise<UpdateResult> {
  const env = { ...process.env, PATH: buildServicePathEnv() };
  const gitBin = (await resolveBinaryPath("git")) ?? "git";
  const npmBin = (await resolveBinaryPath("npm")) ?? "npm";

  const beforeRes = await execFileAsync(gitBin, ["-C", repoRoot, "rev-parse", "--short", "HEAD"], {
    timeout: 10_000,
    env,
  });
  const beforeHash = beforeRes.stdout.trim();

  await execFileAsync(gitBin, ["-C", repoRoot, "pull", "--ff-only"], {
    timeout: 60_000,
    env,
  });

  const afterRes = await execFileAsync(gitBin, ["-C", repoRoot, "rev-parse", "--short", "HEAD"], {
    timeout: 10_000,
    env,
  });
  const afterHash = afterRes.stdout.trim();
  const updated = beforeHash !== afterHash;

  await execFileAsync(npmBin, ["install", "--no-audit", "--no-fund"], {
    cwd: repoRoot,
    timeout: 180_000,
    env,
  });
  await execFileAsync(npmBin, ["run", "build"], {
    cwd: repoRoot,
    timeout: 180_000,
    env,
  });

  // Refresh installed plugin files if worker.json is already configured
  let pluginRefreshed = false;
  let pluginRefreshError = "";
  try {
    const cfgRaw = await fs.readFile(configPath, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return "{}";
      throw err;
    });
    const cfg = JSON.parse(cfgRaw) as Partial<WorkerConfig>;
    if (cfg.vaultPath) {
      const workerUrl = `http://${cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host ?? "127.0.0.1"}:${cfg.port ?? 27182}`;
      const pluginRes = await installAndConfigurePlugin({
        repoRoot,
        vaultPath: cfg.vaultPath,
        workerUrl,
        workerToken: cfg.authToken ?? "",
        activeAgent: cfg.activeAgent ?? "antigravity",
        translateToEnglish: cfg.translateToEnglish,
        googleDrive: cfg.googleDrive ?? null,
      });
      if (cfg.omalauncher?.androidVaultFolder) {
        const bridge = new OmalauncherFolderBridge({
          config: cfg.omalauncher,
          vaultFs: new NodeVaultFS(cfg.vaultPath),
        });
        await bridge.pushPluginToAndroid(
          pluginRes.pluginDir,
          path.join(cfg.vaultPath, ".obsidian/community-plugins.json"),
        );
      }
      pluginRefreshed = true;
    }
  } catch (err) {
    pluginRefreshError = err instanceof Error ? err.message : String(err);
  }

  const restarting = Boolean(options?.restartSelf);
  if (restarting) {
    scheduleWorkerRestart(repoRoot, configPath);
  }

  const summary = updated
    ? `Updated ${beforeHash} → ${afterHash}, rebuilt${pluginRefreshed ? ", refreshed plugin" : ""}.`
    : `Already up to date (${afterHash}), rebuilt${pluginRefreshed ? " and refreshed plugin" : ""}.`;

  return {
    ok: !pluginRefreshError,
    updated,
    beforeHash,
    afterHash,
    detail: pluginRefreshError
      ? `${summary} Plugin refresh failed: ${pluginRefreshError}`
      : restarting ? `${summary} Restarting worker...` : summary,
    restarting,
  };
}

/** Schedules a clean worker restart 600ms from now so the HTTP response finishes first. */
export function scheduleWorkerRestart(repoRoot: string, configPath = defaultConfigPath()): void {
  const timer = setTimeout(async () => {
    try {
      await execFileAsync("systemctl", ["--user", "restart", SERVICE_NAME], { timeout: 10_000 });
      return;
    } catch {
      // Non-systemd / Omalauncher proot self-restart: spawn new detached worker, then exit
      const cliJs = path.join(repoRoot, "packages/worker/dist/cli.js");
      const pidFile = path.join(prootStateDir(), "worker.pid");
      const logFile = path.join(prootStateDir(), "worker.log");
      await fs.mkdir(prootStateDir(), { recursive: true }).catch(() => {});
      const child = spawn(
        "sh",
        [
          "-c",
          `sleep 1; nohup "${process.execPath}" "${cliJs}" start --config "${configPath}" >>"${logFile}" 2>&1 </dev/null & echo $! > "${pidFile}"`,
        ],
        { detached: true, stdio: "ignore" },
      );
      child.unref();
      process.exit(0);
    }
  }, 600);
  timer.unref();
}

const APP_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <rect width="128" height="128" rx="28" fill="#181825"/>
  <path d="M64 20 L98 44 L88 104 L40 104 L30 44 Z" fill="#7c3aed" opacity="0.9"/>
  <path d="M64 36 L72 56 L92 64 L72 72 L64 92 L56 72 L36 64 L56 56 Z" fill="#f5e0dc"/>
</svg>
`;

/** Installs a `.desktop` entry so ObsCompanion Setup appears in the Linux app launcher. */
export async function installDesktopEntry(repoRoot: string): Promise<string> {
  const home = os.homedir();
  const appsDir = path.join(home, ".local/share/applications");
  const iconDir = path.join(home, ".local/share/icons/hicolor/scalable/apps");
  const iconPath = path.join(iconDir, "obs-companion.svg");
  const desktopPath = path.join(appsDir, "obs-companion.desktop");
  const setupScript = path.join(repoRoot, "setup.sh");

  await fs.mkdir(appsDir, { recursive: true });
  await fs.mkdir(iconDir, { recursive: true });
  await fs.writeFile(iconPath, APP_ICON_SVG, "utf8");

  const desktopContent = `[Desktop Entry]
Type=Application
Name=ObsCompanion
Comment=AI Secretary & Google Drive Sync Setup for Obsidian
Exec=${setupScript}
Icon=${iconPath}
Terminal=false
Categories=Utility;Office;
StartupNotify=true
`;

  await fs.writeFile(desktopPath, desktopContent, "utf8");
  return desktopPath;
}

/** Runs the complete 1-click setup end-to-end. */
export async function applyFullLinuxSetup(
  repoRoot: string,
  input: ApplySetupInput,
  configPath = defaultConfigPath(),
): Promise<ApplySetupResult> {
  const steps: ApplySetupStep[] = [];
  const vaultPath = path.resolve(input.vaultPath.trim());

  // In Omalauncher mode the Linux workspace dir can be auto-created if not present yet
  const st = await fs.stat(vaultPath).catch(() => null);
  if (!st || !st.isDirectory()) {
    if (input.omalauncher?.androidVaultFolder) {
      await fs.mkdir(vaultPath, { recursive: true });
    } else {
      throw new Error(`Vault folder not found: ${vaultPath}`);
    }
  }

  // Preserve existing authToken & googleDrive if re-running setup
  let existingCfg: Partial<WorkerConfig> = {};
  try {
    existingCfg = JSON.parse(await fs.readFile(configPath, "utf8")) as Partial<WorkerConfig>;
  } catch {
    // Fresh config
  }

  const binaries = await detectAllBinaries();
  const isOmalauncher = Boolean(binaries.omalauncher || input.omalauncher?.androidVaultFolder);
  const host = input.host ?? existingCfg.host ?? (isOmalauncher ? "0.0.0.0" : "127.0.0.1");
  const port = input.port ?? existingCfg.port ?? 27182;
  const googleDrive =
    input.googleDrive !== undefined ? input.googleDrive || undefined : existingCfg.googleDrive;
  const rclone =
    input.rclone !== undefined
      ? input.rclone
        ? { ...input.rclone, binary: input.rclone.binary || binaries.rclone || "rclone" }
        : undefined
      : existingCfg.rclone;
  const omalauncher =
    input.omalauncher !== undefined
      ? input.omalauncher
        ? { ...input.omalauncher, binary: input.omalauncher.binary || binaries.omalauncher || "omalauncher" }
        : undefined
      : existingCfg.omalauncher;

  const config = createDefaultConfig({
    ...existingCfg,
    vaultPath,
    activeAgent: input.activeAgent,
    translateToEnglish: input.translateToEnglish ?? existingCfg.translateToEnglish ?? false,
    host,
    port,
    binaries: {
      antigravity: binaries.antigravity,
      claude: binaries.claude,
      codex: binaries.codex,
    },
    rclone,
    omalauncher,
    googleDrive,
  });

  await saveWorkerConfig(config, configPath);
  steps.push({
    id: "worker-config",
    label: "Worker Configuration",
    ok: true,
    detail: `Saved to ${configPath}`,
  });

  const workerUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;

  // Install & auto-configure Obsidian plugin + enable in community-plugins.json
  const pluginRes = await installAndConfigurePlugin({
    repoRoot,
    vaultPath,
    workerUrl,
    workerToken: config.authToken,
    activeAgent: config.activeAgent,
    translateToEnglish: config.translateToEnglish,
    googleDrive: config.googleDrive ?? null,
  });
  steps.push({
    id: "obsidian-plugin",
    label: "Obsidian Plugin",
    ok: true,
    detail: `Installed, configured, and enabled in ${pluginRes.pluginDir}`,
  });

  // If Omalauncher Android folder is configured, push plugin straight to Android vault via `omalauncher put`
  if (omalauncher?.androidVaultFolder) {
    try {
      const bridge = new OmalauncherFolderBridge({
        config: omalauncher,
        vaultFs: new NodeVaultFS(vaultPath),
      });
      await bridge.pushPluginToAndroid(
        pluginRes.pluginDir,
        path.join(vaultPath, ".obsidian/community-plugins.json"),
      );
      steps.push({
        id: "omalauncher-plugin",
        label: "Omalauncher Android Vault",
        ok: true,
        detail: `Plugin pushed to Android folder '${omalauncher.androidVaultFolder}' via omalauncher put`,
      });
    } catch (err) {
      steps.push({
        id: "omalauncher-plugin",
        label: "Omalauncher Android Vault",
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Configure systemd autostart on desktop Linux, or PID-guarded shell autostart inside Omalauncher proot
  if (await isSystemdUserAvailable()) {
    const sysRes = await configureSystemdWorker({
      repoRoot,
      configPath,
      autostart: input.autostart,
      startNow: input.startNow,
    });
    steps.push({
      id: "worker-service",
      label: "Worker Service",
      ok: true,
      detail: sysRes.detail,
    });
  } else {
    const prootRes = await configureProotAutostart({
      repoRoot,
      configPath,
      autostart: input.autostart,
      startNow: input.startNow,
    });
    steps.push({
      id: "worker-service",
      label: "Worker Service",
      ok: true,
      detail: prootRes.detail,
    });
  }

  // Install app launcher shortcut
  try {
    const desktopPath = await installDesktopEntry(repoRoot);
    steps.push({
      id: "desktop-entry",
      label: "App Launcher Entry",
      ok: true,
      detail: `Added to application menu (${desktopPath})`,
    });
  } catch (err) {
    steps.push({
      id: "desktop-entry",
      label: "App Launcher Entry",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  return {
    ok: steps.every((s) => s.ok),
    configPath,
    workerUrl,
    authToken: config.authToken,
    steps,
    androidExportJson: config.googleDrive ? JSON.stringify(config.googleDrive, null, 2) : undefined,
  };
}
