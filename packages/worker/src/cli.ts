#!/usr/bin/env node
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentId } from "@obs-companion/core";
import {
  buildGoogleAuthUrl,
  createPkcePair,
  exchangeGoogleAuthCode,
  generateId,
} from "@obs-companion/core";
import { AgentRegistry } from "./agents/registry.ts";
import {
  createDefaultConfig,
  defaultConfigPath,
  loadWorkerConfig,
  saveWorkerConfig,
} from "./config.ts";
import { NodeHttpClient } from "./node-adapters.ts";
import { WorkerRuntime } from "./poller.ts";
import { createWorkerServer } from "./server.ts";
import { runSetupApp } from "./setup/server.ts";

function parseArgs(argv: string[]): { command: string; flags: Record<string, string> } {
  const args = argv.slice(2);
  let command = "start";
  const flags: Record<string, string> = {};

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = "true";
      }
    } else if (i === 0) {
      command = a;
    }
  }
  return { command, flags };
}

function printHelp(): void {
  console.log(`ObsCompanion Worker CLI

Commands:
  setup [--config <path>] [--no-open]
      Open the one-click GUI setup window (auto-detects Obsidian vaults & agents,
      installs/enables plugin, configures Google Drive OAuth & systemd autostart).

  init --vault <path> [--agent antigravity|claude|codex] [--host 127.0.0.1] [--port 27182] [--config <path>]
      Create initial worker.json config with a random Bearer token.

  oauth-gdrive --client-id <id> [--client-secret <secret>] [--vault-folder <name>] [--config <path>]
      Sign in to Google Drive via local OAuth2 loopback and save credentials.
      Also prints a JSON snippet you can paste into Obsidian on Android.

  start [--config <path>]
      Start the local HTTP bridge server + Google Drive background poller.
`);
}

async function runInit(flags: Record<string, string>, configPath: string): Promise<void> {
  const vaultPath = flags.vault;
  if (!vaultPath) {
    console.error("Error: --vault <path> is required.");
    process.exit(1);
  }
  const agent = (flags.agent as AgentId | undefined) ?? "antigravity";
  const config = createDefaultConfig({
    vaultPath,
    activeAgent: agent,
    host: flags.host ?? "127.0.0.1",
    port: flags.port ? Number(flags.port) : 27182,
    pollIntervalSeconds: flags.poll ? Number(flags.poll) : 45,
  });
  await saveWorkerConfig(config, configPath);
  console.log(`Saved config to ${configPath}`);
  console.log(`Local Bridge URL : http://${config.host}:${config.port}`);
  console.log(`Bearer Token     : ${config.authToken}`);
  console.log(`Active Agent     : ${config.activeAgent}`);
}

async function runOAuthGoogleDrive(flags: Record<string, string>, configPath: string): Promise<void> {
  const clientId = flags["client-id"];
  if (!clientId) {
    console.error("Error: --client-id <google-oauth-client-id> is required.");
    process.exit(1);
  }
  const clientSecret = flags["client-secret"];
  const config = await loadWorkerConfig(configPath);
  const pkce = createPkcePair();
  const state = generateId("oauth");

  const codePromise = new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/oauth/callback") {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const err = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const returnedState = url.searchParams.get("state");
      if (err) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`OAuth error: ${err}`);
        srv.close();
        reject(new Error(`Google OAuth error: ${err}`));
        return;
      }
      if (!code || returnedState !== state) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Invalid OAuth callback state or missing code.");
        srv.close();
        reject(new Error("Invalid OAuth callback state or missing code."));
        return;
      }

      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h2>ObsCompanion: Google Drive connected! You can close this tab.</h2>");
      srv.close();
      resolve({ code, redirectUri });
    });

    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
      const authUrl = buildGoogleAuthUrl({
        clientId,
        redirectUri,
        codeChallenge: pkce.challenge,
        state,
      });
      console.log("\nOpen this URL in your browser to authorize Google Drive:\n");
      console.log(authUrl);
      console.log("\nWaiting for Google OAuth callback on", redirectUri, "...\n");
    });
  });

  const { code, redirectUri } = await codePromise;
  const tokens = await exchangeGoogleAuthCode(new NodeHttpClient(), {
    clientId,
    clientSecret,
    code,
    codeVerifier: pkce.verifier,
    redirectUri,
  });

  if (!tokens.refreshToken) {
    throw new Error("Google did not return a refresh_token. Revoke previous app access and retry.");
  }

  const vaultFolderName = flags["vault-folder"] || path.basename(config.vaultPath);
  config.googleDrive = {
    clientId,
    clientSecret,
    refreshToken: tokens.refreshToken,
    accessToken: tokens.accessToken,
    accessTokenExpiresAt: tokens.expiresAt,
    rootFolderName: flags["root-folder"] || "ObsCompanion",
    vaultFolderName,
  };
  await saveWorkerConfig(config, configPath);

  console.log("Google Drive credentials saved to", configPath);
  console.log("\nCopy this JSON into Obsidian Plugin Settings -> Import Google Drive Config (Android/Desktop):\n");
  console.log(JSON.stringify(config.googleDrive, null, 2));
}

async function runStart(configPath: string): Promise<void> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../../..");
  const config = await loadWorkerConfig(configPath);
  const registry = new AgentRegistry(config);
  const runtime = new WorkerRuntime({ config, configPath, registry });
  const server = createWorkerServer(runtime, { repoRoot });

  const agents = await registry.listDescriptors();
  console.log("[obs-worker] Vault:", config.vaultPath);
  console.log("[obs-worker] Active agent:", config.activeAgent);
  for (const a of agents) {
    console.log(
      `[obs-worker]   - ${a.id}: ${a.available ? "AVAILABLE" : `missing (${a.reason ?? "not found"})`} | audio=${a.capabilities.audio}`,
    );
  }
  console.log("[obs-worker] Google Drive sync:", runtime.syncEngine ? "ENABLED" : "disabled");

  server.listen(config.port, config.host, () => {
    console.log(`[obs-worker] Listening on http://${config.host}:${config.port}`);
  });

  runtime.startPolling();

  const shutdown = () => {
    console.log("\n[obs-worker] Shutting down...");
    runtime.stopPolling();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv);
  const configPath = flags.config || process.env.OBS_COMPANION_CONFIG || defaultConfigPath();

  if (command === "help" || flags.help === "true") {
    printHelp();
    return;
  }
  if (command === "setup") {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(here, "../../..");
    await runSetupApp({
      repoRoot,
      configPath,
      port: flags.port ? Number(flags.port) : 0,
      noOpen: flags["no-open"] === "true",
    });
    return;
  }
  if (command === "init") {
    await runInit(flags, configPath);
    return;
  }
  if (command === "oauth-gdrive") {
    await runOAuthGoogleDrive(flags, configPath);
    return;
  }
  if (command === "start") {
    await runStart(configPath);
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error("[obs-worker] Fatal error:", err);
  process.exit(1);
});
