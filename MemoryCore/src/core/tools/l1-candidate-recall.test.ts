import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { recallL1Candidates } from "./l1-candidate-recall.js";
import type { EmbeddingService } from "../store/embedding.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import type { IMemoryStore, L1FtsResult, L1SearchResult, StoreCapabilities } from "../store/types.js";

function makeHit(recordId: string, score: number, content = `content-${recordId}`): L1SearchResult {
  return {
    record_id: recordId,
    content,
    type: "work_fact",
    priority: 80,
    scene_name: "general",
    score,
    timestamp_str: "2026-12-01T00:00:00Z",
    timestamp_start: "2026-12-01T00:00:00Z",
    timestamp_end: "2026-12-01T00:00:00Z",
    version: 1,
    session_key: "sess-key",
    session_id: "sess-1",
    team_id: "team-1",
    task_id: "",
    user_id: "user-1",
    agent_id: "agent-1",
    metadata_json: "{}",
  };
}

function makeMockEmbeddingService(): EmbeddingService {
  return {
    embed: vi.fn(async () => new Float32Array([1, 0, 0])),
    embedBatch: vi.fn(async (texts: string[]) => texts.map(() => new Float32Array([1, 0, 0]))),
    getDimensions: () => 3,
    getProviderInfo: () => ({ provider: "openai", model: "text-embedding-3-small" }),
    isReady: () => true,
    startWarmup: () => {},
  };
}

function makeMockStore(opts: {
  capabilities?: Partial<StoreCapabilities>;
  ftsAvailable?: boolean;
  ftsHits?: L1FtsResult[];
  vecHits?: L1SearchResult[];
  hybridHits?: L1SearchResult[];
}): IMemoryStore {
  const caps: StoreCapabilities = {
    vectorSearch: true,
    ftsSearch: true,
    nativeHybridSearch: false,
    nativeBm25Search: false,
    sparseVectors: false,
    profileRows: false,
    ...opts.capabilities,
  };

  return {
    getCapabilities: () => caps,
    isFtsAvailable: () => opts.ftsAvailable ?? true,
    searchL1Fts: vi.fn(async () => opts.ftsHits ?? []),
    searchL1Vector: vi.fn(async () => opts.vecHits ?? []),
    ...(caps.nativeHybridSearch
      ? { searchL1Hybrid: vi.fn(async () => opts.hybridHits ?? []) }
      : {}),
  } as unknown as IMemoryStore;
}

