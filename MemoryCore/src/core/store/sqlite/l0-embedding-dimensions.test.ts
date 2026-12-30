import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleConversationAdd } from "../../../gateway/v2-router.js";
import type { ConversationAddData } from "../../../gateway/v2-schemas.js";
import { OpenAIEmbeddingService } from "../embedding.js";
import { VectorStore } from "./memory-store.js";

describe("SQLite L0 capture with incompatible embeddings", () => {
  const scope = { teamId: "shop", userId: "lee", agentId: "ops", taskId: "billing", sessionId: "release" };
  const record = {
    ...scope, sessionKey: scope.sessionId, id: "turn", role: "user",
    messageText: "Verify invoice signatures before release.",
    recordedAt: "2026-11-08T12:00:00.000Z", timestamp: Date.parse("2026-11-08T12:00:00.000Z"),
  };
  const query = Float32Array.of(1, 0, 0);
  const logger = { info() {}, warn: vi.fn(), error() {} };
  let dir: string;
  let store: VectorStore;

  function open() {
    store = new VectorStore(join(dir, "memory.db"), query.length, logger);
    store.init();
    expect(store.isDegraded()).toBe(false);
  }

  beforeEach(() => {
    logger.warn.mockClear();
    dir = mkdtempSync(join(tmpdir(), "l0-dimensions-"));
    open();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps both accepted messages available to FTS and L1 after restart, then allows backfill", async () => {
    const service = new OpenAIEmbeddingService({
      provider: "openai", model: "test", apiKey: "test", baseUrl: "https://embeddings.test",
      dimensions: query.length, sendDimensions: false,
    });
    const reply = (embedding: number[]) => Response.json({ data: [{ index: 0, embedding }] });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(reply([1, 0]))
      .mockResolvedValueOnce(reply([0, 1, 0])));

    const result = await handleConversationAdd({
      session_id: scope.sessionId,
      messages: [record.messageText, "Log deployment status to the changelog."].map(content => ({ role: "user", content })),
    }, { apiKey: "test", serviceId: "local" }, "request", {
      logger, requestIsolation: scope, deployMode: "standalone",
      getStore: () => store, getEmbedding: () => service, getStorage: () => undefined,
    });
    expect(result.code).toBe(0);
    const { accepted_ids } = result.data as ConversationAddData;
    expect(accepted_ids).toHaveLength(2);

    store.close();
    open();
    expect(store.queryL0ForL1(scope.sessionId).map(r => r.record_id)).toEqual(accepted_ids);
    expect(store.searchL0Fts("invoice", 1, scope).map(r => r.record_id)).toEqual([accepted_ids[0]]);
    expect(store.searchL0Vector(query, 5).map(r => r.record_id)).toEqual([accepted_ids[1]]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`id=${accepted_ids[0]}: expected 3 dimensions, got 2`));

    expect(store.updateL0Embedding(accepted_ids[0], query)).toBe(true);
    expect(store.searchL0Vector(query, 1, undefined, scope)[0].record_id).toBe(accepted_ids[0]);
    expect(store.countL0()).toBe(2);
  });

  it("keeps a valid vector on a retry of the same text", () => {
    expect(store.upsertL0(record, query)).toBe(true);
    expect(store.upsertL0(record, Float32Array.of(0, 1))).toBe(true);
    expect(store.searchL0Vector(query)[0].score).toBeCloseTo(1);
    expect(store.countL0()).toBe(1);
  });

  it("does not associate revised text with the previous vector when the new vector is too long", () => {
    expect(store.upsertL0(record, query)).toBe(true);
    expect(store.searchL0Vector(query)).toHaveLength(1);
    const revised = { ...record, messageText: "Use the warehouse checklist instead." };
    expect(store.upsertL0(revised, Float32Array.of(0, 1, 0, 0))).toBe(true);
    expect(store.searchL0Vector(query)).toEqual([]);
    expect(store.searchL0Fts("invoice")).toEqual([]);
    expect(store.searchL0Fts("warehouse").map(r => r.record_id)).toEqual([record.id]);
    expect(store.queryL0ForL1(scope.sessionId)[0].message_text).toBe(revised.messageText);
  });

  it("writes only the requested vector when given a view into a batch", () => {
    const batch = Float32Array.of(0, 1, 0, 1, 0, 0);
    expect(store.upsertL0(record, batch.subarray(3))).toBe(true);
    expect(store.searchL0Vector(query)[0].score).toBeCloseTo(1);
  });

  it("uses the view's dimensions when backfilling a stored message", () => {
    expect(store.upsertL0(record, undefined)).toBe(true);
    expect(store.updateL0Embedding(record.id, query.subarray(0, 2))).toBe(false);
    expect(store.searchL0Vector(query)).toEqual([]);
    const batch = Float32Array.of(0, 1, 0, 1, 0, 0);
    expect(store.updateL0Embedding(record.id, batch.subarray(3))).toBe(true);
    expect(store.searchL0Vector(query)[0].score).toBeCloseTo(1);
  });

  it("rolls back vector removal if the replacement message cannot be saved", () => {
    expect(store.upsertL0(record, query)).toBe(true);
    store.getRawDb().exec(`
      CREATE TRIGGER reject_l0 BEFORE UPDATE ON l0_conversations
      BEGIN SELECT RAISE(ABORT, 'rejected'); END
    `);
    const revised = { ...record, messageText: "Use a different checklist." };
    expect(store.upsertL0(revised, Float32Array.of(1, 0))).toBe(false);
    expect(store.queryL0ForL1(scope.sessionId)[0].message_text).toBe(record.messageText);
    expect(store.searchL0Vector(query).map(r => r.record_id)).toEqual([record.id]);
    expect(store.searchL0Fts("invoice").map(r => r.record_id)).toEqual([record.id]);
  });
});
