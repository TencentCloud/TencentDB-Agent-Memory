import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmbeddedAgentRuntimeLike } from "./clean-context-runner.js";

type RunParams = Parameters<NonNullable<EmbeddedAgentRuntimeLike["runEmbeddedAgent"]>>[0];

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const config = { plugins: { enabled: true }, tools: { allow: ["example"] } };
const request = { prompt: "probe", systemPrompt: "sys", taskId: "probe", maxTokens: 37, timeoutMs: 9876 };
const result = {
  meta: { durationMs: 1 },
  payloads: [{ text: " first" }, { text: "ignored", isError: true }, { mediaUrl: "local" }, { text: "second " }],
};
const method = () => vi.fn(async (_params: RunParams) => result);

let root: string;
let api: typeof import("./clean-context-runner.js");

function host(version: string) {
  fs.writeFileSync(join(root, "package.json"), JSON.stringify({ name: "openclaw", type: "module", version }));
}

function run(agentRuntime?: EmbeddedAgentRuntimeLike, hostVersion?: string) {
  const runner = new api.CleanContextRunner({ config, logger, agentRuntime, hostVersion, modelRef: "unit/synthetic" });
  return runner.run({ ...request, workspaceDir: root, agentId: "lab" });
}

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(join(tmpdir(), "runner-host-"));
  vi.stubEnv("OPENCLAW_ROOT", root);
  vi.stubEnv("LOG_PATH", root);
  host("2026.11.3");
  api = await import("./clean-context-runner.js");
});

