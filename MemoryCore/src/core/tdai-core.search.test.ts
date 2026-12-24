import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StandaloneHostAdapter } from "../adapters/standalone/host-adapter.js";
import { parseConfig } from "../config.js";
import * as pipeline from "../utils/pipeline-factory.js";
import { VectorStore } from "./store/sqlite/memory-store.js";
import { TdaiCore } from "./tdai-core.js";

describe("search during store initialization", () => {
  let dataDir: string;
  let core: TdaiCore;

  function createCore() {
    const config = parseConfig({
      embedding: { provider: "none" },
      bm25: { enabled: false },
      extraction: { enabled: false },
      skill: { enabled: false },
    });
    const hostAdapter = new StandaloneHostAdapter({
      dataDir,
      logger: { info() {}, warn() {}, error() {} },
      llmConfig: config.llm,
    });
    return new TdaiCore({ hostAdapter, config });
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "tdai-search-"));
    core = createCore();

    // Reopen a populated database so a missing store cannot look like a valid empty result.
    const store = new VectorStore(join(dataDir, "vectors.db"), 0);
    const session = { sessionKey: "release", sessionId: "release" };
    const date = "2026-12-01T08:00:00.000Z";
    try {
      store.init();
      expect(store.upsertL0({
        ...session,
        id: "turn",
        role: "user",
        messageText: "Please document the rollback plan.",
        timestamp: Date.parse(date),
        recordedAt: date,
      }, undefined)).toBe(true);
      expect(store.upsertL1({
        ...session,
        id: "rule",
        type: "instruction",
        content: "Keep the rollback snapshot for 48 hours.",
        priority: 80,
        scene_name: "Release",
        source_message_ids: ["turn"],
        metadata: {},
        timestamps: [date],
        createdAt: date,
        updatedAt: date,
      }, undefined)).toBe(true);
    } finally {
      store.close();
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await core.destroy();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function checkFirstSearches() {
    const [conversation, memory] = await Promise.all([
      core.searchConversations({ query: "rollback" }),
      core.searchMemories({ query: "rollback" }),
    ]);
    expect({ conversations: conversation.total, memories: memory.total }).toEqual({
      conversations: 1,
      memories: 1,
    });
    expect(conversation.text).toContain("document the rollback plan");
    expect(memory.text).toContain("snapshot for 48 hours");
  }

  it("finds persisted conversations and memories immediately after initialize returns", async () => {
    await core.initialize();
    await checkFirstSearches();
  });

  it("serves tools invoked while initialization is still in progress", async () => {
    // initialize() must publish storeReady before its first await: tools can run in the same turn.
    const initializing = core.initialize();
    await Promise.all([initializing, checkFirstSearches()]);
  });

  it("reports unavailable storage when SQLite cannot open the database", async () => {
    // The real factory catches the open error and resolves without a store.
    const db = join(dataDir, "vectors.db");
    rmSync(db);
    mkdirSync(db);
    await core.initialize();
    const [conversation, memory] = await Promise.all([
      core.searchConversations({ query: "rollback" }),
      core.searchMemories({ query: "rollback" }),
    ]);
    const unavailable = expect.stringMatching(/storage is unavailable/i);
    expect(conversation).toMatchObject({ total: 0, text: unavailable });
    expect(memory).toMatchObject({ total: 0, strategy: "none", text: unavailable });
  });

  it.each(["success", "failure"])("waits for one shared store initialization (%s)", async (outcome) => {
    // Vitest preserves the live binding, so spying on the module delays TdaiCore's call to initStores.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const initStores = pipeline.initStores;
    const init = vi.spyOn(pipeline, "initStores").mockImplementationOnce(async (...args) => {
      await gate;
      if (outcome === "failure") throw new Error("store unavailable");
      return initStores(...args);
    });

    const starting = core.initialize();
    const settled = vi.fn();
    const query = "rollback";
    const searches = Promise.all([
      core.searchConversations({ query, sessionKey: "release" }).finally(settled),
      core.searchMemories({ query, type: "instruction", scene: "release" }).finally(settled),
      core.searchConversations({ query, sessionKey: "other" }).finally(settled),
      core.searchMemories({ query, type: "persona" }).finally(settled),
    ]);
    await setImmediate();
    const earlyResults = settled.mock.calls.length;
    release();
    await starting;
    const results = await searches;
    expect(earlyResults).toBe(0);
    expect(init).toHaveBeenCalledTimes(1);
    if (outcome === "failure") {
      expect(results.map((r) => r.total)).toEqual([0, 0, 0, 0]);
      expect(results[1].strategy).toBe("none");
      await core.destroy();
      core = createCore();
      await core.initialize();
    } else {
      expect(results.map((r) => r.total)).toEqual([1, 1, 0, 0]);
      expect(results[2].text).toContain("No matching conversation messages");
      expect(results[3].text).toContain("No matching memories");
    }
    await checkFirstSearches();
  });
});
