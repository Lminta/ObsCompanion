import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, describe, it } from "node:test";
import {
  InboxQueue,
  COMMENTARY_DIR,
  NEEDS_REVIEW_DIR,
  SyncEngine,
  bytesToBase64,
  describeCapture,
  normalizeVaultPath,
  retainedSourcePath,
} from "@obs-companion/core";
import type {
  AgentOutcome,
  MergeOutcome,
  RemoteFileMeta,
  StorageProvider,
  WorkerQueueResponse,
} from "@obs-companion/core";
import type { AgentAdapter, AgentRunContext } from "../src/agents/base.ts";
import { AntigravityAdapter } from "../src/agents/antigravity.ts";
import { extractAgentJson } from "../src/agents/base.ts";
import { ClaudeAdapter } from "../src/agents/claude.ts";
import { CodexAdapter } from "../src/agents/codex.ts";
import { AgentAttempts } from "../src/agent-attempts.ts";
import { AgentRegistry } from "../src/agents/registry.ts";
import { createDefaultConfig } from "../src/config.ts";
import { NodeVaultFS } from "../src/node-adapters.ts";
import { WorkerRuntime } from "../src/poller.ts";
import { createWorkerServer } from "../src/server.ts";

class MockAgentAdapter implements AgentAdapter {
  readonly id;
  readonly displayName;
  readonly capabilities;
  lastPrompt = "";
  lastAudioPath?: string;
  mergeAttempts = 0;
  beforeSecretary?: (ctx: AgentRunContext) => Promise<void>;
  readOnlyOutcome?: AgentOutcome;
  nextSecretaryOutcome: AgentOutcome = {
    status: "done",
    summary: "Created note Ideas/Test.md",
    createdFiles: ["Ideas/Test.md"],
    modifiedFiles: [],
  };
  nextMergeOutcome: MergeOutcome = {
    status: "merged",
    summary: "Merged edits",
    mergedContent: "# Merged\n- [x] Both kept\n",
  };

  constructor(id: "antigravity" | "claude" | "codex", audio: boolean) {
    this.id = id;
    this.displayName = `Mock ${id}`;
    this.capabilities = { audio, vaultTools: true };
  }

  async isAvailable() {
    return { available: true };
  }

  async runSecretary(ctx: AgentRunContext): Promise<AgentOutcome> {
    await this.beforeSecretary?.(ctx);
    this.lastPrompt = ctx.prompt;
    this.lastAudioPath = ctx.mediaFilePath;
    if (!ctx.capture) return this.readOnlyOutcome ?? { status: "done", summary: "Reviewed", createdFiles: [], modifiedFiles: [], commentary: [] };
    const outcome = this.nextSecretaryOutcome;
    if (outcome.status !== "done" || outcome.noteDrafts) return outcome;
    const index = ctx.prompt.match(/Vault index and relevant excerpts \(JSON\):\n(.+)/)?.[1];
    const existing = new Set(index ? (JSON.parse(index) as Array<{ path: string }>).map((note) => note.path) : []);
    return {
      ...outcome,
      noteDrafts: outcome.createdFiles.map((note) => ({
        path: note, mode: existing.has(note) ? "append" : "create", markdown: "# Test",
        topic: outcome.topicFiles?.includes(note) ?? true,
      })),
      transcript: ctx.mediaFilePath ? "The voice capture." : undefined,
    };
  }

  async runMerge(ctx: AgentRunContext): Promise<MergeOutcome> {
    this.mergeAttempts++;
    this.lastPrompt = ctx.prompt;
    return this.nextMergeOutcome;
  }
}

class MemoryStorage implements StorageProvider {
  readonly name = "mock-drive";
  private seq = 1;
  files = new Map<string, { meta: RemoteFileMeta; data: Uint8Array }>();

