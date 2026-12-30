import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CONFLICT_RECALL_MIN_SCORE,
  normalizeConflictRecallMinScore,
  parseConfig as parseMemoryConfig,
} from "../../config.js";
import { loadGatewayConfig } from "../../gateway/config.js";
import type { EmbeddingService } from "../store/embedding.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import type { IMemoryStore, L1FtsResult, L1SearchResult, StoreCapabilities } from "../store/types.js";
import type { LLMRunner } from "../types.js";
import { batchDedup } from "./l1-dedup.js";
import type { ExtractedMemory } from "./l1-writer.js";

function makeMemory(id: string, content: string): ExtractedMemory & { record_id: string } {
  return {
    record_id: id,
    content,
    type: "work_fact",
    priority: 80,
    scene_name: "general",
    source_message_ids: ["m1"],
    metadata: {},
  };
}

function makeHit(recordId: string, score: number, content = `existing-${recordId}`): L1SearchResult {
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

function makeEmbeddingService(overrides?: Partial<EmbeddingService>): EmbeddingService {
  return {
    embed: vi.fn(async () => new Float32Array([1, 0, 0])),
    embedBatch: vi.fn(async (texts: string[]) => texts.map(() => new Float32Array([1, 0, 0]))),
    getDimensions: () => 3,
    getProviderInfo: () => ({ provider: "openai", model: "text-embedding-3-small" }),
    isReady: () => true,
    startWarmup: () => {},
    ...overrides,
  };
}

function makeStore(opts: {
  l1Count: number;
  capabilities?: Partial<StoreCapabilities>;
  ftsAvailable?: boolean;
  searchFts?: (query: string) => L1FtsResult[];
  searchVec?: (queryText?: string) => L1SearchResult[];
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
    countL1: vi.fn(async () => opts.l1Count),
    isFtsAvailable: () => opts.ftsAvailable ?? true,
    getCapabilities: () => caps,
    searchL1Fts: vi.fn(async (q: string) => opts.searchFts?.(q) ?? []),
    searchL1Vector: vi.fn(async (_v: Float32Array, _k?: number, q?: string) => opts.searchVec?.(q) ?? []),
  } as unknown as IMemoryStore;
}

describe("batchDedup similarity threshold (#2068)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips LLM calls when all recalled candidates fall below threshold (Issue #2068 repro)", async () => {
    const store = makeStore({
      l1Count: 25,
      searchVec: () => [makeHit("old-1", 0.18), makeHit("old-2", 0.24)],
      searchFts: () => [makeHit("old-3", 0)],
    });
    const llmRun = vi.fn(async () => "[]");
    const llmRunner: LLMRunner = { run: llmRun };

    const decisions = await batchDedup({
      memories: [makeMemory("new-1", "User bought a new espresso machine")],
      config: {},
      vectorStore: store,
      embeddingService: makeEmbeddingService(),
      llmRunner,
    });

    expect(llmRun).not.toHaveBeenCalled();
    expect(decisions).toEqual([
      { record_id: "new-1", action: "store", target_ids: [] },
    ]);
  });

  it("calls LLM when a genuine duplicate exceeds default (0.3) and explicit (0.5) threshold", async () => {
    const store = makeStore({
      l1Count: 25,
      searchVec: () => [makeHit("old-dup", 0.88, "User uses PostgreSQL 16")],
      searchFts: () => [makeHit("old-dup", 0.82, "User uses PostgreSQL 16")],
    });
    const llmRun = vi.fn(async () =>
      JSON.stringify([
        {
          record_id: "new-dup",
          action: "merge",
          target_ids: ["old-dup"],
          merged_content: "User uses PostgreSQL 16 with pgvector",
          merged_type: "work_fact",
          merged_priority: 85,
          merged_timestamps: ["2026-12-01T00:00:00Z"],
        },
      ]),
    );

    const defaultRes = await batchDedup({
      memories: [makeMemory("new-dup", "User uses pgvector on PostgreSQL 16")],
      config: {},
      vectorStore: store,
      embeddingService: makeEmbeddingService(),
      llmRunner: { run: llmRun },
    });
    expect(llmRun).toHaveBeenCalledTimes(1);
    expect(defaultRes[0].action).toBe("merge");
    expect(defaultRes[0].target_ids).toEqual(["old-dup"]);

    llmRun.mockClear();
    const explicitRes = await batchDedup({
      memories: [makeMemory("new-dup", "User uses pgvector on PostgreSQL 16")],
      config: {},
      vectorStore: store,
      embeddingService: makeEmbeddingService(),
      conflictRecallMinScore: 0.5,
      llmRunner: { run: llmRun },
    });
    expect(llmRun).toHaveBeenCalledTimes(1);
    expect(explicitRes[0].action).toBe("merge");
  });

  it("short-circuits 0-candidate memories in a partial batch and preserves output order", async () => {
    const store = makeStore({
      l1Count: 25,
      searchVec: (q) => {
        if (q?.includes("duplicate")) {
          return [makeHit("old-dup", 0.91, "Existing duplicate memory")];
        }
        return [makeHit("old-noise", 0.14, "Unrelated memory")];
      },
      searchFts: () => [],
    });

    let capturedPrompt = "";
    const llmRun = vi.fn(async (params: { prompt: string }) => {
      capturedPrompt = params.prompt;
      return JSON.stringify([
        {
          record_id: "new-2",
          action: "merge",
          target_ids: ["old-dup"],
          merged_content: "Merged duplicate content",
          merged_type: "work_fact",
          merged_priority: 85,
          merged_timestamps: ["2026-12-01T00:00:00Z"],
        },
      ]);
    });

    const decisions = await batchDedup({
      memories: [
        makeMemory("new-1", "First unrelated fact"),
        makeMemory("new-2", "This is a duplicate fact"),
        makeMemory("new-3", "Third unrelated fact"),
      ],
      config: {},
      vectorStore: store,
      embeddingService: makeEmbeddingService(),
      conflictRecallMinScore: 0.3,
      llmRunner: { run: llmRun },
    });

    expect(llmRun).toHaveBeenCalledTimes(1);
    expect(capturedPrompt).toContain("new-2");
    expect(capturedPrompt).not.toContain("new-1");
    expect(capturedPrompt).not.toContain("new-3");
    expect(decisions).toEqual([
      { record_id: "new-1", action: "store", target_ids: [] },
      {
        record_id: "new-2",
        action: "merge",
        target_ids: ["old-dup"],
        merged_content: "Merged duplicate content",
        merged_type: "work_fact",
        merged_priority: 85,
        merged_timestamps: ["2026-12-01T00:00:00Z"],
      },
      { record_id: "new-3", action: "store", target_ids: [] },
    ]);
  });

  it("allows disabling filtering completely when conflictRecallMinScore is 0", async () => {
    const store = makeStore({
      l1Count: 25,
      searchVec: () => [makeHit("old-low", 0.1)],
      searchFts: () => [],
    });
    const llmRun = vi.fn(async () =>
      JSON.stringify([{ record_id: "new-1", action: "store", target_ids: [] }]),
    );

    await batchDedup({
      memories: [makeMemory("new-1", "Some memory")],
      config: {},
      vectorStore: store,
      embeddingService: makeEmbeddingService(),
      conflictRecallMinScore: 0,
      llmRunner: { run: llmRun },
    });

    expect(llmRun).toHaveBeenCalledTimes(1);
  });

  it("deduplicates literal & high-overlap FTS-only matches when majority of docs share query terms (3-row & 20-row SQLite FTS5)", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tdb-dedup-fts-idf-"));
    tempDirs.push(tmpDir);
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

      // 3-record reproducer from PR #2084 review ("project status", "project status summary", "weekend hiking")
      store.upsertL1({ ...baseRecord, id: "r1", content: "project status" }, undefined);
      store.upsertL1({ ...baseRecord, id: "r2", content: "project status summary" }, undefined);
      store.upsertL1({ ...baseRecord, id: "r3", content: "weekend hiking" }, undefined);

      let capturedPrompt = "";
      const llmRun = vi.fn(async (params: { prompt: string }) => {
        capturedPrompt = params.prompt;
        return JSON.stringify([{ record_id: "new-dup", action: "skip", target_ids: [] }]);
      });

      const threeDocRes = await batchDedup({
        memories: [makeMemory("new-dup", "project status")],
        config: {},
        vectorStore: store,
        llmRunner: { run: llmRun },
      });
      expect(llmRun).toHaveBeenCalledTimes(1);
      expect(capturedPrompt).toContain("r1");
      expect(capturedPrompt).toContain("r2");
      expect(threeDocRes[0].action).toBe("skip");

      // Unrelated memory on the same FTS-only store skips LLM
      llmRun.mockClear();
      const unrelatedRes = await batchDedup({
        memories: [makeMemory("new-unrelated", "espresso machine calibration")],
        config: {},
        vectorStore: store,
        llmRunner: { run: llmRun },
      });
      expect(llmRun).not.toHaveBeenCalled();
      expect(unrelatedRes[0].action).toBe("store");

      // Expand to 20 records where 15/20 share "project" & "status" (IDF remains clamped near 0)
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

      llmRun.mockClear();
      capturedPrompt = "";
      const majorityRes = await batchDedup({
        memories: [makeMemory("new-dup-20", "project status")],
        config: {},
        vectorStore: store,
        llmRunner: { run: llmRun },
      });
      expect(llmRun).toHaveBeenCalledTimes(1);
      expect(capturedPrompt).toContain("r1");
      expect(capturedPrompt).toContain("r2");
      expect(capturedPrompt).not.toContain("noise-majority-0");
      expect(majorityRes[0].action).toBe("skip");
    } finally {
      store.close();
    }
  });

  it("preserves exact-duplicate FTS hits and drops unrelated hits when embedBatch fails", async () => {
    const store = makeStore({
      l1Count: 10,
      searchFts: (q) =>
        q.includes("project")
          ? [makeHit("old-exact", 0.000002, "project status")]
          : [makeHit("old-noise", 0, "unrelated coffee purchase")],
      searchVec: () => [],
    });
    const failingEmbedder = makeEmbeddingService({
      embedBatch: vi.fn(async () => {
        throw new Error("embedding upstream timeout");
      }),
    });
    const llmRun = vi.fn(async () =>
      JSON.stringify([{ record_id: "new-1", action: "skip", target_ids: [] }]),
    );

    const exactRes = await batchDedup({
      memories: [makeMemory("new-1", "project status")],
      config: {},
      vectorStore: store,
      embeddingService: failingEmbedder,
      llmRunner: { run: llmRun },
    });
    expect(llmRun).toHaveBeenCalledTimes(1);
    expect(exactRes[0].action).toBe("skip");

    llmRun.mockClear();
    const noiseRes = await batchDedup({
      memories: [makeMemory("new-2", "weekend mountain cycling")],
      config: {},
      vectorStore: store,
      embeddingService: failingEmbedder,
      llmRunner: { run: llmRun },
    });
    expect(llmRun).not.toHaveBeenCalled();
    expect(noiseRes[0].action).toBe("store");
  });

  it("clamps out-of-range conflictRecallMinScore in batchDedup and logs via logger.warn", async () => {
    const store = makeStore({
      l1Count: 25,
      searchVec: () => [makeHit("old-mid", 0.8, "Different wording")],
      searchFts: () => [],
    });
    const llmRun = vi.fn(async () => "[]");
    const warn = vi.fn();

    // 1.5 clamps to 1 (strict) rather than relaxing to 0.3, so 0.8 is filtered out
    const res = await batchDedup({
      memories: [makeMemory("new-1", "User preference update")],
      config: {},
      vectorStore: store,
      embeddingService: makeEmbeddingService(),
      conflictRecallMinScore: 1.5,
      logger: { info: () => {}, warn, error: () => {}, debug: () => {} },
      llmRunner: { run: llmRun },
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("clamping to 1");
    expect(llmRun).not.toHaveBeenCalled();
    expect(res).toEqual([{ record_id: "new-1", action: "store", target_ids: [] }]);
  });

  it("parses, clamps, and warns on conflictRecallMinScore across MemoryConfig, GatewayConfig, and TDAI_DEDUP_MIN_SCORE", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(DEFAULT_CONFLICT_RECALL_MIN_SCORE).toBe(0.3);
    expect(normalizeConflictRecallMinScore(undefined)).toBe(0.3);
    expect(normalizeConflictRecallMinScore(null)).toBe(0.3);
    expect(normalizeConflictRecallMinScore(0)).toBe(0);
    expect(normalizeConflictRecallMinScore(1)).toBe(1);
    expect(warnSpy).not.toHaveBeenCalled();

    // Out-of-range finite values clamp to [0, 1] with a warning (never silently relax to 0.3)
    expect(normalizeConflictRecallMinScore(-0.1)).toBe(0);
    expect(warnSpy).toHaveBeenLastCalledWith(expect.stringContaining("clamping to 0"));
    expect(normalizeConflictRecallMinScore(1.5)).toBe(1);
    expect(warnSpy).toHaveBeenLastCalledWith(expect.stringContaining("clamping to 1"));

    // Non-finite or non-numeric values fall back with a warning
    expect(normalizeConflictRecallMinScore(Number.NaN)).toBe(0.3);
    expect(warnSpy).toHaveBeenLastCalledWith(expect.stringContaining("falling back to 0.3"));
    expect(normalizeConflictRecallMinScore(Number.POSITIVE_INFINITY)).toBe(0.3);
    expect(warnSpy).toHaveBeenLastCalledWith(expect.stringContaining("falling back to 0.3"));

    warnSpy.mockClear();
    expect(parseMemoryConfig({}).embedding.conflictRecallMinScore).toBe(0.3);
    expect(parseMemoryConfig({ embedding: { conflictRecallMinScore: 0 } }).embedding.conflictRecallMinScore).toBe(0);
    expect(parseMemoryConfig({ embedding: { conflictRecallMinScore: 0.65 } }).embedding.conflictRecallMinScore).toBe(0.65);
    expect(warnSpy).not.toHaveBeenCalled();

    expect(parseMemoryConfig({ embedding: { conflictRecallMinScore: -0.5 } }).embedding.conflictRecallMinScore).toBe(0);
    expect(parseMemoryConfig({ embedding: { conflictRecallMinScore: 1.2 } }).embedding.conflictRecallMinScore).toBe(1);
    expect(parseMemoryConfig({ embedding: { conflictRecallMinScore: "abc" } }).embedding.conflictRecallMinScore).toBe(0.3);
    expect(warnSpy).toHaveBeenCalledTimes(3);

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tdb-gw-cfg-"));
    tempDirs.push(tmpDir);
    const missingCfg = path.join(tmpDir, "nonexistent-gateway.yaml");
    vi.stubEnv("TDAI_GATEWAY_CONFIG", missingCfg);
    vi.stubEnv("TDAI_DATA_DIR", tmpDir);

    // Default without env
    warnSpy.mockClear();
    vi.stubEnv("TDAI_DEDUP_MIN_SCORE", "");
    expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(0.3);

    // Explicit "0" via env disables filtering
    vi.stubEnv("TDAI_DEDUP_MIN_SCORE", "0");
    expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(0);

    // Valid float via env
    vi.stubEnv("TDAI_DEDUP_MIN_SCORE", "0.55");
    expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(0.55);
    expect(warnSpy).not.toHaveBeenCalled();

    // Out-of-range env values clamp with a warning
    vi.stubEnv("TDAI_DEDUP_MIN_SCORE", "-0.1");
    expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(0);
    expect(warnSpy).toHaveBeenLastCalledWith(expect.stringContaining("TDAI_DEDUP_MIN_SCORE=-0.1"));

    vi.stubEnv("TDAI_DEDUP_MIN_SCORE", "1.5");
    expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(1);
    expect(warnSpy).toHaveBeenLastCalledWith(expect.stringContaining("TDAI_DEDUP_MIN_SCORE=1.5"));

    // Malformed / non-finite env strings warn and fall back
    for (const bad of ["abc", "0.5abc", "Infinity"]) {
      warnSpy.mockClear();
      vi.stubEnv("TDAI_DEDUP_MIN_SCORE", bad);
      expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(0.3);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain("TDAI_DEDUP_MIN_SCORE");
    }

    // Top-level embedding.conflictRecallMinScore in YAML is spliced, clamped when out of range, and env still overrides it
    const yamlPath = path.join(tmpDir, "gateway.yaml");
    writeFileSync(yamlPath, "embedding:\n  conflictRecallMinScore: 0.45\n", "utf8");
    vi.stubEnv("TDAI_GATEWAY_CONFIG", yamlPath);
    vi.stubEnv("TDAI_DEDUP_MIN_SCORE", "");
    warnSpy.mockClear();
    expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(0.45);
    expect(warnSpy).not.toHaveBeenCalled();
    vi.stubEnv("TDAI_DEDUP_MIN_SCORE", "0.6");
    expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(0.6);

    writeFileSync(yamlPath, "embedding:\n  conflictRecallMinScore: 1.8\n", "utf8");
    vi.stubEnv("TDAI_DEDUP_MIN_SCORE", "");
    warnSpy.mockClear();
    expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain("clamping to 1");
  });
});
