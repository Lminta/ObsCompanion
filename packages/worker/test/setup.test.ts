import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  configureProotAutostart,
  discoverObsidianVaults,
  installAndConfigurePlugin,
  isProotAutostartEnabled,
} from "../src/setup/system.ts";
import {
  archiveProcessedOmalauncherShare,
  listPendingOmalauncherShares,
  parseOmalauncherFolders,
} from "../src/sync/omalauncher.ts";
import { parseRcloneAuthorizeToken } from "../src/sync/rclone.ts";

describe("@obs-companion/worker Linux auto-setup", () => {
  let tmpDir = "";
  let fakeVault = "";
  let fakeRepo = "";

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "obs-companion-setup-"));
    fakeVault = path.join(tmpDir, "MyVault");
    fakeRepo = path.join(tmpDir, "Repo");
    await fs.mkdir(path.join(fakeVault, ".obsidian"), { recursive: true });
    await fs.mkdir(path.join(fakeRepo, "packages/plugin"), { recursive: true });

    await fs.writeFile(path.join(fakeRepo, "packages/plugin/manifest.json"), '{"id":"obs-companion"}');
    await fs.writeFile(path.join(fakeRepo, "packages/plugin/main.js"), "// bundle");
    await fs.writeFile(path.join(fakeRepo, "packages/plugin/styles.css"), "/* css */");
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("discovers existing vaults from obsidian.json and skips missing ones", async () => {
    const obsJson = path.join(tmpDir, "obsidian.json");
    await fs.writeFile(
      obsJson,
      JSON.stringify({
        vaults: {
          a: { path: path.join(tmpDir, "DeletedVault"), open: false },
          b: { path: fakeVault, open: true },
        },
      }),
    );

    const vaults = await discoverObsidianVaults([obsJson]);
    assert.equal(vaults.length, 1);
    assert.equal(vaults[0].name, "MyVault");
    assert.equal(vaults[0].path, fakeVault);
    assert.equal(vaults[0].open, true);
  });

  it("installs plugin, pre-fills data.json, and enables it in community-plugins.json without touching other plugins", async () => {
    const communityPath = path.join(fakeVault, ".obsidian/community-plugins.json");
    await fs.writeFile(communityPath, JSON.stringify(["dataview", "templater"]));

    const res = await installAndConfigurePlugin({
      repoRoot: fakeRepo,
      vaultPath: fakeVault,
      workerUrl: "http://127.0.0.1:27182",
      workerToken: "secret-abc",
      activeAgent: "antigravity",
      translateToEnglish: true,
      googleDrive: {
        clientId: "cid",
        refreshToken: "rtok",
        rootFolderName: "ObsCompanion",
        vaultFolderName: "MyVault",
      },
    });

    assert.equal(res.enabledInObsidian, true);

    const enabled = JSON.parse(await fs.readFile(communityPath, "utf8")) as string[];
    assert.deepEqual(enabled, ["dataview", "templater", "obs-companion"]);

    const data = JSON.parse(
      await fs.readFile(path.join(res.pluginDir, "data.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(data.workerToken, "secret-abc");
    assert.equal(data.activeAgent, "antigravity");
    assert.equal(data.translateToEnglish, true);
    assert.equal(data.syncEnabled, true);
  });

  it("extracts OAuth token JSON from rclone authorize output", () => {
    const sample = [
      "Paste the following into your remote machine --->",
      '{"access_token":"ya29.test","token_type":"Bearer","refresh_token":"1//ref","expiry":"2026-11-29T22:00:00Z"}',
      "<---End paste",
    ].join("\n");
    const parsed = JSON.parse(parseRcloneAuthorizeToken(sample)) as Record<string, string>;
    assert.equal(parsed.access_token, "ya29.test");
    assert.equal(parsed.refresh_token, "1//ref");
  });

  it("parses `omalauncher folders` output (JSON and plain text) and ingests/archives Android Share Sheet files", async () => {
    const jsonFolders = parseOmalauncherFolders('[{"name":"lminta\'s mind"},{"name":"Work Vault"}]');
    assert.deepEqual(jsonFolders, ["lminta's mind", "Work Vault"]);
    assert.deepEqual(parseOmalauncherFolders("[]"), []);

    const folders = parseOmalauncherFolders("• Obsidian Vault/\n  Documents\n- Camera\n");
    assert.deepEqual(folders, ["Obsidian Vault", "Documents", "Camera"]);

    const dlDir = path.join(tmpDir, "Downloads");
    await fs.mkdir(dlDir, { recursive: true });
    await fs.writeFile(path.join(dlDir, "shared-2026-11-29-2140.txt"), "Interesting article https://example.com");
    await fs.writeFile(path.join(dlDir, "other.txt"), "should be ignored");

    const shares = await listPendingOmalauncherShares(dlDir);
    assert.equal(shares.length, 1);
    assert.equal(shares[0].fileName, "shared-2026-11-29-2140.txt");
    assert.match(shares[0].content, /Interesting article/);

    await archiveProcessedOmalauncherShare(shares[0].absPath, dlDir);
    assert.equal((await listPendingOmalauncherShares(dlDir)).length, 0);
  });

  it("configures and disables idempotent proot autostart without duplicating hooks", async () => {
    const fakeHome = path.join(tmpDir, "fake-home");
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.writeFile(path.join(fakeHome, ".bashrc"), "export FOO=bar\n", "utf8");

    const cfgPath = path.join(fakeHome, ".config/obs-companion/worker.json");

    // Enable twice -> idempotent
    await configureProotAutostart({
      repoRoot: fakeRepo,
      configPath: cfgPath,
      autostart: true,
      startNow: false,
      homeDir: fakeHome,
    });
    const res2 = await configureProotAutostart({
      repoRoot: fakeRepo,
      configPath: cfgPath,
      autostart: true,
      startNow: false,
      homeDir: fakeHome,
    });

    assert.equal(await isProotAutostartEnabled(fakeHome), true);
    const bashrcEnabled = await fs.readFile(path.join(fakeHome, ".bashrc"), "utf8");
    assert.equal(bashrcEnabled.match(/>>> obs-companion autostart >>>/g)?.length, 1);
    assert.match(bashrcEnabled, /export FOO=bar/);
    const scriptContent = await fs.readFile(res2.scriptPath, "utf8");
    assert.match(scriptContent, /worker\.pid/);

    // Disable -> removes hook cleanly, preserves original .bashrc
    await configureProotAutostart({
      repoRoot: fakeRepo,
      configPath: cfgPath,
      autostart: false,
      startNow: false,
      homeDir: fakeHome,
    });
    assert.equal(await isProotAutostartEnabled(fakeHome), false);
    const bashrcDisabled = await fs.readFile(path.join(fakeHome, ".bashrc"), "utf8");
    assert.equal(bashrcDisabled.trim(), "export FOO=bar");
  });
});