afterEach(() => {
  api.setPreferredEmbeddedAgentRuntime(undefined);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("injected embedded agent", () => {
  it.each([
    ["new", "2026.11.3", "new", "key"],
    ["old", "2026.4.1", "old", "file"],
    ["both", "2026.4.24", "new", "file"],
    ["both", "2026.6.11", "new", "key"],
    ["old", "2026.7.1", "old", "key"],
    ["new", "unknown", "new", "key"],
    ["old", "unknown", "old", "file"],
    ["both", "unknown", "new", "file"],
  ])("%s methods on %s", async (shape, version, selected, target) => {
    host(version);
    const modern = method();
    const legacy = method();
    const agent = {
      runEmbeddedAgent: shape === "old" ? undefined : modern,
      runEmbeddedPiAgent: shape === "new" ? undefined : legacy,
    };
    const exists = vi.spyOn(fs, "existsSync");
    api.prewarmEmbeddedAgent(logger, agent);
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("skipping legacy preload"));
    expect(modern).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
    await expect(run(agent)).resolves.toBe("first\nsecond");
    expect(exists).not.toHaveBeenCalledWith(join(root, "dist", "extensionAPI.js"));
    expect(modern).toHaveBeenCalledTimes(selected === "new" ? 1 : 0);
    expect(legacy).toHaveBeenCalledTimes(selected === "old" ? 1 : 0);
    const chosen = selected === "new" ? modern : legacy;
    expect(chosen.mock.contexts[0]).toBe(agent);
    const [params] = chosen.mock.calls[0];
    expect(params).toMatchObject({
      prompt: "probe", workspaceDir: root, extraSystemPrompt: "sys", timeoutMs: 9876,
      provider: "unit", model: "synthetic", disableTools: true, streamParams: { maxTokens: 37 },
      config: { plugins: { enabled: false }, tools: { allow: [] }, agents: { defaults: { systemPromptOverride: "sys" } } },
    });
    expect(config).toEqual({ plugins: { enabled: true }, tools: { allow: ["example"] } });
    expect(params.sessionId).toMatch(/^memory-probe-session-/);
    expect(params.runId).toBe(params.sessionId.replace("-session-", "-run-"));
    expect(params.agentId).toBe("lab");
    if (version === "unknown") expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Unknown OpenClaw version"));
    if (target === "key") {
      expect(params).toMatchObject({ agentId: "lab", sessionKey: `agent:lab:${params.sessionId}` });
      expect(params).not.toHaveProperty("sessionFile");
    } else {
      expect(params.sessionFile).toMatch(/memory-tdai-probe-[^/\\]+[/\\]session\.json$/);
      expect(params).not.toHaveProperty("sessionKey");
    }
  });

  it.each([config, { agents: { list: [] } }])("preserves file-only calls without a legacy owner (%j)", async (legacyConfig) => {
    host("2026.4.1");
    const legacy = method();
    api.setPreferredEmbeddedAgentRuntime({ runEmbeddedPiAgent: legacy });
    api.prewarmEmbeddedAgent(logger);
    expect(legacy).not.toHaveBeenCalled();
    await new api.CleanContextRunner({ config: legacyConfig, logger }).run(request);
    const [params] = legacy.mock.calls[0];
    expect(params.sessionFile).toMatch(/session\.json$/);
    expect(params).not.toHaveProperty("agentId");
    expect(params).not.toHaveProperty("sessionKey");
  });

  it("does not require a package or the dist bridge to run a new-only host", async () => {
    vi.stubEnv("OPENCLAW_ROOT", join(root, "missing"));
    const modern = method();
    api.setPreferredEmbeddedAgentRuntime({ runEmbeddedAgent: modern });
    api.prewarmEmbeddedAgent(logger);
    await expect(run()).resolves.toBe("first\nsecond");
    expect(modern).toHaveBeenCalledTimes(1);
    expect(modern.mock.calls[0][0]).toHaveProperty("sessionKey");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Unknown OpenClaw version"));
  });

  it("uses a supplied host version before the installed package, without caching it across runtimes", async () => {
    host("2026.4.24");
    const agent = { runEmbeddedAgent: method(), runEmbeddedPiAgent: method() };
    await run(agent, "2026.11.3");
    await run(agent);
    expect(agent.runEmbeddedAgent.mock.calls[0][0]).toHaveProperty("sessionKey");
    expect(agent.runEmbeddedAgent.mock.calls[1][0]).toHaveProperty("sessionFile");
    expect(agent.runEmbeddedPiAgent).not.toHaveBeenCalled();
  });

  it("keeps prewarm non-fatal and propagates a broken runtime getter at execution", async () => {
    const error = new Error("runtime unavailable");
    const legacy = method();
    const agent = { get runEmbeddedAgent(): never { throw error; }, runEmbeddedPiAgent: legacy };
    expect(() => api.prewarmEmbeddedAgent(logger, agent)).not.toThrow();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("runtime unavailable"));
    await expect(run(agent)).rejects.toBe(error);
    expect(legacy).not.toHaveBeenCalled();
  });

  it("never sends unowned work to the default agent of a multi-agent host", async () => {
    const modern = method();
    const runner = new api.CleanContextRunner({
      config: { agents: { list: [{ id: "main", default: true }, { id: "lab" }] } },
      agentRuntime: { runEmbeddedAgent: modern },
    });
    await expect(runner.run(request)).rejects.toThrow(/agentId/);
    expect(modern).not.toHaveBeenCalled();
    await runner.run({ ...request, agentId: "lab" });
    expect(modern.mock.calls[0][0].sessionKey).toMatch(/^agent:lab:/);
  });

  it("keeps an explicit runtime ahead of a different registered host and skips non-functions", async () => {
    const registered = method();
    const explicit = method();
    api.setPreferredEmbeddedAgentRuntime({ runEmbeddedAgent: registered });
    const agent = { runEmbeddedPiAgent: explicit };
    Object.assign(agent, { runEmbeddedAgent: true });
    await run(agent, "2026.4.1");
    expect(explicit).toHaveBeenCalledTimes(1);
    expect(explicit.mock.calls[0][0]).toHaveProperty("sessionFile");
    expect(registered).not.toHaveBeenCalled();
    Object.assign(agent, { runEmbeddedPiAgent: 42 });
    api.prewarmEmbeddedAgent(logger, agent);
    expect(registered).not.toHaveBeenCalled();
    await run(agent);
    expect(registered).toHaveBeenCalledTimes(1);
    expect(registered.mock.calls[0][0]).toHaveProperty("sessionKey");
  });

  it("does not probe the legacy getter or retry after the selected host rejects", async () => {
    const error = new Error("host refused");
    const modern = method().mockRejectedValue(error);
    const legacy = method();
    const agent = {
      runEmbeddedAgent: modern,
      get runEmbeddedPiAgent(): never { throw new Error("obsolete alias"); },
    };
    api.setPreferredEmbeddedAgentRuntime({ runEmbeddedPiAgent: legacy });
    api.prewarmEmbeddedAgent(logger, agent);
    await expect(run(agent)).rejects.toBe(error);
    expect(modern).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("host refused"));
  });

  it("preserves the empty-result warning and does not retry another method", async () => {
    const agent = {
      runEmbeddedAgent: vi.fn(async () => ({ payloads: [], meta: { durationMs: 1 } })),
      runEmbeddedPiAgent: method(),
    };
    await expect(run(agent)).resolves.toBe("");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("empty output"));
    expect(agent.runEmbeddedAgent).toHaveBeenCalledTimes(1);
    expect(agent.runEmbeddedPiAgent).not.toHaveBeenCalled();
  });

  it("uses distinct identities for same-task runs in one millisecond", async () => {
    vi.spyOn(Date, "now").mockReturnValue(123456789);
    const modern = method();
    const runner = new api.CleanContextRunner({ config, agentRuntime: { runEmbeddedAgent: modern } });
    await Promise.all([runner.run(request), runner.run(request)]);
    const [[a], [b]] = modern.mock.calls;
    expect(a.sessionKey).toBe(`agent:main:${a.sessionId}`);
    expect(a.sessionKey).not.toBe(b.sessionKey);
    expect(a.runId).not.toBe(b.runId);
  });

  it.each([
    ["2026.9.1", "l1-extraction"],
    ["2026.11.3", "l1-conflict-detection"],
  ])("uses an isolated target for %s %s", async (version, taskId) => {
    host(version);
    const modern = method();
    const runner = new api.CleanContextRunner({ config, logger, agentRuntime: { runEmbeddedAgent: modern } });
    await expect(runner.run({ ...request, taskId, agentId: "lab" })).resolves.toBe("first\nsecond");
    expect(modern).toHaveBeenCalledTimes(1);
    const [params] = modern.mock.calls[0];
    expect(params).toMatchObject({ agentId: "lab", sessionKey: `agent:lab:${params.sessionId}` });
    expect(params).not.toHaveProperty("sessionFile");
  });

  it("runs L1 through the registered method and writes to the original chat only", async () => {
    const { extractL1Memories } = await import("../core/record/l1-extractor.js");
    const { StorageAdapter } = await import("../core/storage/adapter.js");
    const { LocalStorageBackend } = await import("../core/storage/local-backend.js");
    const content = "用户为虚构项目蓝鸢写周报时使用公制单位。";
    const text = JSON.stringify([{
      scene_name: "蓝鸢周报", message_ids: ["u1"],
      memories: [{ content, type: "instruction", priority: 80, source_message_ids: ["u1"], metadata: {} }],
    }]);
    const modern = vi.fn(async (_params: RunParams) => ({ payloads: [{ text }], meta: { durationMs: 1 } }));
    const chat = { sessionKey: "agent:lab:chat:demo", sessionId: "chat-0001" };
    api.setPreferredEmbeddedAgentRuntime({ runEmbeddedAgent: modern });
    api.prewarmEmbeddedAgent(logger);
    expect(modern).not.toHaveBeenCalled();
    const result = await extractL1Memories({
      ...chat, logger, baseDir: root, storage: new StorageAdapter(new LocalStorageBackend(root)),
      config: { agents: { entries: { lab: {} } } },
      messages: [{ id: "u1", role: "user", content: "请记住，我给虚构项目蓝鸢写周报时始终使用公制单位。", timestamp: Date.now() }],
    });
    expect(result).toMatchObject({ success: true, storedCount: 1, extractedCount: 1 });
    expect(modern).toHaveBeenCalledTimes(1);
    const [params] = modern.mock.calls[0];
    expect(params.sessionId).toMatch(/^memory-l1-extraction-session-/);
    expect(params).toMatchObject({ sessionKey: `agent:lab:${params.sessionId}`, agentId: "lab", timeoutMs: 180000 });
    expect(params).not.toHaveProperty("sessionFile");
    const dir = join(root, "records");
    const files = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const record = JSON.parse(fs.readFileSync(join(dir, files[0]), "utf8"));
    expect(record).toMatchObject({ ...chat, content, source_message_ids: ["u1"] });
    expect(result.records).toEqual([record]);
  });
});

