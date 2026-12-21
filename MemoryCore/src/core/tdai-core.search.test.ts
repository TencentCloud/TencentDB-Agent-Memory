import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StandaloneHostAdapter } from "../adapters/standalone/host-adapter.js";
import { parseConfig } from "../config.js";
import { VectorStore } from "./store/sqlite/memory-store.js";
import { TdaiCore } from "./tdai-core.js";

describe("search during store initialization", () => {
  let dataDir: string;
  let core: TdaiCore;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "tdai-search-"));
    const config = parseConfig({
      embedding: { provider: "none" },
      extraction: { enabled: false },
      skill: { enabled: false },
    });
    const hostAdapter = new StandaloneHostAdapter({
      dataDir,
      logger: { info() {}, warn() {}, error() {} },
      llmConfig: config.llm,
    });
    core = new TdaiCore({ hostAdapter, config });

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
    const initializing = core.initialize();
    await Promise.all([initializing, checkFirstSearches()]);
  });
});
