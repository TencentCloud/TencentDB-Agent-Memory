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

  it("exempts FTS-only small corpus (N <= 2) from FTS threshold while filtering N >= 3", async () => {
    const smallStore = makeStore({
      l1Count: 2,
      capabilities: { vectorSearch: false },
      searchFts: () => [makeHit("old-small", 0.000004)],
    });
    const llmRunSmall = vi.fn(async () =>
      JSON.stringify([{ record_id: "new-1", action: "skip", target_ids: [] }]),
    );

    const smallRes = await batchDedup({
      memories: [makeMemory("new-1", "Duplicate in 2-row DB")],
      config: {},
      vectorStore: smallStore,
      llmRunner: { run: llmRunSmall },
    });
    expect(llmRunSmall).toHaveBeenCalledTimes(1);
    expect(smallRes[0].action).toBe("skip");

    const largeStore = makeStore({
      l1Count: 10,
      capabilities: { vectorSearch: false },
      searchFts: () => [makeHit("old-zero", 0)],
    });
    const llmRunLarge = vi.fn(async () => "[]");

    const largeRes = await batchDedup({
      memories: [makeMemory("new-2", "Unrelated in 10-row DB")],
      config: {},
      vectorStore: largeStore,
      llmRunner: { run: llmRunLarge },
    });
    expect(llmRunLarge).not.toHaveBeenCalled();
    expect(largeRes[0].action).toBe("store");
  });

  it("activates skipFtsMinScore when embedBatch fails on a small corpus (N = 2)", async () => {
    const store = makeStore({
      l1Count: 2,
      searchFts: () => [makeHit("old-small", 0.000004)],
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

    const res = await batchDedup({
      memories: [makeMemory("new-1", "Duplicate when embedding fails")],
      config: {},
      vectorStore: store,
      embeddingService: failingEmbedder,
      llmRunner: { run: llmRun },
    });

    expect(llmRun).toHaveBeenCalledTimes(1);
    expect(res[0].action).toBe("skip");
  });

  it("parses and validates conflictRecallMinScore across MemoryConfig, GatewayConfig, and TDAI_DEDUP_MIN_SCORE", () => {
    expect(DEFAULT_CONFLICT_RECALL_MIN_SCORE).toBe(0.3);
    expect(normalizeConflictRecallMinScore(undefined)).toBe(0.3);
    expect(normalizeConflictRecallMinScore(0)).toBe(0);
    expect(normalizeConflictRecallMinScore(1)).toBe(1);
    expect(normalizeConflictRecallMinScore(-0.1)).toBe(0.3);
    expect(normalizeConflictRecallMinScore(1.5)).toBe(0.3);
    expect(normalizeConflictRecallMinScore(Number.NaN)).toBe(0.3);

    expect(parseMemoryConfig({}).embedding.conflictRecallMinScore).toBe(0.3);
    expect(parseMemoryConfig({ embedding: { conflictRecallMinScore: 0 } }).embedding.conflictRecallMinScore).toBe(0);
    expect(parseMemoryConfig({ embedding: { conflictRecallMinScore: 0.65 } }).embedding.conflictRecallMinScore).toBe(0.65);
    expect(parseMemoryConfig({ embedding: { conflictRecallMinScore: -0.5 } }).embedding.conflictRecallMinScore).toBe(0.3);
    expect(parseMemoryConfig({ embedding: { conflictRecallMinScore: 1.2 } }).embedding.conflictRecallMinScore).toBe(0.3);

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tdb-gw-cfg-"));
    tempDirs.push(tmpDir);
    const missingCfg = path.join(tmpDir, "nonexistent-gateway.yaml");
    vi.stubEnv("TDAI_GATEWAY_CONFIG", missingCfg);
    vi.stubEnv("TDAI_DATA_DIR", tmpDir);

    // Default without env
    vi.stubEnv("TDAI_DEDUP_MIN_SCORE", "");
    expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(0.3);

    // Explicit "0" via env disables filtering
    vi.stubEnv("TDAI_DEDUP_MIN_SCORE", "0");
    expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(0);

    // Valid float via env
    vi.stubEnv("TDAI_DEDUP_MIN_SCORE", "0.55");
    expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(0.55);

    // Malformed / out-of-range env strings safely fall back
    for (const bad of ["-0.1", "1.5", "abc", "0.5abc"]) {
      vi.stubEnv("TDAI_DEDUP_MIN_SCORE", bad);
      expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(0.3);
    }

    // Top-level embedding.conflictRecallMinScore in YAML is spliced and env still overrides it
    const yamlPath = path.join(tmpDir, "gateway.yaml");
    writeFileSync(yamlPath, "embedding:\n  conflictRecallMinScore: 0.45\n", "utf8");
    vi.stubEnv("TDAI_GATEWAY_CONFIG", yamlPath);
    vi.stubEnv("TDAI_DEDUP_MIN_SCORE", "");
    expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(0.45);
    vi.stubEnv("TDAI_DEDUP_MIN_SCORE", "0.6");
    expect(loadGatewayConfig().memory.embedding.conflictRecallMinScore).toBe(0.6);
  });
});