describe("recallL1Candidates pre-RRF minScore filtering", () => {
  it("drops low-score vector and FTS hits before RRF fusion", async () => {
    const store = makeMockStore({
      vecHits: [makeHit("vec-noise", 0.15)],
      ftsHits: [makeHit("fts-noise", 0.05)],
    });

    const result = await recallL1Candidates({
      query: "unrelated query",
      topK: 5,
      vectorStore: store,
      embeddingService: makeMockEmbeddingService(),
      minScore: 0.3,
    });

    expect(result.hits).toEqual([]);
  });

  it("preserves high-similarity hits whose post-RRF fused score is below minScore while dropping noise", async () => {
    const store = makeMockStore({
      vecHits: [makeHit("high-vec", 0.85), makeHit("low-vec", 0.15)],
      ftsHits: [makeHit("high-fts", 0.80), makeHit("low-fts", 0.05)],
    });

    // RRF scores for rank 0/1 are ~0.0164 (well below minScore=0.5);
    // filtering MUST happen pre-fusion so high-similarity items survive.
    const result = await recallL1Candidates({
      query: "project deadline",
      topK: 5,
      vectorStore: store,
      embeddingService: makeMockEmbeddingService(),
      minScore: 0.5,
    });

    expect(result.strategy).toBe("hybrid");
    expect(result.hits.map((h) => h.record_id)).toEqual(["high-fts", "high-vec"]);
    expect(result.hits[0].score).toBeLessThan(0.05);
  });

  it("switches to single-leg strategy when only one leg survives filtering", async () => {
    const vecOnlyStore = makeMockStore({
      vecHits: [makeHit("vec-good", 0.72)],
      ftsHits: [makeHit("fts-noise", 0.05)],
    });
    const vecRes = await recallL1Candidates({
      query: "semantic match",
      topK: 5,
      vectorStore: vecOnlyStore,
      embeddingService: makeMockEmbeddingService(),
      minScore: 0.3,
    });
    expect(vecRes.strategy).toBe("embedding");
    expect(vecRes.hits.map((h) => h.record_id)).toEqual(["vec-good"]);

    const ftsOnlyStore = makeMockStore({
      vecHits: [makeHit("vec-noise", 0.12)],
      ftsHits: [makeHit("fts-good", 0.78)],
    });
    const ftsRes = await recallL1Candidates({
      query: "exact keyword match",
      topK: 5,
      vectorStore: ftsOnlyStore,
      embeddingService: makeMockEmbeddingService(),
      minScore: 0.3,
    });
    expect(ftsRes.strategy).toBe("fts");
    expect(ftsRes.hits.map((h) => h.record_id)).toEqual(["fts-good"]);
  });

  it("disables filtering when minScore is omitted or 0 (memory-search compatibility)", async () => {
    const store = makeMockStore({
      vecHits: [makeHit("vec-low", 0.12)],
      ftsHits: [makeHit("fts-low", 0.02)],
    });

    const omitted = await recallL1Candidates({
      query: "anything",
      topK: 5,
      vectorStore: store,
      embeddingService: makeMockEmbeddingService(),
    });
    expect(omitted.hits.map((h) => h.record_id)).toEqual(["fts-low", "vec-low"]);

    const zero = await recallL1Candidates({
      query: "anything",
      topK: 5,
      vectorStore: store,
      embeddingService: makeMockEmbeddingService(),
      minScore: 0,
    });
    expect(zero.hits.map((h) => h.record_id)).toEqual(["fts-low", "vec-low"]);
  });

  it("filters nativeBm25Search hits using BM25 score or lexical similarity fallback", async () => {
    const store = makeMockStore({
      capabilities: { nativeBm25Search: true, vectorSearch: false },
      ftsHits: [
        makeHit("bm25-good", 0.65, "unrelated wording with high bm25"),
        makeHit("bm25-exact-clamped", 0.000002, "Project Status"),
        makeHit("bm25-noise", 0.1, "weekend hiking trip"),
      ],
    });

    const filtered = await recallL1Candidates({
      query: "project status",
      topK: 5,
      vectorStore: store,
      minScore: 0.3,
    });
    expect(filtered.strategy).toBe("fts");
    expect(filtered.hits.map((h) => h.record_id)).toEqual(["bm25-good", "bm25-exact-clamped"]);
  });

  it("does NOT filter nativeHybridSearch server-side RRF scores", async () => {
    const store = makeMockStore({
      capabilities: { nativeHybridSearch: true },
      hybridHits: [makeHit("tcvdb-1", 0.0328), makeHit("tcvdb-2", 0.0164)],
    });

    const result = await recallL1Candidates({
      query: "tcvdb hybrid",
      topK: 5,
      vectorStore: store,
      minScore: 0.5,
    });

    expect(result.strategy).toBe("hybrid");
    expect(result.hits.map((h) => h.record_id)).toEqual(["tcvdb-1", "tcvdb-2"]);
  });

  it("handles exact threshold boundary, NaN scores, and literal exact match at minScore=1.0", async () => {
    const store = makeMockStore({
      vecHits: [makeHit("vec-exact", 0.3), makeHit("vec-nan", Number.NaN)],
      ftsHits: [
        makeHit("fts-literal", 0.000002, "  Boundary   Query "),
        makeHit("fts-noise", 0.000004, "totally unrelated sentence"),
        makeHit("fts-nan", Number.NaN, "another unrelated text"),
      ],
    });

    const at03 = await recallL1Candidates({
      query: "boundary query",
      topK: 5,
      vectorStore: store,
      embeddingService: makeMockEmbeddingService(),
      minScore: 0.3,
    });
    expect(at03.hits.map((h) => h.record_id)).toEqual(
      expect.arrayContaining(["vec-exact", "fts-literal"]),
    );
    expect(at03.hits.map((h) => h.record_id)).not.toContain("vec-nan");
    expect(at03.hits.map((h) => h.record_id)).not.toContain("fts-noise");
    expect(at03.hits.map((h) => h.record_id)).not.toContain("fts-nan");

    const at10 = await recallL1Candidates({
      query: "boundary query",
      topK: 5,
      vectorStore: store,
      embeddingService: makeMockEmbeddingService(),
      minScore: 1.0,
    });
    expect(at10.hits.map((h) => h.record_id)).toEqual(["fts-literal"]);
  });

  it("retains literal and high-overlap FTS5 matches when IDF clamps on majority-document terms (3-row & 20-row SQLite FTS5)", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tdb-recall-idf-"));
    const store = new VectorStore(path.join(tmpDir, "vectors.db"), 0);
    await store.init();

    try {
      const baseRecord = {
        type: "work_fact" as const,
        priority: 80,
        scene_name: "general",
        source_message_ids: [],
        metadata: {},
        timestamps: ["2026-12-01T00:00:00Z"],
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
        sessionKey: "sess-key",
        sessionId: "sess-1",
        teamId: "team-1",
        userId: "user-1",
        agentId: "agent-1",
      };

      // Case 1: 3-record reproducer from PR #2084 review ("project status", "project status summary", "weekend hiking")
      store.upsertL1({ ...baseRecord, id: "r1", content: "project status" }, undefined);
      store.upsertL1({ ...baseRecord, id: "r2", content: "project status summary" }, undefined);
      store.upsertL1({ ...baseRecord, id: "r3", content: "weekend hiking" }, undefined);

      const threeDocExact = await recallL1Candidates({
        query: "project status",
        topK: 5,
        vectorStore: store,
        minScore: 0.3,
      });
      expect(threeDocExact.strategy).toBe("fts");
      expect(threeDocExact.hits.map((h) => h.record_id)).toEqual(["r1", "r2"]);

      const threeDocStrict = await recallL1Candidates({
        query: "project status",
        topK: 5,
        vectorStore: store,
        minScore: 0.5,
      });
      expect(threeDocStrict.hits.map((h) => h.record_id)).toEqual(["r1", "r2"]);

      // Case 2: Larger corpus (N=20) where majority of documents (15/20) contain "project" and "status"
      for (let i = 0; i < 13; i++) {
        store.upsertL1(
          {
            ...baseRecord,
            id: `noise-majority-${i}`,
            content: `weekly project status report covers unrelated deployment metrics infrastructure alert number ${i}`,
          },
          undefined,
        );
      }
      for (let i = 0; i < 4; i++) {
        store.upsertL1(
          {
            ...baseRecord,
            id: `other-${i}`,
            content: `team lunch menu preference item ${i}`,
          },
          undefined,
        );
      }

      const majorityRes = await recallL1Candidates({
        query: "project status",
        topK: 10,
        vectorStore: store,
        minScore: 0.3,
      });
      expect(majorityRes.hits.map((h) => h.record_id)).toEqual(["r1", "r2"]);

      // Unrelated query still produces 0 hits
      const unrelated = await recallL1Candidates({
        query: "espresso machine calibration",
        topK: 5,
        vectorStore: store,
        minScore: 0.3,
      });
      expect(unrelated.hits).toEqual([]);
    } finally {
      store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("filters shared-token noise (score=0) while keeping genuine matches in real SQLite FTS5 (N=20)", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tdb-recall-fts-"));
    const store = new VectorStore(path.join(tmpDir, "vectors.db"), 0);
    await store.init();

    try {
      const baseRecord = {
        type: "work_fact" as const,
        priority: 80,
        scene_name: "general",
        source_message_ids: [],
        metadata: {},
        timestamps: ["2026-12-01T00:00:00Z"],
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
        sessionKey: "sess-key",
        sessionId: "sess-1",
        teamId: "team-1",
        userId: "user-1",
        agentId: "agent-1",
      };

      // Insert 1 relevant record + 19 unrelated records sharing only the common token "用户"
      store.upsertL1(
        {
          ...baseRecord,
          id: "rec-relevant",
          content: "用户 喜欢 使用 PostgreSQL 进行 向量 检索",
        },
        undefined,
      );
      for (let i = 0; i < 19; i++) {
        store.upsertL1(
          {
            ...baseRecord,
            id: `rec-noise-${i}`,
            content: `用户 今日 完成 常规 巡检 任务 编号 ${i}`,
          },
          undefined,
        );
      }

      // Query sharing only "用户" with rec-noise-* should return 0 hits when minScore=0.3
      const unrelated = await recallL1Candidates({
        query: "用户 购买了 机械键盘 和 显示器",
        topK: 5,
        vectorStore: store,
        minScore: 0.3,
      });
      expect(unrelated.hits).toEqual([]);

      // Even short 3-token shared-common-word noise (Jaccard = 1/5 = 0.20 < 0.3) is filtered out
      store.upsertL1(
        {
          ...baseRecord,
          id: "rec-short-noise",
          content: "用户 喜欢 咖啡",
        },
        undefined,
      );
      const shortUnrelated = await recallL1Candidates({
        query: "用户 住在 北京",
        topK: 5,
        vectorStore: store,
        minScore: 0.3,
      });
      expect(shortUnrelated.hits).toEqual([]);

      // Query matching actual content survives minScore=0.3
      const relevant = await recallL1Candidates({
        query: "用户 偏爱 PostgreSQL 向量 检索",
        topK: 5,
        vectorStore: store,
        minScore: 0.3,
      });
      expect(relevant.hits.length).toBeGreaterThanOrEqual(1);
      expect(relevant.hits[0].record_id).toBe("rec-relevant");
    } finally {
      store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