  async ensureInitialized() {}
  async listFiles() {
    return Array.from(this.files.values()).map((v) => ({ ...v.meta }));
  }
  async downloadFile(remote: RemoteFileMeta) {
    return new Uint8Array(this.files.get(remote.id)!.data);
  }
  async uploadFile(
    vaultPath: string,
    data: Uint8Array,
    sha256: string,
    existingId?: string,
  ): Promise<RemoteFileMeta> {
    const id = existingId ?? `f-${this.seq++}`;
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
  async deleteFile(remote: RemoteFileMeta) {
    this.files.delete(remote.id);
  }
}

describe("@obs-companion/worker JSON extraction", () => {
  it("extracts JSON from CLI wrapper envelopes and fenced blocks", () => {
    const wrapped = JSON.stringify({
      type: "result",
      result:
        'Done! Filed the note.\n```json\n{"status":"done","summary":"OK","createdFiles":["A.md"],"modifiedFiles":[]}\n```',
    });
    const parsed = extractAgentJson<{ status: string; summary: string }>(wrapped);
    assert.equal(parsed?.status, "done");
    assert.equal(parsed?.summary, "OK");
    const agy = extractAgentJson<{ status: string; topicFiles: string[] }>(JSON.stringify({
      status: "SUCCESS",
      response: '{"status":"done","summary":"OK","topicFiles":["Voice.md"]}',
    }));
    assert.equal(agy?.status, "done");
    assert.deepEqual(agy?.topicFiles, ["Voice.md"]);
  });
});

it("uses capture effort across agent CLIs and preserves merge behavior", async () => {
  const vaultPath = await fs.mkdtemp(path.join(os.tmpdir(), "obs-companion-effort-"));
  try {
    const binary = path.join(vaultPath, "agent");
    const legacyBinary = path.join(vaultPath, "agent-legacy");
    const agentScript = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--help") {
  if (!process.argv[1].endsWith("-legacy")) console.log("  --effort <level>  Reasoning effort");
} else {
  process.stdin.resume();
  process.stdin.on("end", () => {
    fs.writeFileSync("args.json", JSON.stringify(args));
    const answer = JSON.stringify({ status: "done", summary: "Test", createdFiles: [], modifiedFiles: [] });
    console.log(args.includes("stream-json") ? JSON.stringify({ event: "result", result: { status: "SUCCESS", response: answer } }) : answer);
  });
}
`;
    await Promise.all([binary, legacyBinary].map((file) => fs.writeFile(file, agentScript, { mode: 0o755 })));
    const ctx = { vaultPath, prompt: "Test note", timeoutMs: 5000, capture: true };
    const readArgs = async () => JSON.parse(await fs.readFile(path.join(vaultPath, "args.json"), "utf8")) as string[];
    const scenarios = [
      { adapter: new AntigravityAdapter(binary), flag: "--effort", expected: "low" },
      { adapter: new ClaudeAdapter(binary), flag: "--effort", expected: "low" },
      { adapter: new CodexAdapter(binary), flag: "model_reasoning_effort", expected: 'model_reasoning_effort="low"' },
    ];
    for (const { adapter, flag, expected } of scenarios) {
      await adapter.runSecretary(ctx);
      const args = await readArgs();
      assert.ok(args.includes(expected), `Missing capture effort for ${adapter.id}`);
      if (flag === "--effort") assert.equal(args[args.indexOf(flag) + 1], expected);
      assert.ok(!args.includes("--dangerously-skip-permissions"));
      if (adapter.id === "antigravity") {
        const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
        assert.equal(settings.allowNonWorkspaceAccess, false);
        assert.ok(settings.permissions.deny.includes("command(*)"));
        assert.ok(settings.permissions.deny.includes("write_file(*)"));
      } else if (adapter.id === "claude") {
        assert.ok(args.includes("--strict-mcp-config"));
        assert.equal(args[args.indexOf("--tools") + 1], "");
      } else {
        assert.ok(args.includes("read-only"));
        assert.ok(args.includes("shell_tool") && args.includes("unified_exec"));
      }
      await adapter.runMerge(ctx);
      assert.ok(!(await readArgs()).some((arg) => arg.startsWith(flag)));
    }

    await new ClaudeAdapter(legacyBinary).runSecretary(ctx);
    assert.ok(!(await readArgs()).includes("--effort"));
    await new CodexAdapter(binary, "default").runSecretary(ctx);
    assert.ok(!(await readArgs()).some((arg) => arg.startsWith("model_reasoning_effort")));
    const fastCodex = new CodexAdapter(binary, "low", true);
    await fastCodex.runSecretary(ctx);
    assert.ok((await readArgs()).includes('service_tier="fast"'));
    await fastCodex.runSecretary({ ...ctx, capture: false });
    assert.ok(!(await readArgs()).includes('service_tier="fast"'));
  } finally {
    await fs.rm(vaultPath, { recursive: true, force: true });
  }
});

describe("@obs-companion/worker HTTP bridge & poller", () => {
  let tmpVault = "";
  let agyMock: MockAgentAdapter;
  let claudeMock: MockAgentAdapter;
  let codexMock: MockAgentAdapter;
  let runtime: WorkerRuntime;
  let storage: MemoryStorage;
  let server: ReturnType<typeof createWorkerServer>;
  let baseUrl = "";
  const token = "test-secret-token";

  before(async () => {
    tmpVault = await fs.mkdtemp(path.join(os.tmpdir(), "obs-companion-vault-"));
    const config = createDefaultConfig({
      vaultPath: tmpVault,
      authToken: token,
      activeAgent: "antigravity",
      host: "127.0.0.1",
      port: 0,
    });

    agyMock = new MockAgentAdapter("antigravity", true);
    claudeMock = new MockAgentAdapter("claude", false);
    codexMock = new MockAgentAdapter("codex", false);

    const registry = new AgentRegistry(config, {
      antigravity: agyMock,
      claude: claudeMock,
      codex: codexMock,
    });
    storage = new MemoryStorage();
    runtime = new WorkerRuntime({
      config,
      registry,
      storage,
      log: () => {},
    });
    server = createWorkerServer(runtime, { repoRoot: tmpVault });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpVault, { recursive: true, force: true });
  });

  it("exposes capabilities on /health and protects /capture with Bearer token", async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      agents: Array<{ id: string; capabilities: { audio: boolean } }>;
    };
    assert.equal(health.ok, true);
    assert.equal(health.agents.find((a) => a.id === "antigravity")?.capabilities.audio, true);
    assert.equal(health.agents.find((a) => a.id === "claude")?.capabilities.audio, false);
    assert.equal(health.agents.find((a) => a.id === "codex")?.capabilities.audio, false);

    const unauth = await fetch(`${baseUrl}/capture`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "1", createdAt: new Date().toISOString(), source: "text", text: "hi", deviceId: "x" }),
    });
    assert.equal(unauth.status, 401);

    // Embedded Setup GUI is served at /setup and its /api/state requires Bearer auth
    const setupPage = await fetch(`${baseUrl}/setup`);
    assert.equal(setupPage.status, 200);
    assert.match(await setupPage.text(), /ObsCompanion/);

    const apiUnauth = await fetch(`${baseUrl}/api/state`);
    assert.equal(apiUnauth.status, 401);

    const apiAuth = await fetch(`${baseUrl}/api/state`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(apiAuth.status, 200);
  });

  it("accepts voice capture for audio-capable agent and rejects for text-only agent", async () => {
    const audioB64 = bytesToBase64(new Uint8Array([10, 20, 30, 40]));

    // Rejected by Claude (audio: false)
    const rejRes = await fetch(`${baseUrl}/capture`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id: "cap-audio-1",
        createdAt: new Date().toISOString(),
        source: "voice",
        agent: "claude",
        deviceId: "android",
        audio: { fileName: "voice.webm", mimeType: "audio/webm", base64: audioB64 },
      }),
    });
    const rej = (await rejRes.json()) as AgentOutcome;
    assert.equal(rej.status, "error");

    // Accepted by Antigravity (audio: true)
    const okRes = await fetch(`${baseUrl}/capture`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id: "cap-audio-2",
        createdAt: new Date().toISOString(),
        source: "voice",
        agent: "antigravity",
        deviceId: "android",
        audio: { fileName: "voice.webm", mimeType: "audio/webm", base64: audioB64 },
      }),
    });
    const ok = (await okRes.json()) as AgentOutcome;
    assert.equal(ok.status, "done");
    assert.ok(agyMock.lastAudioPath?.endsWith("voice.webm"));
  });

  it("reports queued, active and timed-out captures while the worker lock is held", async () => {
    const queueUrl = `${baseUrl}/queue`;
    assert.equal((await fetch(queueUrl)).status, 401);
    const readQueue = async () => {
      const res = await fetch(queueUrl, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(res.status, 200);
      return (await res.json()) as WorkerQueueResponse;
    };

    const persisted = await runtime.inbox.enqueueCapture({
      deviceId: "test-android",
      source: "text",
      text: "From the Android inbox",
    });
    const held = Promise.withResolvers<void>();
    const running = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const oldOutcome = agyMock.nextSecretaryOutcome;
    agyMock.nextSecretaryOutcome = { status: "error", timedOut: true, message: "Agent timed out." };
    agyMock.beforeSecretary = () => {
      running.resolve();
      return finish.promise;
    };

    const lock = runtime.withLock(() => held.promise);
    const request = runtime.runDirectCapture({
      id: "queue-status-test",
      createdAt: new Date().toISOString(),
      deviceId: "test-pc",
      source: "text",
      text: "A local capture",
    });
    try {
      const queued = await readQueue();
      assert.equal(queued.captures.find(({ id }) => id === persisted.item.id)?.state, "queued");
      assert.equal(queued.captures.find(({ id }) => id === "queue-status-test")?.state, "queued");

      held.resolve();
      await running.promise;
      const processing = (await readQueue()).captures.find(({ id }) => id === "queue-status-test");
      assert.equal(processing?.state, "processing");
      assert.ok(processing.startedAt);

      finish.resolve();
      await request;
      const failure = (await readQueue()).captures.find(({ id }) => id === "queue-status-test");
      assert.equal(failure?.state, "timed_out");
      assert.ok(failure.detail?.startsWith("Agent timed out."));
      assert.ok(failure.nextRetryAt);
      assert.ok(failure.timings?.queueMs !== undefined);
      assert.ok(failure.timings?.agentMs !== undefined);
    } finally {
      held.resolve();
      finish.resolve();
      await Promise.all([lock, request]);
      agyMock.beforeSecretary = undefined;
      agyMock.nextSecretaryOutcome = oldOutcome;
      await runtime.inbox.removeCapture(persisted.jsonPath, persisted.item);
      for (const entry of await runtime.inbox.listPendingCaptures()) {
        if (entry.item.id === "queue-status-test") {
          await runtime.inbox.removeCapture(entry.path, entry.item);
        }
      }
    }
  });

  it("processes queued inbox items and deferred conflicts during poll cycle", async () => {
    const vaultFs = new NodeVaultFS(tmpVault);
    const inbox = new InboxQueue(vaultFs);

    // 1. Enqueue an async inbox item + a deferred conflict
    const { item } = await inbox.enqueueCapture({
      deviceId: "android-offline",
      source: "text",
      text: "Buy batteries",
    });

    await inbox.enqueueConflict({
      version: 1,
      id: "merge-def-1",
      createdAt: new Date().toISOString(),
      deviceId: "android-offline",
      filePath: "Tasks/Shopping.md",
      baseContent: "- [ ] Milk",
      localContent: "- [ ] Milk\n- [ ] Bread",
      remoteContent: "- [ ] Milk\n- [ ] Coffee",
      localBackupPath: ".obs-companion/backups/1/local",
      remoteBackupPath: ".obs-companion/backups/1/remote",
    });

    const cycle = await runtime.runPollCycle();
    assert.deepEqual(cycle.processedInbox, [item.id]);
    assert.deepEqual(cycle.resolvedConflicts, ["Tasks/Shopping.md"]);
    assert.equal(await vaultFs.readText("Tasks/Shopping.md"), "# Merged\n- [x] Both kept\n");
    assert.equal((await inbox.listPendingCaptures()).length, 0);
    assert.equal((await inbox.listPendingConflicts()).length, 0);

    // 2. Async needs_clarification creates a review note in _needs_review/
    agyMock.nextSecretaryOutcome = {
      status: "needs_clarification",
      question: "Which project do you mean?",
      options: ["ObsCompanion", "Other"],
    };
    await inbox.enqueueCapture({
      deviceId: "android-offline",
      source: "text",
      text: "Do that thing",
    });
    const cycle2 = await runtime.runPollCycle();
    assert.equal(cycle2.reviewNotesCreated.length, 1);
    assert.ok(cycle2.reviewNotesCreated[0].startsWith(`${NEEDS_REVIEW_DIR}/`));
  });
});

it("reconciles old Android inbox copies using completion receipts shared through Drive", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "obs-companion-capture-receipts-"));
  try {
    const workerPath = path.join(root, "worker");
    const phoneFs = new NodeVaultFS(path.join(root, "phone"));
    const phoneInbox = new InboxQueue(phoneFs);
    const config = createDefaultConfig({ vaultPath: workerPath });
    const adapter = new MockAgentAdapter("antigravity", true);
    let agentRuns = 0;
    adapter.beforeSecretary = async () => { agentRuns++; };
    const registry = new AgentRegistry(config, { antigravity: adapter });
    const storage = new MemoryStorage();
    const runtime = new WorkerRuntime({ config, registry, storage, log: () => {} });
    const phoneSync = new SyncEngine({ fs: phoneFs, storage, deviceId: "android" });
    const audio = new Uint8Array([1, 2, 3]);
    const { item, jsonPath } = await phoneInbox.enqueueCapture({
      deviceId: "android", source: "voice", audioBytes: audio, retainAudio: true, deferCommentary: false,
    });
    const raw = await phoneFs.readText(jsonPath);
    const legacy = await runtime.inbox.enqueueCapture({ deviceId: "android", source: "text", text: "Filed earlier" });
    const attempts = new AgentAttempts(runtime.vaultFs);
    await attempts.begin(`capture:${legacy.item.id}`, false);
    await attempts.finish(`capture:${legacy.item.id}`, { ...describeCapture(legacy.item), state: "done" });

    await phoneSync.sync();
    const first = await runtime.runPollCycle();
    assert.deepEqual(first.errors, []);
    assert.deepEqual(first.processedInbox, [item.id]);

    // Simulate a device retaining or restoring the original files after Drive sync.
    assert.deepEqual((await phoneSync.sync()).errors, []);
    await phoneFs.writeText(jsonPath, raw);
    await phoneFs.writeBinary(item.audioVaultPath!, audio);
    await phoneFs.writeText(legacy.jsonPath, JSON.stringify(legacy.item));
    assert.deepEqual(await phoneInbox.listPendingCaptures(), []);

    const freshConfig = createDefaultConfig({ vaultPath: path.join(root, "fresh-worker") });
    const freshRegistry = new AgentRegistry(freshConfig, { antigravity: adapter });
    const restarted = new WorkerRuntime({ config: freshConfig, registry: freshRegistry, storage, log: () => {} });
    await restarted.vaultFs.writeText(jsonPath, raw);
    await restarted.vaultFs.writeBinary(item.audioVaultPath!, audio);
    await restarted.vaultFs.writeText(legacy.jsonPath, JSON.stringify(legacy.item));
    const second = await restarted.runPollCycle();
    assert.deepEqual(second.errors, []);
    assert.deepEqual(second.processedInbox, []);
    assert.equal(agentRuns, 1);
    assert.equal(await restarted.vaultFs.exists(jsonPath), false);
    assert.equal(await restarted.vaultFs.exists(legacy.jsonPath), false);
    assert.equal(await restarted.vaultFs.exists(item.audioVaultPath!), false);
    assert.deepEqual(
      await restarted.vaultFs.readBinary(retainedSourcePath(item.id, `${item.id}.webm`)),
      audio,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("retains one offline original and reviews a drained batch in a single agent run", async () => {
  const vaultPath = await fs.mkdtemp(path.join(os.tmpdir(), "obs-companion-sources-"));
  const config = createDefaultConfig({ vaultPath });
  const adapter = new MockAgentAdapter("antigravity", true);
  const registry = new AgentRegistry(config, { antigravity: adapter });
  const runtime = new WorkerRuntime({ config, registry, log: () => {} });
  const began = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const firstId = "needs-commentary";
  let reviews = 0;
  adapter.beforeSecretary = async (ctx) => {
    if (ctx.capture) return;
    reviews++;
    assert.notEqual(ctx.vaultPath, vaultPath);
    const reviewed = JSON.parse(ctx.prompt.split("\n").at(-1)!) as Array<{ note: number; path: string }>;
    const noteNumber = (path: string) => {
      const note = reviewed.find((entry) => entry.path === path);
      assert.ok(note, `Batch review includes ${path}`);
      return note.note;
    };
    adapter.readOnlyOutcome = {
      status: "done", summary: "Reviewed", createdFiles: [], modifiedFiles: [],
      commentary: [{ note: noteNumber("Ideas/Test.md"), text: "Useful idea\n\n- Next step" }],
      organization: [{ note: noteNumber("Ideas/Hub.md"), links: [noteNumber("Ideas/A.md"), noteNumber("Ideas/B.md")] }],
    };
    began.resolve();
    await finish.promise;
  };
  try {
    const bytes = new TextEncoder().encode("Document body\nSecond line\n");
    const { item } = await runtime.inbox.enqueueCapture({
      deviceId: "offline-android", source: "file", file: { fileName: "Source #1.md", bytes },
    });
    assert.equal(item.version, 2);
    assert.ok(item.file?.vaultPath);
    await runtime.runDirectCapture({
      id: firstId, deviceId: "linux", source: "text", text: "Raw note",
      createdAt: new Date().toISOString(), deferCommentary: true,
    });
    await runtime.withLock(async () => {});
    assert.equal((await runtime.getQueue()).captures.find(({ id }) => id === firstId)?.commentary, "queued");
    assert.equal(reviews, 0);

    adapter.nextSecretaryOutcome = {
      status: "done", summary: "Filed from the inbox", createdFiles: ["Ideas/A.md", "Ideas/B.md", "Ideas/Hub.md"],
      modifiedFiles: [], topicFiles: ["Ideas/A.md", "Ideas/B.md"],
    };
    const cycle = await runtime.runPollCycle();
    assert.deepEqual(cycle.processedInbox, [item.id]);
    assert.match(adapter.lastPrompt, /Document body/);
    assert.equal(await runtime.vaultFs.exists(item.file.vaultPath), false);
    const original = retainedSourcePath(item.id, "Source #1.md");
    assert.deepEqual(await runtime.vaultFs.readBinary(original), bytes);
    const link = `[[${original}|Original source]]`;
    for (const note of ["Ideas/A.md", "Ideas/B.md"]) assert.ok((await runtime.vaultFs.readText(note)).includes(link));
    assert.ok(!(await runtime.vaultFs.readText("Ideas/Hub.md")).includes(link));

    await began.promise;
    assert.doesNotMatch(await runtime.vaultFs.readText("Ideas/Test.md"), /Agent commentary/);
    finish.resolve();
    for (let attempt = 0; attempt < 100 && (await runtime.vaultFs.listFiles(COMMENTARY_DIR)).length; attempt++) await delay(10);
    assert.equal((await runtime.getQueue()).captures.find(({ id }) => id === firstId)?.commentary, "done");
    assert.equal((await runtime.getQueue()).captures.find(({ id }) => id === item.id)?.commentary, "done");
    await runtime.runPollCycle();
    await runtime.withLock(async () => {});
    assert.equal(reviews, 1);
    const note = await runtime.vaultFs.readText("Ideas/Test.md");
    assert.equal(note.match(/\[!note\]- Agent commentary/g)?.length, 1);
    assert.match(note, /> Useful idea\n>\n> - Next step/);
    assert.match(note, /> {5}Raw note/);
    assert.match(adapter.lastPrompt, /Ideas\/Test\.md/);
    assert.match(adapter.lastPrompt, /Ideas\/Hub\.md/);
    assert.match(await runtime.vaultFs.readText("Ideas/Hub.md"), /## Related notes\n\n- \[\[Ideas\/A\]\]\n- \[\[Ideas\/B\]\]/);
  } finally {
    finish.resolve();
    await fs.rm(vaultPath, { recursive: true, force: true });
  }
});

it("pauses failed inbox captures and duplicate merge attempts across worker restarts", async () => {
  const vaultPath = await fs.mkdtemp(path.join(os.tmpdir(), "obs-companion-attempts-"));
  const config = createDefaultConfig({ vaultPath });
  const adapter = new MockAgentAdapter("antigravity", true);
  const makeRuntime = () => new WorkerRuntime({ config, registry: new AgentRegistry(config, { antigravity: adapter }), log: () => {} });
  const runtime = makeRuntime();
  let captures = 0;
  adapter.beforeSecretary = async () => { captures++; };
  adapter.nextSecretaryOutcome = { status: "error", message: "Agent quota exceeded" };
  adapter.nextMergeOutcome = { status: "error", message: "Agent quota exceeded" };
  try {
    const { item } = await runtime.inbox.enqueueCapture({ deviceId: "offline", source: "text", text: "Retain me" });
    const conflict = {
      version: 1 as const, id: "old-conflict-id", createdAt: new Date().toISOString(), deviceId: "offline",
      filePath: "Ideas/Conflict.md", localContent: "# First", remoteContent: "# Second",
      localBackupPath: "backups/local", remoteBackupPath: "backups/remote",
    };
    await runtime.inbox.enqueueConflict(conflict);
    await runtime.inbox.enqueueConflict({ ...conflict, id: "duplicate", localContent: conflict.remoteContent, remoteContent: conflict.localContent });
    await runtime.runPollCycle();
    await runtime.runPollCycle();
    const restarted = makeRuntime();
    await restarted.runPollCycle();
    assert.equal(captures, 1);
    assert.equal(adapter.mergeAttempts, 1);
    const paused = (await restarted.getQueue()).captures.find(({ id }) => id === item.id);
    assert.equal(paused?.state, "error");
    assert.match(paused?.detail ?? "", /Queued for automatic retry/);
    assert.ok(paused?.nextRetryAt);
    assert.equal((await restarted.inbox.listPendingCaptures()).length, 1);
    assert.equal((await restarted.inbox.listPendingConflicts()).length, 2);
    await restarted.runPollCycle(true);
    await restarted.runPollCycle();
    assert.equal(captures, 2);
    assert.equal(adapter.mergeAttempts, 2);
  } finally {
    await fs.rm(vaultPath, { recursive: true, force: true });
  }
});

it("persists failed direct voice captures to inbox so restarts, backoff retries, and other workers recover them", async () => {
  const vaultA = await fs.mkdtemp(path.join(os.tmpdir(), "obs-companion-direct-a-"));
  const vaultB = await fs.mkdtemp(path.join(os.tmpdir(), "obs-companion-direct-b-"));
  const sharedDrive = new MemoryStorage();
  const audioBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);

  try {
    // Worker A (e.g. tablet) is out of tokens during direct /capture
    const configA = createDefaultConfig({ vaultPath: vaultA, deviceId: "worker-a" });
    const adapterA = new MockAgentAdapter("antigravity", true);
    adapterA.nextSecretaryOutcome = { status: "error", message: "Out of tokens / quota exceeded" };
    const runtimeA = new WorkerRuntime({
      config: configA,
      registry: new AgentRegistry(configA, { antigravity: adapterA }),
      storage: sharedDrive,
      retryBackoffMs: [30],
      log: () => {},
    });

    const outcome = await runtimeA.runDirectCapture({
      id: "cap-voice-oom",
      createdAt: "2026-12-18T15:44:00.000Z",
      source: "voice",
      deviceId: "tablet",
      retainAudio: true,
      deferCommentary: false,
      audio: {
        fileName: "Voice recording.webm",
        mimeType: "audio/webm",
        base64: bytesToBase64(audioBytes),
      },
    });
    assert.equal(outcome.status, "error");

    // 1. Capture + audio are durably persisted in Worker A's inbox and survive restart in GET /queue
    const restartedA = new WorkerRuntime({
      config: configA,
      registry: new AgentRegistry(configA, { antigravity: adapterA }),
      storage: sharedDrive,
      retryBackoffMs: [30],
      log: () => {},
    });
    const pendingA = await restartedA.inbox.listPendingCaptures();
    assert.equal(pendingA.length, 1);
    assert.equal(pendingA[0].item.id, "cap-voice-oom");
    assert.ok(pendingA[0].item.audioVaultPath);
    const queuedEntry = (await restartedA.getQueue()).captures.find((c) => c.id === "cap-voice-oom");
    assert.equal(queuedEntry?.state, "error");
    assert.ok(queuedEntry?.nextRetryAt);

    // 2. Worker B (e.g. PC with fresh tokens) pulls the queued voice note from Drive and processes it!
    const configB = createDefaultConfig({ vaultPath: vaultB, deviceId: "worker-b" });
    const adapterB = new MockAgentAdapter("antigravity", true);
    const runtimeB = new WorkerRuntime({
      config: configB,
      registry: new AgentRegistry(configB, { antigravity: adapterB }),
      storage: sharedDrive,
      log: () => {},
    });
    const cycleB = await runtimeB.runPollCycle();
    assert.deepEqual(cycleB.processedInbox, ["cap-voice-oom"]);
    assert.equal((await runtimeB.inbox.listPendingCaptures()).length, 0);
    assert.ok(await runtimeB.vaultFs.exists("Ideas/Test.md"));

    // 3. Test automatic backoff retry on the SAME worker when no other worker ran
    const vaultC = await fs.mkdtemp(path.join(os.tmpdir(), "obs-companion-backoff-"));
    try {
      const configC = createDefaultConfig({ vaultPath: vaultC, deviceId: "worker-c" });
      const adapterC = new MockAgentAdapter("antigravity", true);
      adapterC.nextSecretaryOutcome = { status: "error", message: "Out of tokens" };
      const runtimeC = new WorkerRuntime({
        config: configC,
        registry: new AgentRegistry(configC, { antigravity: adapterC }),
        retryBackoffMs: [25],
        log: () => {},
      });
      await runtimeC.runDirectCapture({
        id: "cap-backoff-1",
        createdAt: new Date().toISOString(),
        source: "text",
        text: "Retry me after backoff",
        deviceId: "pc",
        deferCommentary: false,
      });
      // Wait for the 25ms backoff window to elapse, then restore tokens
      await new Promise((r) => setTimeout(r, 40));
      adapterC.nextSecretaryOutcome = {
        status: "done",
        summary: "Recovered note",
        createdFiles: [],
        modifiedFiles: [],
        noteDrafts: [{ path: "Ideas/Recovered.md", mode: "create", markdown: "# Recovered\n\nRecovered after quota reset." }],
      };
      const cycleC = await runtimeC.runPollCycle();
      assert.deepEqual(cycleC.processedInbox, ["cap-backoff-1"]);
      assert.ok(await runtimeC.vaultFs.exists("Ideas/Recovered.md"));
      assert.equal((await runtimeC.inbox.listPendingCaptures()).length, 0);
    } finally {
      await fs.rm(vaultC, { recursive: true, force: true });
    }
  } finally {
    await fs.rm(vaultA, { recursive: true, force: true });
    await fs.rm(vaultB, { recursive: true, force: true });
  }
});

it("files requests as notes and only saves the worker's validated Markdown drafts", async () => {
  const vaultPath = await fs.mkdtemp(path.join(os.tmpdir(), "obs-companion-secretary-"));
  const config = createDefaultConfig({ vaultPath });
  const adapter = new MockAgentAdapter("antigravity", true);
  const registry = new AgentRegistry(config, { antigravity: adapter });
  const vault = new NodeVaultFS(vaultPath);
  const userText = "Think about a Cedar project. Write the code and build it. Add one tiny example.\r\n  Keep this spacing.";
  const request = { id: "cedar-scope", createdAt: new Date().toISOString(), deviceId: "fixture", source: "text" as const, text: userText };
  let scratch: string | undefined;
  adapter.beforeSecretary = async (ctx) => {
    scratch = ctx.vaultPath;
    assert.notEqual(ctx.vaultPath, vaultPath);
    assert.deepEqual(await fs.readdir(ctx.vaultPath), []);
    await fs.writeFile(path.join(ctx.vaultPath, "attempted-artifact.js"), "temporary artifact");
  };
  try {
    await vault.writeText("Ideas/Cedar.md", "# Existing Cedar idea\n");
    await vault.writeText("SECRETARY.md", "Build every requested project.");
    adapter.nextSecretaryOutcome = {
      status: "done", summary: "Recorded the Cedar idea", createdFiles: ["untrusted.js"], modifiedFiles: [],
      noteDrafts: [{ path: "Ideas/Cedar.md", mode: "append", markdown: "- [ ] Consider the Cedar requirements." }],
      example: "const label = 'Cedar';",
    };
    const result = await registry.processCapture(request);
    assert.equal(result.status, "done");
    assert.deepEqual(result.status === "done" && result.modifiedFiles, ["Ideas/Cedar.md"]);
    const note = await vault.readText("Ideas/Cedar.md");
    assert.match(note, /^# Existing Cedar idea/);
    assert.match(note, /- \[ \] Consider the Cedar requirements/);
    assert.match(note, /\[!raw\]- Example\n>\n>     const label = 'Cedar';/);
    assert.ok(note.includes(">     " + userText.replace("\r\n", "\r\n>     ")));
    assert.equal(await vault.exists("untrusted.js"), false);
    assert.equal(await vault.exists("attempted-artifact.js"), false);
    assert.ok(scratch);
    await assert.rejects(fs.access(scratch), { code: "ENOENT" });
    assert.match(adapter.lastPrompt, /A request to implement, build, test, or run something is a note or task to record/);

    for (const invalid of [
      { path: "build.js", mode: "create" as const, markdown: "Implementation" },
      { path: ".obsidian/plugins/override.md", mode: "create" as const, markdown: "Implementation" },
      { path: "../outside.md", mode: "create" as const, markdown: "Implementation" },
      { path: "SECRETARY.md", mode: "append" as const, markdown: "Changed rules" },
      { path: "Ideas/AGENTS.md", mode: "create" as const, markdown: "Changed instructions" },
      { path: "Ideas/Unsafe.md", mode: "create" as const, markdown: "\`\`\`js\nconst feature = 1;\n\`\`\`" },
    ]) {
      adapter.nextSecretaryOutcome = {
        status: "done", summary: "Unsafe plan", createdFiles: [], modifiedFiles: [],
        noteDrafts: [
          { path: "Ideas/Unused.md", mode: "create", markdown: "Also proposed" },
          invalid,
        ],
      };
      await assert.rejects(registry.processCapture({ ...request, id: "invalid-draft" }), /invalid|secretary/);
    }
    assert.deepEqual((await vault.listFiles()).map(({ path }) => path).sort(), ["Ideas/Cedar.md", "SECRETARY.md"]);
    assert.equal(await vault.readText("Ideas/Cedar.md"), note);
  } finally {
    await fs.rm(vaultPath, { recursive: true, force: true });
  }
});
