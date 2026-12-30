import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BM25LocalEncoder } from "../store/bm25-local.js";
import type { EmbeddingService } from "../store/embedding.js";
import { MongoMemoryStore, type MongoMemoryStoreOptions } from "../store/mongodb/memory-store.js";
import { TcvdbClient } from "../store/tcvdb/client.js";
import { TcvdbMemoryStore } from "../store/tcvdb/memory-store.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import type { MemoryRecord } from "../store/types.js";
import { executeMemorySearch } from "./memory-search.js";

const scope = { teamId: "shop", userId: "alice", agentId: "release", taskId: "billing" };
const query = Float32Array.of(1, 0);
const embedding: EmbeddingService = {
  embed: async () => query,
  embedBatch: async (texts) => texts.map(() => query),
  getDimensions: () => 2,
  getProviderInfo: () => ({ provider: "local", model: "fixture" }),
  isReady: () => true,
  startWarmup() {},
};

describe("L1 memory type search", () => {
  let store: VectorStore;

  beforeEach(() => {
    store = new VectorStore(":memory:", 2);
    store.init();
  });
  afterEach(() => store.close());

  function save(id: string, type: MemoryRecord["type"], content: string, vector?: Float32Array, taskId = scope.taskId) {
    const at = "2026-06-02T09:00:00.000Z";
    expect(store.upsertL1({
      id, ...scope, taskId, sessionKey: "planning", sessionId: "planning",
      content, type, priority: 60, scene_name: "release", timestamps: [at],
      metadata: {}, source_message_ids: [], createdAt: at, updatedAt: at,
    }, vector)).toBe(true);
  }

  it("finds a release instruction even when deployment logs fill both candidate windows", async () => {
    const search = (text: string, type?: string, embeddingService?: EmbeddingService) =>
      executeMemorySearch({ query: text, type, limit: 1, filter: scope, vectorStore: store, embeddingService });
    save("approval", "instruction", "Before deployment obtain approval from the on-call engineer.", Float32Array.of(4, 3));
    // A valid keyword-only row must not prevent the indexed instruction from matching.
    save("backup", "instruction", "Encrypt database snapshots.");
    for (let i = 0; i < 128; i++) {
      save(`log-${i}`, "episodic", "deployment", query);
    }
    expect((await search("deployment")).results[0].type).toBe("episodic");
    for (let i = 0; i < 128; i++) {
      save(`other-${i}`, "instruction", "deployment", query, "storefront");
    }

    expect((await search("deployment", "persona", embedding)).results).toEqual([]);
    expect((await search("snapshots", "instruction")).results.map(r => r.id)).toEqual(["backup"]);
    for (const [text, service, strategy] of [
      ["deployment", undefined, "fts"],
      ["rollout", embedding, "embedding"],
      ["deployment", embedding, "hybrid"],
    ] as const) {
      const result = await search(text, "instruction", service);
      expect.soft(result.results.map(r => r.id), strategy).toEqual(["approval"]);
      expect.soft(result.strategy).toBe(strategy);
    }
  });

  it("keeps the nearest vector hit exactly once and only retries a short result", () => {
    save("nearest", "instruction", "Require approval.", query);
    save("next", "instruction", "Check the backup.", Float32Array.of(3, 4));
    for (let i = 0; i < 20; i++) {
      save(`log-${i}`, "episodic", "Deployed.", Float32Array.of(4, 3));
    }
    const search = (k: number) => store.searchL1Vector(query, k, undefined, { type: "instruction" }).map(r => r.record_id);
    expect(search(2)).toEqual(["nearest", "next"]);
    // A deeper fusion window must not ask vec0 for 5,000 neighbors.
    expect(search(1000)).toEqual(["nearest", "next"]);

    let retried = false;
    store.getRawDb().function("vec_distance_cosine", (_embedding, _query) => {
      retried = true;
      throw new Error("cosine unavailable");
    });
    expect(search(1)).toEqual(["nearest"]);
    expect(retried).toBe(false);
    expect(search(2)).toEqual(["nearest"]);
    expect(retried).toBe(true);
  });
});

describe("L1 type filters on remote stores", () => {
  it.each(["fullTextSearch", "hybridSearch", "search"] as const)("includes type and scope in TCVDB %s", async method => {
    const request = vi.spyOn(TcvdbClient.prototype, method).mockResolvedValue({ documents: [[]] });
    // Only the request shape matters here. Avoid loading the full BM25 dictionary.
    const encoder = { encodeQueries: (_texts: string[]) => [[[1, 1]]] } as BM25LocalEncoder;
    const store = new TcvdbMemoryStore({
      url: "http://example.invalid", username: "test", apiKey: "test", database: "test", timeout: 1000,
      embeddingEnabled: method !== "fullTextSearch", embeddingModel: "fixture",
      bm25Encoder: method === "search" ? undefined : encoder,
    });
    if (method === "search") {
      await store.searchL1Vector(query, 3, "deployment", { ...scope, type: "instruction" });
    } else {
      await executeMemorySearch({ vectorStore: store, query: "deployment", limit: 1, filter: scope, type: "instruction" });
    }
    const filter = request.mock.calls[0][1].filter;
    expect(filter).toContain('task_id = "billing"');
    expect(filter).toMatch(/\btype = "instruction"/);
    if (method === "fullTextSearch") {
      await store.searchL0Fts("deployment", 3, scope);
      expect(request.mock.calls[1][1].filter).toContain('task_id = "billing"');
      expect(request.mock.calls[1][1].filter).not.toContain("type =");
    }
  });

  it("matches the L1 type between MongoDB search and limit without changing untyped search", async () => {
    const aggregate = vi.fn((_pipeline: object[]) => ({ toArray: async () => [] }));
    const store = new MongoMemoryStore({} as MongoMemoryStoreOptions);
    Object.assign(store, { searchIndexReady: true, db: { collection: () => ({ aggregate }) } });

    await executeMemorySearch({ vectorStore: store, query: "deployment", limit: 1, filter: scope, type: "instruction" });
    const [pipeline] = aggregate.mock.calls[0];
    expect(pipeline[0]).toHaveProperty("$search.compound.filter", expect.arrayContaining([
      { equals: { path: "task_id", value: "billing" } },
    ]));
    expect(pipeline[1]).toEqual({ $match: { type: "instruction" } });
    expect(pipeline[2]).toHaveProperty("$limit");
    await store.searchL1Fts("deployment", 3, scope);
    expect(aggregate.mock.calls[1][0][1]).toEqual({ $limit: 3 });
  });
});
