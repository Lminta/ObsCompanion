import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BACKUPS_DIR,
  CONFLICTS_DIR,
  INBOX_DIR,
  InboxQueue,
  SyncEngine,
  buildMergePrompt,
  buildSecretaryPrompt,
  createPkcePair,
  formatRawCallout,
  normalizeVaultPath,
  sha256Text,
  shouldIgnoreFromSync,
} from "../src/index.ts";
import type { RemoteFileMeta, StorageProvider, VaultFS, VaultFileStat } from "../src/index.ts";

class MemoryVaultFS implements VaultFS {
  files = new Map<string, { data: Uint8Array; mtime: number }>();

  async listFiles(): Promise<VaultFileStat[]> {
    return Array.from(this.files.entries()).map(([path, v]) => ({
      path,
      size: v.data.length,
      mtime: v.mtime,
    }));
  }
  async exists(vaultPath: string): Promise<boolean> {
    return this.files.has(normalizeVaultPath(vaultPath));
  }
  async readBinary(vaultPath: string): Promise<Uint8Array> {
    const entry = this.files.get(normalizeVaultPath(vaultPath));
    if (!entry) throw new Error(`ENOENT: ${vaultPath}`);
    return entry.data;
  }
  async readText(vaultPath: string): Promise<string> {
    return new TextDecoder().decode(await this.readBinary(vaultPath));
  }
  async writeBinary(vaultPath: string, data: Uint8Array): Promise<void> {
    this.files.set(normalizeVaultPath(vaultPath), {
      data: new Uint8Array(data),
      mtime: Date.now(),
    });
  }
  async writeText(vaultPath: string, content: string): Promise<void> {
    await this.writeBinary(vaultPath, new TextEncoder().encode(content));
  }
  async deleteFile(vaultPath: string): Promise<void> {
    this.files.delete(normalizeVaultPath(vaultPath));
  }
  async ensureDir(_vaultDir: string): Promise<void> {}
}

class MemoryStorageProvider implements StorageProvider {
  readonly name = "memory-gdrive";
  private seq = 1;
  files = new Map<string, { meta: RemoteFileMeta; data: Uint8Array }>();

  async ensureInitialized(): Promise<void> {}

  async listFiles(): Promise<RemoteFileMeta[]> {
    return Array.from(this.files.values()).map((v) => ({ ...v.meta }));
  }

  async downloadFile(remote: RemoteFileMeta): Promise<Uint8Array> {
    const item = this.files.get(remote.id);
    if (!item) throw new Error(`Remote ENOENT: ${remote.id}`);
    return new Uint8Array(item.data);
  }

  async uploadFile(
    vaultPath: string,
    data: Uint8Array,
    sha256: string,
    existingId?: string,
  ): Promise<RemoteFileMeta> {
    const id = existingId ?? `gdrive-${this.seq++}`;
    const meta: RemoteFileMeta = {
      id,
      path: normalizeVaultPath(vaultPath),
      sha256,
      size: data.length,
      modifiedTime: Date.now(),
    };
    this.files.set(id, { meta, data: new Uint8Array(data) });
    return meta;
  }

  async deleteFile(remote: RemoteFileMeta): Promise<void> {
    this.files.delete(remote.id);
  }
}