describe("OpenClaw L1 session ownership", () => {
  const chat = { sessionKey: "agent:lab:chat:demo", sessionId: "chat-0001" };
  const content = "The fictional Bluekite project always uses metric units in its weekly reports.";
  const message = { id: "u1", role: "user" as const, content, timestamp: Date.now() };
  const multiple = { agents: { entries: { main: {}, lab: {} } } };

  it.each(["SQLite", "JSONL"])("keeps the owner through %s L0 and candidate dedup", async (source) => {
    const { parseConfig } = await import("../config.js");
    const { createL1Runner } = await import("./pipeline-factory.js");
    const { VectorStore } = await import("../core/store/sqlite/memory-store.js");
    const { recordConversation } = await import("../core/conversation/l0-recorder.js");
    const store = source === "SQLite" ? new VectorStore(":memory:", 0, logger) : undefined;
    try {
      let id = message.id;
      if (store) {
        store.init();
        const now = new Date().toISOString();
        expect(store.upsertL0({
          ...chat, id, role: "user", messageText: content, timestamp: message.timestamp, recordedAt: now,
        }, undefined)).toBe(true);
        expect(store.queryL0GroupedBySessionId(chat.sessionKey)[0].agentId).toBe("default");
        expect(store.upsertL1({
          ...chat, id: "prior", content, type: "instruction", priority: 80, scene_name: "Bluekite",
          timestamps: [now], createdAt: now, updatedAt: now, source_message_ids: ["prior-msg"], metadata: {},
        }, undefined)).toBe(true);
      } else {
        const messages = await recordConversation({ ...chat, baseDir: root, rawMessages: [message] });
        id = messages[0].id;
      }
      const modern = vi.fn(async (params: RunParams) => {
        const newId = /\(record_id: ([^)]+)\)/.exec(params.prompt)?.[1];
        const text = JSON.stringify(newId
          ? [{ record_id: newId, action: "store", target_ids: [] }]
          : [{ scene_name: "Bluekite", message_ids: [id], memories: [
            { content, type: "instruction", priority: 80, source_message_ids: [id], metadata: {} },
          ] }]);
        return { payloads: [{ text }], meta: { durationMs: 1 } };
      });
      api.setPreferredEmbeddedAgentRuntime({ runEmbeddedAgent: modern });
      const runL1 = createL1Runner({
        pluginDataDir: root, cfg: parseConfig({}), logger, vectorStore: store, embeddingService: undefined,
        openclawConfig: store ? multiple : { agents: { list: [{ id: "main", default: true }, { id: "lab" }] } },
      });
      const result = await runL1({ sessionKey: chat.sessionKey });
      expect(result).toMatchObject({ processedCount: 1, storedCount: 1 });
      expect(modern).toHaveBeenCalledTimes(store ? 2 : 1);
      for (const [params] of modern.mock.calls) {
        expect(params).toMatchObject({ agentId: "lab", sessionKey: `agent:lab:${params.sessionId}` });
        expect(params).not.toHaveProperty("sessionFile");
      }
      if (store) {
        const [dedup] = modern.mock.calls[1];
        expect(dedup.sessionId).toMatch(/^memory-l1-conflict-detection-session-/);
        expect(dedup.prompt).toContain("prior");
        expect(dedup.prompt).toMatch(/\(record_id: [^)]+\)/);
      }
      const dir = join(root, "records");
      const file = fs.readdirSync(dir).find((name) => name.endsWith(".jsonl"))!;
      const record = JSON.parse(fs.readFileSync(join(dir, file), "utf8"));
      expect(record).toMatchObject({ ...chat, content, source_message_ids: [id] });
      // The writer normalizes both SQLite's placeholder and JSONL's empty ID.
      expect(record.agentId).toBe("default");
    } finally {
      store?.close();
    }
  });

  it("uses the original scoped key even with an empty agent list", async () => {
    const { extractL1Memories } = await import("../core/record/l1-extractor.js");
    const modern = method();
    api.setPreferredEmbeddedAgentRuntime({ runEmbeddedAgent: modern });
    await extractL1Memories({
      ...chat, sessionKey: "AGENT:Lab:chat:demo", agentId: "default", messages: [message],
      baseDir: root, config: { agents: { list: [] } }, logger,
    });
    expect(modern).toHaveBeenCalledTimes(1);
    expect(modern.mock.calls[0][0].sessionKey).toMatch(/^agent:lab:memory-l1-extraction-session-/);
  });

  it("does not interpret session keys or change parameters of a host-neutral runner", async () => {
    const { extractL1Memories } = await import("../core/record/l1-extractor.js");
    const standalone = vi.fn(async () => "[]");
    const outcome = await extractL1Memories({
      sessionKey: "agent::other", agentId: "tenant", messages: [message], baseDir: root,
      config: multiple, logger, options: { llmRunner: { run: standalone } },
    });
    expect(outcome.success).toBe(true);
    expect(standalone).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tags: ["agent:tenant"] }));
    expect(standalone).not.toHaveBeenCalledWith(expect.objectContaining({ agentId: expect.anything() }));
  });

  it.each(["unscoped", "agent::chat", "agent:lab:", "agent:lab::chat", "agent:bad/id:chat"])(
    "rejects ambiguous or malformed keys before submitting L1 input (%s)", async (sessionKey) => {
      const { extractL1Memories } = await import("../core/record/l1-extractor.js");
      const modern = method();
      api.setPreferredEmbeddedAgentRuntime({ runEmbeddedAgent: modern });
      const outcome = await extractL1Memories({
        sessionKey, agentId: "default", messages: [message], baseDir: root, config: multiple, logger,
      });
      expect(outcome).toMatchObject({ success: false, storedCount: 0, extractedCount: 0 });
      expect(modern).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("LLM extraction failed"));
    },
  );
});

