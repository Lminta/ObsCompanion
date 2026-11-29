import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import type { GoogleDriveCredentials } from "@obs-companion/core";
import {
  buildGoogleAuthUrl,
  createPkcePair,
  exchangeGoogleAuthCode,
  generateId,
} from "@obs-companion/core";
import { defaultConfigPath, loadWorkerConfig } from "../config.ts";
import { NodeHttpClient } from "../node-adapters.ts";
import { listOmalauncherFolders } from "../sync/omalauncher.ts";
import {
  type RcloneSyncConfig,
  authorizeRcloneGoogleDrive,
  defaultRcloneConfigPath,
  isRcloneRemoteConfigured,
} from "../sync/rclone.ts";
import {
  type ApplySetupInput,
  applyFullLinuxSetup,
  detectAllBinaries,
  discoverObsidianVaults,
  getWorkerServiceStatus,
  installRcloneAuto,
  pickFolderNative,
  resolveBinaryPath,
  startWorkerManual,
  stopWorkerManual,
  updateObsCompanion,
} from "./system.ts";
import { renderSetupHtml } from "./ui-html.ts";

interface OAuthState {
  status: "idle" | "pending" | "done" | "error";
  clientId?: string;
  clientSecret?: string;
  verifier?: string;
  stateToken?: string;
  redirectUri?: string;
  vaultFolderName?: string;
  googleDrive?: GoogleDriveCredentials;
  error?: string;
}

interface RcloneAuthState {
  status: "idle" | "pending" | "done" | "error";
  rclone?: RcloneSyncConfig;
  error?: string;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(JSON.stringify(body));
}

async function readJson<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return (raw ? JSON.parse(raw) : {}) as T;
}

