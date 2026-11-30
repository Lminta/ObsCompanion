import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentId, GoogleDriveCredentials } from "@obs-companion/core";
import type { OmalauncherConfig } from "./sync/omalauncher.ts";
import type { RcloneSyncConfig } from "./sync/rclone.ts";

export interface WorkerAgentBinaries {
  antigravity?: string;
  claude?: string;
  codex?: string;
}

export type CaptureEffort = "default" | "low" | "medium" | "high";

export interface WorkerConfig {
  vaultPath: string;
  deviceId: string;
  host: string;
  port: number;
  authToken: string;
  activeAgent: AgentId;
  translateToEnglish: boolean;
  agentTimeoutMs: number;
  antigravityCaptureEffort: CaptureEffort | "xhigh" | "max";
  claudeCaptureEffort: CaptureEffort;
  codexCaptureEffort: CaptureEffort;
  codexCaptureFastMode: boolean;
  binaries: WorkerAgentBinaries;
  pollIntervalSeconds: number;
  extraIgnorePatterns: string[];
  /** Zero-Cloud-Console Google Drive sync via rclone (recommended on Linux & Omalauncher). */
  rclone?: RcloneSyncConfig;
  /** Optional Omalauncher Android SAF folder bridge + Share Sheet watcher. */
  omalauncher?: OmalauncherConfig;
  /** Optional direct Google Drive API OAuth credentials (advanced / self-hosted OAuth). */
  googleDrive?: GoogleDriveCredentials;
}

export function defaultConfigPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "obs-companion", "worker.json");
}

export function createDefaultConfig(overrides: Partial<WorkerConfig> & { vaultPath: string }): WorkerConfig {
  return {
    vaultPath: path.resolve(overrides.vaultPath),
    deviceId: overrides.deviceId ?? os.hostname(),
    host: overrides.host ?? "127.0.0.1",
    port: overrides.port ?? 27182,
    authToken: overrides.authToken ?? crypto.randomBytes(24).toString("hex"),
    activeAgent: overrides.activeAgent ?? "antigravity",
    translateToEnglish: overrides.translateToEnglish ?? false,
    agentTimeoutMs: overrides.agentTimeoutMs ?? 300_000,
    antigravityCaptureEffort: overrides.antigravityCaptureEffort ?? "low",
    claudeCaptureEffort: overrides.claudeCaptureEffort ?? "low",
    codexCaptureEffort: overrides.codexCaptureEffort ?? "low",
    codexCaptureFastMode: overrides.codexCaptureFastMode ?? false,
    binaries: overrides.binaries ?? {},
    pollIntervalSeconds: overrides.pollIntervalSeconds ?? 45,
    extraIgnorePatterns: overrides.extraIgnorePatterns ?? [],
    rclone: overrides.rclone,
    omalauncher: overrides.omalauncher,
    googleDrive: overrides.googleDrive,
  };
}

export async function loadWorkerConfig(configPath = defaultConfigPath()): Promise<WorkerConfig> {
  const raw = await fs.readFile(configPath, "utf8");
  const parsed = JSON.parse(raw) as Partial<WorkerConfig>;
  if (!parsed.vaultPath) {
    throw new Error(`Invalid worker config at ${configPath}: missing "vaultPath".`);
  }
  return createDefaultConfig(parsed as Partial<WorkerConfig> & { vaultPath: string });
}

export async function saveWorkerConfig(
  config: WorkerConfig,
  configPath = defaultConfigPath(),
): Promise<void> {
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, JSON.stringify(config, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
}
