import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VectorStore } from "../store/sqlite/memory-store.js";
import type { IMemoryStore } from "../store/types.js";
import { executeConversationSearch } from "./conversation-search.js";

describe("L0 conversation search with an explicit session key", () => {
  let store: VectorStore;
  const filter = { teamId: "shop", userId: "dev", agentId: "planner", taskId: "release" };
  const queryVector = new Float32Array([1, 0]);

  beforeEach(() => {
    store = new VectorStore(":memory:", 2);
    store.init();
    const recordedAt = "2026-01-01T00:00:00Z";
    const save = (id: string, sessionKey: string, taskId: string, messageText: string, vector: Float32Array) => {
      expect(store.upsertL0({
        ...filter,
        id,
        sessionKey,
        sessionId: "run-" + sessionKey,
        taskId,
        role: "user",
        messageText,
        recordedAt,
        timestamp: Date.parse(recordedAt),
      }, vector)).toBe(true);
    };

    const decision = "The approved cutover for billing is Thursday at noon.";
    save("decision", "billing", "release", decision, new Float32Array([0.8, 0.6]));
    // Shorter messages rank higher in FTS and their vectors are closer to the query.
    for (let i = 0; i < 8; i++) {
      save("other-" + i, "storefront", "release", "cutover", queryVector);
    }
    save("other-task", "billing", "rehearsal", "cutover", queryVector);
  });

  afterEach(() => store.close());

  it("keeps the requested session in the keyword candidates without narrowing later searches", async () => {
    const params = { query: "cutover", limit: 1, filter, vectorStore: store };
    const scoped = await executeConversationSearch({ ...params, sessionKey: "billing" });
    expect(scoped.results.map((r) => r.id)).toEqual(["decision"]);

    const acrossSessions = await executeConversationSearch(params);
    expect(acrossSessions.results.map((r) => r.session_key)).toEqual(["storefront"]);
  });

  it("also scopes vector candidates when there is no keyword match", async () => {
    const result = await executeConversationSearch({
      query: "deployment", limit: 1, sessionKey: "billing", filter, vectorStore: store,
      embeddingService: {
        embed: async () => queryVector,
        embedBatch: async () => [queryVector],
        getDimensions: () => 2,
        getProviderInfo: () => ({ provider: "local", model: "fixture" }),
        isReady: () => true,
        startWarmup: () => undefined,
      },
    });
    expect(result.strategy).toBe("embedding");
    expect(result.results.map((r) => r.id)).toEqual(["decision"]);
  });

  it.each(["bm25", "hybrid"])("forwards the full scope to native %s and checks returned sessions", async (mode) => {
    // Return a higher-ranked off-session hit even when the requested scope is correct.
    const hits = store.searchL0Fts("cutover", 10, filter);
    expect(hits[0].session_key).toBe("storefront");
    const fts = vi.spyOn(store, "searchL0Fts").mockReturnValue(hits);
    const hybrid = vi.fn<NonNullable<IMemoryStore["searchL0Hybrid"]>>().mockReturnValue(hits);
    vi.spyOn(store, "getCapabilities").mockReturnValue({
      ...store.getCapabilities(),
      nativeBm25Search: mode === "bm25",
      nativeHybridSearch: mode === "hybrid",
    });
    const result = await executeConversationSearch({
      query: "cutover", limit: 1, sessionKey: "billing", filter,
      vectorStore: Object.assign(store, { searchL0Hybrid: hybrid }),
    });
    const scope = { ...filter, sessionKey: "billing" };
    if (mode === "bm25") {
      expect(fts).toHaveBeenCalledWith("cutover", expect.any(Number), scope);
      expect(hybrid).not.toHaveBeenCalled();
    } else {
      expect(hybrid).toHaveBeenCalledWith(expect.objectContaining({ query: "cutover", filter: scope }));
      expect(fts).not.toHaveBeenCalled();
    }
    expect(result.results.map((r) => r.id)).toEqual(["decision"]);
  });

  it("never replaces a conflicting session restriction", async () => {
    const debug = vi.fn();
    const fts = vi.spyOn(store, "searchL0Fts");
    const result = await executeConversationSearch({
      query: "cutover", limit: 1, sessionKey: "storefront", vectorStore: store,
      filter: { ...filter, sessionKey: "billing" },
      logger: { debug, info() {}, warn() {}, error() {} },
    });
    expect(result.results).toEqual([]);
    expect(fts).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining("conflicts with the session filter"));
  });
});