describe("legacy dist bridge", () => {
  it.each(["runEmbeddedPiAgent", "runEmbeddedAgent"])("preloads and reuses %s only when needed", async (name) => {
    host("2026.4.24");
    fs.mkdirSync(join(root, "dist"));
    const bridge = join(root, "dist", "extensionAPI.js");
    fs.writeFileSync(bridge, `
      export const ${name === "runEmbeddedAgent" ? "runEmbeddedPiAgent" : "runEmbeddedAgent"} = 42;
      export async function ${name}(params) {
        if (!params.sessionFile || params.sessionKey) throw new Error("wrong target");
        return { payloads: [{ text: "from disk" }] };
      }
    `);
    const exists = vi.spyOn(fs, "existsSync");
    api.prewarmEmbeddedAgent(logger);
    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("dist/ import OK")));
    await expect(run()).resolves.toBe("from disk");
    expect(exists.mock.calls.filter(([file]) => file === bridge)).toHaveLength(1);
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("RESOLVE source=dist-fallback"));
    api.setPreferredEmbeddedAgentRuntime({ runEmbeddedAgent: method() });
    await expect(run()).resolves.toBe("first\nsecond");
  });

  it("warns on a failed preload and retries resolution when both methods are unusable", async () => {
    const agent: EmbeddedAgentRuntimeLike = {};
    Object.assign(agent, { runEmbeddedAgent: 0, runEmbeddedPiAgent: "invalid" });
    api.prewarmEmbeddedAgent(logger, agent);
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("failed (non-fatal)")));
    await expect(run(agent)).rejects.toThrow("Missing core module");
    fs.mkdirSync(join(root, "dist"));
    fs.writeFileSync(join(root, "dist", "extensionAPI.js"), "export const runEmbeddedAgent = false;");
    await expect(run(agent)).rejects.toThrow(/not exported|neither/i);
  });
});

