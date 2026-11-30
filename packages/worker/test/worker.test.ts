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
  bytesToBase64,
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
    this.lastAudioPath = ctx.audioFilePath;
    if (ctx.readOnly && this.readOnlyOutcome) return this.readOnlyOutcome;
    if (this.nextSecretaryOutcome.status === "done") {
      for (const note of this.nextSecretaryOutcome.createdFiles) {
        const target = path.join(ctx.vaultPath, note);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, "# Test\n\n> [!raw]- Raw input\n> Raw note\n", "utf8");
      }
    }
    return this.nextSecretaryOutcome;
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
    console.log(JSON.stringify({ status: "done", summary: "Test", createdFiles: [], modifiedFiles: [] }));
  });
}
`;
    await Promise.all([binary, legacyBinary].map((file) => fs.writeFile(file, agentScript, { mode: 0o755 })));
    const ctx = { vaultPath, prompt: "Test note", timeoutMs: 5000 };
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
    await fastCodex.runSecretary({ ...ctx, readOnly: true });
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
      assert.equal(failure.detail, "Agent timed out.");
      assert.ok(failure.timings?.queueMs !== undefined);
      assert.ok(failure.timings?.agentMs !== undefined);
    } finally {
      held.resolve();
      finish.resolve();
      await Promise.all([lock, request]);
      agyMock.beforeSecretary = undefined;
      agyMock.nextSecretaryOutcome = oldOutcome;
      await runtime.inbox.removeCapture(persisted.jsonPath, persisted.item);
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
    if (!ctx.readOnly) return;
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
    assert.match(note, /> Raw note/);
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
    assert.match(paused?.detail ?? "", /Automatic retries paused/);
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