/** Launches the setup URL as a native frameless desktop app window (Chromium --app / Omarchy / xdg-open). */
export async function openSetupWindow(url: string): Promise<string> {
  const appBrowsers: Array<{ bin: string; args: string[] }> = [
    { bin: "omarchy-launch-webapp", args: [url] },
    { bin: "chromium", args: [`--app=${url}`, "--window-size=720,860"] },
    { bin: "google-chrome-stable", args: [`--app=${url}`, "--window-size=720,860"] },
    { bin: "google-chrome", args: [`--app=${url}`, "--window-size=720,860"] },
    { bin: "brave", args: [`--app=${url}`, "--window-size=720,860"] },
    { bin: "xdg-open", args: [url] },
  ];

  for (const candidate of appBrowsers) {
    const resolved = await resolveBinaryPath(candidate.bin);
    if (!resolved) continue;
    const child = spawn(resolved, candidate.args, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    return candidate.bin;
  }
  return "none";
}

export interface SetupHandlerOptions {
  repoRoot: string;
  configPath?: string;
  getPort: () => number;
  /** Optional Bearer token required for `/api/*` endpoints when mounted on the always-on worker. */
  authToken?: string;
  /** True when mounted inside the running worker process (so /api/update triggers self-restart). */
  embeddedInWorker?: boolean;
}

/**
 * Returns an HTTP request handler for the Setup GUI (`/`, `/setup`, `/oauth/callback`, `/api/*`).
 * Resolves to `true` if the request was handled, or `false` if the path belongs to another route.
 */
export function createSetupRequestHandler(
  opts: SetupHandlerOptions,
): (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean> {
  const configPath = opts.configPath ?? defaultConfigPath();
  const httpClient = new NodeHttpClient();
  let oauth: OAuthState = { status: "idle" };
  let rcloneAuth: RcloneAuthState = { status: "idle" };

  return async (req, res, url): Promise<boolean> => {
    const method = req.method ?? "GET";

    if (method === "GET" && (url.pathname === "/" || url.pathname === "/setup")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderSetupHtml());
      return true;
    }

    if (method === "GET" && url.pathname === "/oauth/callback") {
      const err = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const returnedState = url.searchParams.get("state");

      if (
        err ||
        !code ||
        returnedState !== oauth.stateToken ||
        !oauth.clientId ||
        !oauth.verifier ||
        !oauth.redirectUri
      ) {
        oauth = {
          status: "error",
          error: err ? `Google OAuth error: ${err}` : "Invalid Google OAuth callback",
        };
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>Google Drive authorization failed. Close this tab and try again.</h3>");
        return true;
      }

      try {
        const tokens = await exchangeGoogleAuthCode(httpClient, {
          clientId: oauth.clientId,
          clientSecret: oauth.clientSecret,
          code,
          codeVerifier: oauth.verifier,
          redirectUri: oauth.redirectUri,
        });
        if (!tokens.refreshToken) {
          throw new Error(
            "Google did not return a refresh_token. Revoke previous access and try again.",
          );
        }

        oauth = {
          status: "done",
          googleDrive: {
            clientId: oauth.clientId,
            clientSecret: oauth.clientSecret,
            refreshToken: tokens.refreshToken,
            accessToken: tokens.accessToken,
            accessTokenExpiresAt: tokens.expiresAt,
            rootFolderName: "ObsCompanion",
            vaultFolderName: oauth.vaultFolderName || "Vault",
          },
        };

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><body style="font-family:sans-serif;background:#11111b;color:#cdd6f4;display:grid;place-items:center;height:100vh;margin:0;">
            <div style="text-align:center;">
              <h2 style="color:#22c55e;">✓ Google Drive connected!</h2>
              <p>You can close this tab and return to the ObsCompanion setup window.</p>
              <script>setTimeout(() => window.close(), 1500);</script>
            </div>
          </body></html>`,
        );
      } catch (exchangeErr) {
        const message = exchangeErr instanceof Error ? exchangeErr.message : String(exchangeErr);
        oauth = { status: "error", error: message };
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<h3>Token exchange failed: ${message}</h3>`);
      }
      return true;
    }

    if (!url.pathname.startsWith("/api/")) {
      return false;
    }

    if (opts.authToken && req.headers.authorization !== `Bearer ${opts.authToken}`) {
      sendJson(res, 401, {
        error: "Unauthorized — open Setup GUI via ObsCompanion plugin settings or ./setup.sh.",
      });
      return true;
    }

    if (method === "GET" && url.pathname === "/api/state") {
      const [vaults, binaries, existingConfig] = await Promise.all([
        discoverObsidianVaults(),
        detectAllBinaries(),
        loadWorkerConfig(configPath).catch(() => null),
      ]);
      const workerUrl = existingConfig
        ? `http://${existingConfig.host === "0.0.0.0" ? "127.0.0.1" : existingConfig.host}:${existingConfig.port}`
        : "http://127.0.0.1:27182";
      const service = await getWorkerServiceStatus(workerUrl);
      const rcloneConfigured = await isRcloneRemoteConfigured(existingConfig?.rclone);
      const omalauncherFolders = binaries.omalauncher
        ? await listOmalauncherFolders(binaries.omalauncher)
        : [];

      sendJson(res, 200, {
        vaults,
        binaries,
        config: existingConfig,
        service,
        rcloneConfigured,
        omalauncherDetected: Boolean(binaries.omalauncher),
        omalauncherFolders,
      });
      return true;
    }

    if (method === "POST" && url.pathname === "/api/update") {
      const result = await updateObsCompanion(opts.repoRoot, configPath, {
        restartSelf: Boolean(opts.embeddedInWorker),
      });

      // In standalone `./setup.sh` mode, also respawn the setup server on the same port
      // so the updated backend & HTML/JS actually take effect immediately!
      if (!opts.embeddedInWorker) {
        const currentPort = opts.getPort();
        const cliJs = path.join(opts.repoRoot, "packages/worker/dist/cli.js");
        result.restarting = true;
        result.detail = `${result.detail} Reloading setup app...`;
        const timer = setTimeout(() => {
          const child = spawn(
            "sh",
            [
              "-c",
              `sleep 1; exec "${process.execPath}" "${cliJs}" setup --port ${currentPort} --no-open --config "${configPath}"`,
            ],
            { detached: true, stdio: "inherit" },
          );
          child.unref();
          process.exit(0);
        }, 500);
        timer.unref();
      }

      sendJson(res, 200, result);
      return true;
    }

    if (method === "POST" && url.pathname === "/api/rclone/install") {
      const result = await installRcloneAuto();
      sendJson(res, result.ok ? 200 : 500, result);
      return true;
    }

    if (method === "POST" && url.pathname === "/api/rclone/auth/start") {
      const body = await readJson<{ remoteFolder?: string; vaultPath?: string }>(req);
      const rcloneBin = await resolveBinaryPath("rclone");
      if (!rcloneBin) {
        sendJson(res, 400, {
          error:
            "rclone is not installed. Install it (e.g. `sudo pacman -S rclone` or `sudo apt install rclone`) and try again.",
        });
        return true;
      }
      const configFile = defaultRcloneConfigPath();
      const remoteName = "obs-companion-gdrive";
      const defaultFolder = body.vaultPath
        ? `ObsCompanion/${path.basename(body.vaultPath)}`
        : "ObsCompanion/Vault";
      const remoteFolder = (body.remoteFolder || defaultFolder).trim();

      rcloneAuth = { status: "pending" };
      authorizeRcloneGoogleDrive({
        binary: rcloneBin,
        configPath: configFile,
        remoteName,
      })
        .then((resAuth) => {
          rcloneAuth = {
            status: "done",
            rclone: {
              binary: rcloneBin,
              configPath: resAuth.configPath,
              remoteName: resAuth.remoteName,
              remoteFolder,
            },
          };
        })
        .catch((err) => {
          rcloneAuth = {
            status: "error",
            error: err instanceof Error ? err.message : String(err),
          };
        });

      sendJson(res, 200, { started: true });
      return true;
    }

    if (method === "GET" && url.pathname === "/api/rclone/auth/status") {
      sendJson(res, 200, rcloneAuth);
      return true;
    }

    if (method === "POST" && url.pathname === "/api/pick-folder") {
      const body = await readJson<{ startDir?: string }>(req);
      const picked = await pickFolderNative(body.startDir);
      sendJson(res, 200, { path: picked });
      return true;
    }

    if (method === "POST" && url.pathname === "/api/oauth/start") {
      const body = await readJson<{
        clientId?: string;
        clientSecret?: string;
        vaultPath?: string;
      }>(req);
      if (!body.clientId) {
        sendJson(res, 400, { error: "clientId is required" });
        return true;
      }
      const pkce = createPkcePair();
      const stateToken = generateId("oauth");
      const redirectUri = `http://127.0.0.1:${opts.getPort()}/oauth/callback`;
      const authUrl = buildGoogleAuthUrl({
        clientId: body.clientId,
        redirectUri,
        codeChallenge: pkce.challenge,
        state: stateToken,
      });

      oauth = {
        status: "pending",
        clientId: body.clientId,
        clientSecret: body.clientSecret,
        verifier: pkce.verifier,
        stateToken,
        redirectUri,
        vaultFolderName: body.vaultPath ? path.basename(body.vaultPath) : "Vault",
      };
      sendJson(res, 200, { authUrl });
      return true;
    }

    if (method === "GET" && url.pathname === "/api/oauth/status") {
      sendJson(res, 200, {
        status: oauth.status,
        googleDrive: oauth.googleDrive,
        error: oauth.error,
      });
      return true;
    }

    if (method === "POST" && url.pathname === "/api/apply") {
      const input = await readJson<ApplySetupInput>(req);
      const result = await applyFullLinuxSetup(opts.repoRoot, input, configPath);
      sendJson(res, 200, result);
      return true;
    }

    if (method === "POST" && url.pathname === "/api/worker/start") {
      await startWorkerManual(opts.repoRoot, configPath);
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (method === "POST" && url.pathname === "/api/worker/stop") {
      await stopWorkerManual();
      sendJson(res, 200, { ok: true });
      return true;
    }

    sendJson(res, 404, { error: "Not found" });
    return true;
  };
}

export async function runSetupApp(params: {
  repoRoot: string;
  configPath?: string;
  port?: number;
  noOpen?: boolean;
}): Promise<void> {
  let port = params.port ?? 0;
  const handleSetup = createSetupRequestHandler({
    repoRoot: params.repoRoot,
    configPath: params.configPath,
    getPort: () => port,
    embeddedInWorker: false,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port || 80}`);
    try {
      const handled = await handleSetup(req, res, url);
      if (!handled) {
        sendJson(res, 404, { error: "Not found" });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: message });
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      port = typeof addr === "object" && addr ? addr.port : 0;
      resolve();
    });
  });

  const setupUrl = `http://127.0.0.1:${port}`;
  console.log(`[obs-companion-setup] GUI running at ${setupUrl}`);

  if (!params.noOpen) {
    const launcher = await openSetupWindow(setupUrl);
    if (launcher === "none") {
      console.log(`[obs-companion-setup] Open this URL in your browser: ${setupUrl}`);
    } else {
      console.log(`[obs-companion-setup] Opened window via ${launcher}`);
    }
  }

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