describe("runtime registration and host version", () => {
  it("does not use the version of an unusable instance for the selected global runtime", async () => {
    const modern = method();
    api.setPreferredEmbeddedAgentRuntime({ runEmbeddedAgent: modern });
    await run({}, "2026.4.24");
    expect(modern).toHaveBeenCalledTimes(1);
    expect(modern.mock.calls[0][0]).toHaveProperty("sessionKey");
    expect(modern.mock.calls[0][0]).not.toHaveProperty("sessionFile");
  });

  it("uses the registered host without a package root and clears its version on re-registration", async () => {
    vi.stubEnv("OPENCLAW_ROOT", join(root, "missing"));
    const modern = method();
    const agent = { runEmbeddedAgent: modern };
    const runner = new api.CleanContextRunner({ config, logger });
    const input = { ...request, taskId: "l1-extraction", agentId: "lab" };
    api.setPreferredEmbeddedAgentRuntime(agent, "2026.11.3");
    await runner.run(input);
    const other = method();
    await run({ runEmbeddedPiAgent: other }, "2026.4.1");
    expect(other.mock.calls[0][0]).toHaveProperty("sessionFile");
    api.setPreferredEmbeddedAgentRuntime(agent, "2026.4.24");
    await runner.run(input);
    api.setPreferredEmbeddedAgentRuntime(agent);
    await runner.run(input);
    expect(modern.mock.calls[0][0]).toHaveProperty("sessionKey");
    expect(modern.mock.calls[0][0]).not.toHaveProperty("sessionFile");
    expect(modern.mock.calls[1][0]).toHaveProperty("sessionFile");
    expect(modern.mock.calls[2][0]).toHaveProperty("sessionKey");
    expect(modern.mock.calls[2][0]).not.toHaveProperty("sessionFile");
  });

  it("does not evaluate an obsolete getter to infer the unknown host protocol", async () => {
    host("unknown");
    const modern = method();
    const obsolete = vi.fn(() => { throw new Error("removed"); });
    const agent = { runEmbeddedAgent: modern, get runEmbeddedPiAgent() { return obsolete(); } };
    api.prewarmEmbeddedAgent(logger, agent);
    await expect(run(agent)).resolves.toBe("first\nsecond");
    expect(modern).toHaveBeenCalledTimes(1);
    expect(obsolete).not.toHaveBeenCalled();
  });

  it.each(["own getter", "inherited getter", "inherited method"])(
    "preserves the file target for an unversioned dual-name host with an %s", async (shape) => {
      vi.stubEnv("OPENCLAW_ROOT", join(root, "missing"));
      const modern = method();
      const legacy = method();
      const getLegacy = vi.fn(() => legacy);
      const agent = { get runEmbeddedAgent() { return modern; } };
      const owner = shape === "own getter" ? agent : {};
      if (owner !== agent) Object.setPrototypeOf(agent, owner);
      Object.defineProperty(owner, "runEmbeddedPiAgent", shape === "inherited method"
        ? { value: legacy } : { get: getLegacy });

      api.prewarmEmbeddedAgent(logger, agent);
      expect(modern).not.toHaveBeenCalled();
      await expect(run(agent)).resolves.toBe("first\nsecond");
      expect(modern).toHaveBeenCalledTimes(1);
      expect(modern.mock.calls[0][0].sessionFile).toMatch(/session\.json$/);
      expect(modern.mock.calls[0][0]).not.toHaveProperty("sessionKey");
      expect(getLegacy).not.toHaveBeenCalled();
      expect(legacy).not.toHaveBeenCalled();
    },
  );

  it("respects a non-function shadowing an inherited legacy method", async () => {
    host("unknown");
    const modern = method();
    const agent = { runEmbeddedAgent: modern, runEmbeddedPiAgent: undefined };
    Object.setPrototypeOf(agent, { runEmbeddedPiAgent: method() });
    await run(agent);
    expect(modern).toHaveBeenCalledTimes(1);
    expect(modern.mock.calls[0][0]).toHaveProperty("sessionKey");
    expect(modern.mock.calls[0][0]).not.toHaveProperty("sessionFile");
  });
});

