import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { EmbeddingService } from "../store/embedding.js";
import { bm25RankToScore, tokenizeForFts } from "../store/tokenize.js";
import type { IMemoryStore, L1FtsResult, L1SearchResult, StoreCapabilities } from "../store/types.js";
import { recallL1Candidates } from "./l1-candidate-recall.js";

function hit(recordId: string, score: number, content = recordId): L1SearchResult {
  return {
    record_id: recordId,
    content,
    score,
    type: "work_fact",
    priority: 80,
    scene_name: "general",
    timestamp_str: "2026-12-01T00:00:00Z",
    timestamp_start: "",
    timestamp_end: "",
    version: 1,
    session_key: "session-key",
    session_id: "session-1",
    team_id: "team-1",
    task_id: "",
    user_id: "user-1",
    agent_id: "agent-1",
    metadata_json: "{}",
  };
}

function makeStore(
  options: {
    capabilities?: Partial<StoreCapabilities>;
    ftsAvailable?: boolean;
    fts?: L1FtsResult[];
    vector?: L1SearchResult[];
    native?: L1SearchResult[];
  } = {},
) {
  const capabilities: StoreCapabilities = {
    vectorSearch: true,
    ftsSearch: true,
    nativeHybridSearch: false,
    nativeBm25Search: false,
    sparseVectors: false,
    profileRows: false,
    ...options.capabilities,
  };
  const searchL1Fts = vi.fn<IMemoryStore["searchL1Fts"]>().mockResolvedValue(options.fts ?? []);
  const searchL1Vector = vi.fn<IMemoryStore["searchL1Vector"]>().mockResolvedValue(options.vector ?? []);
  const searchL1Hybrid = vi.fn<NonNullable<IMemoryStore["searchL1Hybrid"]>>().mockResolvedValue(options.native ?? []);
  const store = {
    getCapabilities: () => capabilities,
    isFtsAvailable: () => options.ftsAvailable ?? true,
    searchL1Fts,
    searchL1Vector,
    searchL1Hybrid,
  } as unknown as IMemoryStore;
  return { store, searchL1Fts, searchL1Vector, searchL1Hybrid };
}

function embedder(): EmbeddingService {
  return {
    embed: vi.fn(async () => new Float32Array([1, 0])),
    embedBatch: vi.fn(async (texts: string[]) => texts.map(() => new Float32Array([1, 0]))),
    getDimensions: () => 2,
    getProviderInfo: () => ({ provider: "openai", model: "test" }),
    isReady: () => true,
    startWarmup: () => {},
  };
}

const query = "project status";