describe("@obs-companion/core utilities", () => {
  it("computes standard SHA-256 vectors", () => {
    assert.equal(
      sha256Text("hello world"),
      "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
    );
    assert.equal(
      sha256Text(""),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it("generates valid PKCE pair", () => {
    const pkce = createPkcePair();
    assert.ok(pkce.verifier.length >= 43);
    assert.ok(pkce.challenge.length >= 43);
    assert.notEqual(pkce.verifier, pkce.challenge);
  });

  it("normalizes vault paths and blocks path traversal", () => {
    assert.equal(normalizeVaultPath("Projects\\Notes//Idea.md"), "Projects/Notes/Idea.md");
    assert.throws(() => normalizeVaultPath("../secret.md"));
  });

  it("syncs inbox & conflicts while ignoring volatile local state", () => {
    assert.equal(shouldIgnoreFromSync(`${INBOX_DIR}/cap-1.json`), false);
    assert.equal(shouldIgnoreFromSync(`${CONFLICTS_DIR}/merge-1.json`), false);
    assert.equal(shouldIgnoreFromSync(`${BACKUPS_DIR}/2026/note.md.local`), true);
    assert.equal(shouldIgnoreFromSync(".obsidian/workspace.json"), true);
    assert.equal(shouldIgnoreFromSync(".obs-companion/sync-state.json"), true);
    assert.equal(shouldIgnoreFromSync(".obs-companion/omalauncher-state.json"), true);
    assert.equal(shouldIgnoreFromSync(".obs-companion/omalauncher-state (conflict desktop 2026-11-30T11-27-46).json"), true);
    assert.equal(shouldIgnoreFromSync("Notes/omalauncher-state.json"), false);
  });

  it("formats collapsed raw callout correctly", () => {
    const block = formatRawCallout("line 1\n\nline 2", {
      source: "voice",
      timestamp: "2026-11-29",
    });
    assert.equal(
      block,
      "> [!raw]- Raw input (voice, 2026-11-29)\n> line 1\n>\n> line 2",
    );
  });

  it("builds autopilot secretary and 3-way merge prompts", () => {
    const sec = buildSecretaryPrompt({
      request: {
        id: "cap-1",
        createdAt: "2026-11-29T20:00:00Z",
        source: "text",
        text: "Buy coffee and finish the plan",
        deviceId: "linux-pc",
      },
      customRules: "Place tasks in Tasks/",
    });
    assert.match(sec, /Work only as an Obsidian secretary/);
    assert.match(sec, /A request to implement, build, test, or run something is a note or task to record/);
    assert.match(sec, /A single capture can produce several short notes for distinct topics/);
    assert.match(sec, /keep shared project hubs as short indexes/);
    assert.match(sec, /Leave commentary and related-note cleanup for the review after the queue drains/);
    assert.match(sec, /one short example in the separate example field/);
    assert.match(sec, /Leave raw-input callouts, source links, and saving to the worker/);
    assert.match(sec, /Place tasks in Tasks\//);
    assert.match(sec, /Write each note in the language of the capture/);

    const secEn = buildSecretaryPrompt({
      request: {
        id: "cap-2",
        createdAt: "2026-11-29T20:00:00Z",
        source: "text",
        text: "Buy coffee and finish the plan",
        translateToEnglish: true,
        deviceId: "linux-pc",
      },
    });
    assert.match(secEn, /Write all structured note content, titles, tags, and questions in English/);
    assert.match(secEn, /Any transcript must stay verbatim in its original language/);

    const merge = buildMergePrompt({
      id: "m-1",
      filePath: "Tasks/Today.md",
      baseContent: "- [ ] A",
      localContent: "- [x] A\n- [ ] B",
      remoteContent: "- [ ] A\n- [ ] C",
    });
    assert.match(merge, /BASE/);
    assert.match(merge, /LOCAL/);
    assert.match(merge, /REMOTE/);
  });
});

describe("InboxQueue", () => {
  it("enqueues, lists, and cleans up captures with audio", async () => {
    const fs = new MemoryVaultFS();
    const queue = new InboxQueue(fs);

    const { item, jsonPath } = await queue.enqueueCapture({
      deviceId: "android-tablet",
      source: "voice",
      text: "Voice note",
      audioBytes: new Uint8Array([1, 2, 3, 4]),
      audioMimeType: "audio/ogg",
    });

    assert.ok(item.audioVaultPath?.endsWith(".ogg"));
    const pending = await queue.listPendingCaptures();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].item.id, item.id);

    await queue.removeCapture(jsonPath, item);
    assert.equal((await queue.listPendingCaptures()).length, 0);
    assert.equal(await fs.exists(item.audioVaultPath!), false);
  });
});

describe("SyncEngine 3-way sync & AI merge", () => {
  it("uploads, downloads, propagates deletes, and merges conflicts with backups", async () => {
    const storage = new MemoryStorageProvider();
    const pcFs = new MemoryVaultFS();
    const androidFs = new MemoryVaultFS();

    // 1. PC creates a note and syncs to Drive
    await pcFs.writeText("Projects/Plan.md", "# Plan\n- [ ] Task 1\n");
    const pcEngine = new SyncEngine({
      fs: pcFs,
      storage,
      deviceId: "pc",
      mergeResolver: async (req) => ({
        status: "merged",
        summary: "Merged PC and Android edits",
        mergedContent: `# Plan\n- [x] Task 1\n- [ ] Task from PC\n- [ ] Task from Android\n<!-- base:${Boolean(req.baseContent)} -->\n`,
      }),
    });

    const r1 = await pcEngine.sync();
    assert.deepEqual(r1.uploaded, ["Projects/Plan.md"]);

    // 2. Android downloads the note
    const androidEngine = new SyncEngine({
      fs: androidFs,
      storage,
      deviceId: "android",
      // Offline mode: no mergeResolver -> defers conflicts to Drive
    });
    const r2 = await androidEngine.sync();
    assert.deepEqual(r2.downloaded, ["Projects/Plan.md"]);
    assert.equal(await androidFs.readText("Projects/Plan.md"), "# Plan\n- [ ] Task 1\n");

    // 3. Both PC and Android edit Projects/Plan.md independently -> conflict!
    await pcFs.writeText("Projects/Plan.md", "# Plan\n- [x] Task 1\n- [ ] Task from PC\n");
    await androidFs.writeText("Projects/Plan.md", "# Plan\n- [ ] Task 1\n- [ ] Task from Android\n");

    // PC syncs first (clean upload)
    const r3 = await pcEngine.sync();
    assert.deepEqual(r3.uploaded, ["Projects/Plan.md"]);

    // Android syncs without local worker -> defers conflict package to Drive + saves local backups
    const r4 = await androidEngine.sync();
    assert.deepEqual(r4.deferredConflicts, ["Projects/Plan.md"]);
    const androidFiles = (await androidFs.listFiles()).map((f) => f.path);
    assert.ok(androidFiles.some((p) => p.startsWith(`${BACKUPS_DIR}/`) && p.endsWith(".local")));
    assert.ok(androidFiles.some((p) => p.startsWith(`${BACKUPS_DIR}/`) && p.endsWith(".remote")));
    assert.ok(androidFiles.some((p) => p.startsWith(`${CONFLICTS_DIR}/`) && p.endsWith(".json")));

    // 4. Online conflict directly on PC with mergeResolver -> auto-merges with 3-way base!
    await pcFs.writeText("Projects/Plan.md", "# Plan\n- [x] Task 1\n- [ ] PC v2\n");
    // Simulate remote update directly in storage
    const remoteEntry = (await storage.listFiles()).find((f) => f.path === "Projects/Plan.md")!;
    const remoteBytes = new TextEncoder().encode("# Plan\n- [x] Task 1\n- [ ] Remote v2\n");
    await storage.uploadFile(
      "Projects/Plan.md",
      remoteBytes,
      sha256Text("# Plan\n- [x] Task 1\n- [ ] Remote v2\n"),
      remoteEntry.id,
    );

    const r5 = await pcEngine.sync();
    assert.deepEqual(r5.merged, ["Projects/Plan.md"]);
    const mergedText = await pcFs.readText("Projects/Plan.md");
    assert.match(mergedText, /base:true/);
    assert.match(mergedText, /Task from Android/);
  });

  it("skips redundant downloads when remote only provides MD5 (rclone / DriveSync compatibility)", async () => {
    const fs = new MemoryVaultFS();
    await fs.writeText("Notes/Hello.md", "hello v1");
    let downloadCalls = 0;

    const md5Storage: StorageProvider = {
      name: "rclone-mock",
      async ensureInitialized() {},
      async listFiles() {
        return [
          {
            id: "Notes/Hello.md",
            path: "Notes/Hello.md",
            md5: "abc123md5",
            size: 8,
            modifiedTime: 1000,
          },
        ];
      },
      async downloadFile() {
        downloadCalls++;
        return new TextEncoder().encode("hello v1");
      },
      async uploadFile(vaultPath, data, sha256) {
        return {
          id: vaultPath,
          path: vaultPath,
          sha256,
          md5: "abc123md5",
          size: data.length,
          modifiedTime: 1000,
        };
      },
      async deleteFile() {},
    };

    const engine = new SyncEngine({ fs, storage: md5Storage, deviceId: "linux" });
    await engine.sync(); // First sync establishes baseline (1 download because remote had no sha256)
    const firstDownloads = downloadCalls;
    await engine.sync(); // Second sync sees unchanged MD5 -> 0 downloads!
    assert.equal(downloadCalls, firstDownloads);
  });
});