function profileMethod() {
  return vi.fn(async (params: RunParams) => ({
    payloads: [{ text: params.sessionId.includes("persona-generation") ? "# User Narrative Profile\n\nWeekly synthetic reports." : "No change" }],
  }));
}

describe("legacy file-backed tasks without an agentId", () => {
  it.each(["2026.4.1", "2026.4.24", "2026.6.11"])("runs L2, L3 and ordinary work on %s", async (version) => {
    host(version);
    const { SceneExtractor } = await import("../core/scene/scene-extractor.js");
    const { PersonaGenerator } = await import("../core/persona/persona-generator.js");
    const invoke = profileMethod();
    api.setPreferredEmbeddedAgentRuntime(version === "2026.4.1"
      ? { runEmbeddedPiAgent: invoke }
      : { runEmbeddedAgent: invoke, runEmbeddedPiAgent: method() });
    for (const list of [[{ id: "main", default: true }, { id: "lab" }], []]) {
      const opts = { config: { agents: { list } }, logger, dataDir: join(root, "case-" + list.length) };
      const scene = new SceneExtractor(opts);
      const record = { id: "sample", content: "Synthetic reports are weekly.", created_at: new Date().toISOString() };
      expect((await scene.extract([record])).success).toBe(true);
      expect(await new PersonaGenerator(opts).generateLocalPersona()).toBe("generated");
      expect(fs.readFileSync(join(opts.dataDir, "persona.md"), "utf8")).toContain("Weekly synthetic reports");
      const runner = new api.CleanContextRunner(opts);
      await expect(runner.run(request)).resolves.toBe("No change");
      if (list.length > 1) {
        await expect(runner.run({ ...request, taskId: "l1-extraction" })).rejects.toThrow(/agentId/);
      }
    }
    expect(invoke).toHaveBeenCalledTimes(6);
    for (const [params] of invoke.mock.calls) {
      expect(params.sessionFile).toMatch(/session\.json$/);
      expect(params).not.toHaveProperty("sessionKey");
      expect(params).not.toHaveProperty("agentId");
    }
  });
});