describe("optional L1 recall evidence", () => {
  it("preserves original hit objects, scores, ordering, and shape by default", async () => {
    const fts = [hit("a", 0.12, "fts-a"), hit("b", 0.04)];
    const vector = [hit("c", 0.82), hit("a", 0.73, "vector-a")];
    const fixture = makeStore({ fts, vector });
    const embeddingService = embedder();
    const filter = { teamId: "team-1", userId: "user-1", sessionId: "session-1" };
    const params = { query, topK: 3, vectorStore: fixture.store, embeddingService, filter };
    const original = await recallL1Candidates(params);
    expect(original).toEqual({
      strategy: "hybrid",
      hits: [
        { ...fts[0], score: 1 / 61 + 1 / 62 },
        { ...vector[0], score: 1 / 61 },
        { ...fts[1], score: 1 / 62 },
      ],
    });
    expect(original).not.toHaveProperty("evidence");
    expect(await recallL1Candidates({ ...params, includeEvidence: false })).toEqual(original);
    const { evidence, ...withEvidence } = await recallL1Candidates({ ...params, includeEvidence: true });
    expect(withEvidence).toEqual(original);
    expect(evidence).toEqual({
      paths: { vector: "returned", fts: "returned", "native-bm25": "not-attempted", "native-hybrid": "not-attempted" },
      candidates: [
        {
          recordId: "a", rank: 1, rrfScore: 1 / 61 + 1 / 62,
          sources: [
            { source: "fts", rank: 1, score: 0.12, scoreKind: "bm25-derived" },
            { source: "vector", rank: 2, score: 0.73, scoreKind: "vector-store-score" },
          ],
        },
        {
          recordId: "c", rank: 2, rrfScore: 1 / 61,
          sources: [{ source: "vector", rank: 1, score: 0.82, scoreKind: "vector-store-score" }],
        },
        {
          recordId: "b", rank: 3, rrfScore: 1 / 62,
          sources: [{ source: "fts", rank: 2, score: 0.04, scoreKind: "bm25-derived" }],
        },
      ],
    });
    expect(embeddingService.embed).toHaveBeenCalledTimes(3);
    expect(fixture.searchL1Fts).toHaveBeenCalledTimes(3);
    expect(fixture.searchL1Fts).toHaveBeenLastCalledWith(expect.any(String), 3, filter);
    expect(fixture.searchL1Vector).toHaveBeenCalledTimes(3);
    expect(fixture.searchL1Vector).toHaveBeenLastCalledWith(expect.any(Float32Array), 3, query, filter);
    expect(fixture.searchL1Hybrid).not.toHaveBeenCalled();
    expect(fts[0].score).toBe(0.12);
    expect(vector[1].score).toBe(0.73);
  });

  it("preserves source ranks and stable tie order when RRF scores tie", async () => {
    const fixture = makeStore({ fts: [hit("fts-first", 0.2)], vector: [hit("vec-first", 0.9)] });
    const result = await recallL1Candidates({ query, topK: 1, vectorStore: fixture.store, embeddingService: embedder(), includeEvidence: true });
    expect(result.hits.map(h => h.record_id)).toEqual(["fts-first", "vec-first"]);
    expect(result.evidence?.candidates.map(c => [c.recordId, c.rank, c.sources[0].rank])).toEqual([
      ["fts-first", 1, 1], ["vec-first", 2, 1],
    ]);
  });

  it("retains all source rank contributions for duplicate record IDs", async () => {
    const fixture = makeStore({ fts: [hit("same", 0.3), hit("same", 0.1)], vector: [hit("same", 0.8)] });
    const { hits, evidence } = await recallL1Candidates({ query, topK: 2, vectorStore: fixture.store, embeddingService: embedder(), includeEvidence: true });
    expect(hits).toHaveLength(1);
    expect(hits[0].score).toBeCloseTo(1 / 61 + 1 / 62 + 1 / 61, 12);
    expect(evidence?.candidates[0].sources.map(({ source, rank, score }) => [source, rank, score])).toEqual([
      ["fts", 1, 0.3], ["fts", 2, 0.1], ["vector", 1, 0.8],
    ]);
  });

  it("does not confuse a missing leg, zero score or non-finite score", async () => {
    const fixture = makeStore({ ftsAvailable: false, vector: [hit("zero", 0), hit("invalid", NaN)] });
    const result = await recallL1Candidates({ query, topK: 2, vectorStore: fixture.store, embeddingService: embedder(), includeEvidence: true });
    expect(result.strategy).toBe("embedding");
    expect(result.hits[0].score).toBe(0);
    expect(result.hits[1].score).toBeNaN();
    expect(result.evidence?.paths.fts).toBe("unavailable");
    expect(result.evidence?.candidates.map(c => c.sources[0].score)).toEqual([0, null]);
    expect(result.evidence?.candidates.every(c => !("rrfScore" in c))).toBe(true);
    expect(fixture.searchL1Fts).not.toHaveBeenCalled();
  });

  it("reports empty FTS versus a caught vector search failure, without changing fallback", async () => {
    const fixture = makeStore();
    fixture.searchL1Vector.mockRejectedValue(new Error("vector timeout"));
    const result = await recallL1Candidates({ query, topK: 3, vectorStore: fixture.store, embeddingService: embedder(), includeEvidence: true });
    expect(result).toEqual({
      hits: [], strategy: "embedding",
      evidence: { paths: { vector: "failed", fts: "empty", "native-bm25": "not-attempted", "native-hybrid": "not-attempted" }, candidates: [] },
    });
  });

  it("keeps FTS candidates when embedding throws and records the failed leg", async () => {
    const fixture = makeStore({ fts: [hit("keyword", 0.15)] });
    const embeddingService = embedder();
    vi.mocked(embeddingService.embed).mockRejectedValue(new Error("embedding failed"));
    const result = await recallL1Candidates({ query, topK: 3, vectorStore: fixture.store, embeddingService, includeEvidence: true });
    expect(result.strategy).toBe("fts");
    expect(result.hits).toEqual([hit("keyword", 0.15)]);
    expect(result.evidence?.paths.vector).toBe("failed");
    expect(result.evidence?.paths.fts).toBe("returned");
    expect(result.evidence?.candidates[0]).toEqual({
      recordId: "keyword", rank: 1, sources: [{ source: "fts", rank: 1, score: 0.15, scoreKind: "bm25-derived" }],
    });
    expect(fixture.searchL1Vector).not.toHaveBeenCalled();
  });

  it("distinguishes skipped queries from unavailable or empty legs", async () => {
    const fixture = makeStore();
    const embeddingService = embedder();
    vi.mocked(embeddingService.embed).mockResolvedValue(new Float32Array());
    const result = await recallL1Candidates({ query: "!!!", topK: 3, vectorStore: fixture.store, embeddingService, includeEvidence: true });
    expect(result.evidence?.paths).toEqual({
      fts: "skipped", vector: "skipped", "native-bm25": "not-attempted", "native-hybrid": "not-attempted",
    });
    expect(fixture.searchL1Fts).not.toHaveBeenCalled();
    expect(fixture.searchL1Vector).not.toHaveBeenCalled();
    const invalid = await recallL1Candidates({ query: "", topK: 3, vectorStore: fixture.store, includeEvidence: true });
    expect(invalid.evidence?.paths).toEqual({
      fts: "not-attempted", vector: "not-attempted", "native-bm25": "not-attempted", "native-hybrid": "not-attempted",
    });
    const unavailable = await recallL1Candidates({ query, topK: 3, vectorStore: makeStore({ ftsAvailable: false }).store, includeEvidence: true });
    expect(unavailable.strategy).toBe("none");
    expect(unavailable.evidence?.paths.fts).toBe("unavailable");
    expect(unavailable.evidence?.paths.vector).toBe("unavailable");
  });

  it("retains source evidence for precomputed query vectors without an extra embedding call", async () => {
    const fixture = makeStore({ fts: [], vector: [hit("vector", 0.62)] });
    const embeddingService = embedder();
    const queryEmbedding = new Float32Array([0, 1]);
    const result = await recallL1Candidates({ query, topK: 3, vectorStore: fixture.store, embeddingService, queryEmbedding, includeEvidence: true });
    expect(embeddingService.embed).not.toHaveBeenCalled();
    expect(fixture.searchL1Vector).toHaveBeenCalledWith(queryEmbedding, 3, query);
    expect(result.evidence?.paths).toEqual({
      fts: "empty", vector: "returned", "native-bm25": "not-attempted", "native-hybrid": "not-attempted",
    });
    expect(result.evidence?.candidates[0].sources).toEqual([
      { source: "vector", rank: 1, score: 0.62, scoreKind: "vector-store-score" },
    ]);
  });

  it("keeps native hybrid results opaque and does not make extra requests", async () => {
    const native = [hit("fused", 1 / 61 + 1 / 62)];
    const fixture = makeStore({ capabilities: { nativeHybridSearch: true }, native });
    const embeddingService = embedder();
    const filter = { userId: "user-1", sessionId: "session-1" };
    const result = await recallL1Candidates({ query, topK: 3, vectorStore: fixture.store, embeddingService, filter, includeEvidence: true });
    expect(result.hits).toBe(native);
    expect(result.strategy).toBe("hybrid");
    expect(result.evidence).toEqual({
      paths: { fts: "not-attempted", vector: "not-attempted", "native-bm25": "not-attempted", "native-hybrid": "returned" },
      candidates: [
        { recordId: "fused", rank: 1, sources: [
          { source: "native-hybrid", rank: 1, score: native[0].score, scoreKind: "native-hybrid-opaque" },
        ] },
      ],
    });
    expect(fixture.searchL1Hybrid).toHaveBeenCalledExactlyOnceWith({ query, topK: 3, filter });
    expect(fixture.searchL1Vector).not.toHaveBeenCalled();
    expect(fixture.searchL1Fts).not.toHaveBeenCalled();
    expect(embeddingService.embed).not.toHaveBeenCalled();
  });

  it("labels native BM25 separately and retains native path precedence", async () => {
    const fixture = makeStore({ capabilities: { nativeBm25Search: true, nativeHybridSearch: true }, fts: [hit("bm25", 0.03)] });
    const result = await recallL1Candidates({ query, topK: 3, vectorStore: fixture.store, includeEvidence: true });
    expect(result.strategy).toBe("fts");
    expect(result.evidence?.paths["native-bm25"]).toBe("returned");
    expect(result.evidence?.candidates[0].sources).toEqual([
      { source: "native-bm25", rank: 1, score: 0.03, scoreKind: "bm25-derived" },
    ]);
    expect(fixture.searchL1Fts).toHaveBeenCalledExactlyOnceWith(query, 3);
    expect(fixture.searchL1Hybrid).not.toHaveBeenCalled();
    expect(fixture.searchL1Vector).not.toHaveBeenCalled();
  });

  it.each(["native-bm25", "native-hybrid"] as const)("propagates %s exceptions", async (source) => {
    const fixture = makeStore({
      capabilities: { nativeBm25Search: source === "native-bm25", nativeHybridSearch: source === "native-hybrid" },
    });
    const search = source === "native-bm25" ? fixture.searchL1Fts : fixture.searchL1Hybrid;
    search.mockRejectedValue(new Error("native unavailable"));
    const params = { query, topK: 3, vectorStore: fixture.store };
    await expect(recallL1Candidates(params)).rejects.toThrow("native unavailable");
    await expect(recallL1Candidates({ ...params, includeEvidence: true })).rejects.toThrow("native unavailable");
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("preserves actual SQLite FTS5 low score for exact matches before RRF", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE memories USING fts5(content, id UNINDEXED)");
      const insert = db.prepare("INSERT INTO memories(content, id) VALUES (?, ?)");
      ["project status", "project status summary", "weekend hiking"].forEach((text, i) => {
        insert.run(tokenizeForFts(text), String(i));
      });
      const search = db.prepare("SELECT id, content, bm25(memories) AS rank FROM memories WHERE memories MATCH ? ORDER BY rank LIMIT ?");
      const fixture = makeStore({ capabilities: { vectorSearch: false } });
      fixture.searchL1Fts.mockImplementation((q, limit) => (
        search.all(q, limit ?? 5) as Array<{ id: string; content: string; rank: number }>
      ).map(r => hit(r.id, bm25RankToScore(r.rank), r.content)));
      const result = await recallL1Candidates({ query, topK: 5, vectorStore: fixture.store, includeEvidence: true });
      expect(result.hits[0].record_id).toBe("0");
      expect(result.hits[0].score).toBeGreaterThan(0);
      expect(result.hits[0].score).toBeLessThan(0.00001);
      expect(result.evidence?.candidates[0].sources[0].score).toBe(result.hits[0].score);
      expect(result.evidence?.paths.fts).toBe("returned");
      expect(result.evidence?.paths.vector).toBe("unavailable");
    } finally {
      db.close();
    }
  });
});