describe("fileless OpenClaw profile jobs", () => {
  it.each([
    ["2026.9.1", { list: [{ id: "main" }, { id: "profiles", default: true }] }],
    ["2026.9.1", {
      list: [{ id: "main", default: true }, { id: "profiles" }],
      defaults: { systemAgent: { agentId: "profiles" } },
    }],
    ["2026.11.3", {
      ownership: "explicit",
      entries: { main: {}, profiles: {} },
      defaults: { systemAgent: { agentId: "Profiles" } },
    }],
  ] as const)("runs L2 and L3 as the configured background agent on %s", async (version, agents) => {
    const { SceneExtractor } = await import("../core/scene/scene-extractor.js");
    const { PersonaGenerator } = await import("../core/persona/persona-generator.js");
    const invoke = profileMethod();
    api.setPreferredEmbeddedAgentRuntime({ runEmbeddedAgent: invoke }, version);
    const opts = { config: { agents }, logger, dataDir: root, traceContext: { agentId: "default" } };
    const scene = await new SceneExtractor(opts).extract([
      { id: "sample", content: "Synthetic reports are weekly.", created_at: new Date().toISOString() },
    ]);
    const persona = await new PersonaGenerator(opts).generateLocalPersona();
    expect(scene.success).toBe(true);
    expect(persona).toBe("generated");
    expect(fs.readFileSync(join(root, "persona.md"), "utf8")).toContain("Weekly synthetic reports");
    expect(invoke).toHaveBeenCalledTimes(2);
    const [[l2], [l3]] = invoke.mock.calls;
    expect(l2.sessionId).toMatch(/^memory-scene-extract-\d+-session-/);
    expect(l3.sessionId).toMatch(/^memory-persona-generation-session-/);
    for (const params of [l2, l3]) {
      expect(params).toMatchObject({ agentId: "profiles", sessionKey: `agent:profiles:${params.sessionId}` });
      expect(params).not.toHaveProperty("sessionFile");
    }
  });

  it("keeps explicit owners and does not route L1 or unrelated jobs to the system agent", async () => {
    const invoke = method();
    const runner = new api.CleanContextRunner({
      config: { agents: { entries: { main: {}, lab: {} }, defaults: { systemAgent: { agentId: "main" } } } },
      agentRuntime: { runEmbeddedAgent: invoke },
    });
    for (const taskId of ["l1-extraction", "l1-conflict-detection", "scene-extract-preview", "persona-generation-preview"]) {
      await expect(runner.run({ ...request, taskId })).rejects.toThrow(/agentId/);
    }
    await runner.run({ ...request, taskId: "persona-generation", agentId: "lab" });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0][0].sessionKey).toMatch(/^agent:lab:/);
  });

  it.each([
    { entries: { main: {}, lab: {} } },
    { list: [{ id: "main", default: true }, { id: "lab", default: true }] },
    { ownership: "explicit", list: [{ id: "main", default: true }, { id: "lab" }] },
    { entries: { main: {}, lab: {} }, defaults: { systemAgent: { agentId: "missing" } } },
  ])("rejects ambiguous or unconfigured background owners (%j)", async (agents) => {
    const invoke = method();
    const runner = new api.CleanContextRunner({ config: { agents }, agentRuntime: { runEmbeddedAgent: invoke } });
    await expect(runner.run({ ...request, taskId: "scene-extract-123" })).rejects.toThrow("agents.defaults.systemAgent.agentId");
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("L1 background work", () => {
  const path = "openclaw/plugin-sdk/webhook-request-guards";
  afterEach(() => { vi.doUnmock(path); });

  it("keeps direct execution when an older SDK has no background helper", async () => {
    vi.doMock(path, () => ({ runDetachedWebhookWork: undefined }));
    host("2026.7.1-2");
    const legacy = method();
    const runner = new api.CleanContextRunner({ config, agentRuntime: { runEmbeddedPiAgent: legacy } });
    await expect(runner.run({ ...request, taskId: "l1-extraction" })).resolves.toBe("first\nsecond");
    expect(legacy).toHaveBeenCalledTimes(1);
  });

  it("does not dispatch if the SDK itself fails to load", async () => {
    vi.doMock(path, () => { throw new Error("SDK initialization failed"); });
    const modern = method();
    const runner = new api.CleanContextRunner({ config, agentRuntime: { runEmbeddedAgent: modern } });
    await expect(runner.run({ ...request, taskId: "l1-extraction" })).rejects.toThrow();
    expect(modern).not.toHaveBeenCalled();
  });

  it("uses the public background scope for each internal L1 task only", async () => {
    const events: string[] = [];
    vi.doMock(path, () => ({
      runDetachedWebhookWork: async (work: () => Promise<unknown>) => {
        events.push("admitted");
        return work();
      },
    }));
    const modern = vi.fn(async () => { events.push("run"); return result; });
    const runner = new api.CleanContextRunner({ config, agentRuntime: { runEmbeddedAgent: modern } });
    for (const taskId of ["l1-extraction", "l1-conflict-detection", "l1-extraction-preview", "other-job"]) {
      await expect(runner.run({ ...request, taskId })).resolves.toBe("first\nsecond");
    }
    expect(events).toEqual(["admitted", "run", "admitted", "run", "run", "run"]);
  });

  it.each(["admission", "model"])("does not retry after a rejected %s", async (stage) => {
    const failure = new Error("host rejected work");
    const admit = vi.fn(async (work: () => Promise<unknown>) => {
      if (stage === "admission") throw failure;
      return work();
    });
    vi.doMock(path, () => ({ runDetachedWebhookWork: admit }));
    const modern = method().mockRejectedValue(failure);
    const runner = new api.CleanContextRunner({ config, agentRuntime: { runEmbeddedAgent: modern } });
    await expect(runner.run({ ...request, taskId: "l1-extraction" })).rejects.toBe(failure);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(modern).toHaveBeenCalledTimes(stage === "model" ? 1 : 0);
  });
});
