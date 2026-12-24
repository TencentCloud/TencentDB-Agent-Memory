import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../config.js";
import type { StorageAdapter } from "../storage/adapter.js";
import type { EmbeddingService } from "../store/embedding.js";
import type { IMemoryStore, L1FtsResult, L1SearchResult } from "../store/types.js";
import { performAutoRecall } from "./auto-recall.js";

function hit(record_id: string, score: number): L1SearchResult {
  return {
    record_id,
    content: record_id,
    type: "fact",
    priority: 1,
    scene_name: "",
    score,
    timestamp_str: "",
    timestamp_start: "",
    timestamp_end: "",
    version: 1,
    session_key: "session",
    session_id: "session",
    team_id: "team",
    task_id: "task",
    user_id: "user",
    agent_id: "agent",
    metadata_json: "{}",
  };
}

function setupSearch(options: {
  fts?: L1FtsResult[];
  vector?: L1SearchResult[];
  native?: L1SearchResult[];
  threshold?: number;
} = {}) {
  const searchL1Hybrid = vi.fn(async () => options.native ?? []);
  const vectorStore = {
    getCapabilities: () => ({ nativeHybridSearch: options.native !== undefined }),
    isFtsAvailable: () => true,
    searchL1Fts: vi.fn(async () => options.fts ?? []),
    searchL1Vector: vi.fn(async () => options.vector ?? []),
    searchL1Hybrid,
  } as unknown as IMemoryStore;
  const embed = vi.fn(async () => new Float32Array([1, 0]));
  const embeddingService = { embed } as unknown as EmbeddingService;
  const storage = {
    readFile: async () => null,
    getBackend: () => ({}),
  } as unknown as StorageAdapter;
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const cfg = parseConfig({ recall: { scoreThreshold: options.threshold } });
  const recall = performAutoRecall({
    userText: "memory question",
    actorId: "test",
    sessionKey: "session",
    cfg,
    pluginDataDir: "",
    logger,
    vectorStore,
    embeddingService,
    storage,
  });

  return { cfg, recall, logger, searchL1Hybrid, embed };
}

describe("hybrid auto-recall score threshold", () => {
  it("keeps and counts only vectors that pass the default threshold", async () => {
    const { cfg, recall, logger } = setupSearch({
      vector: [hit("strong-vector", 0.8), hit("weak-vector", 0.2)],
    });

    expect(cfg.recall.strategy).toBe("hybrid");
    expect(cfg.recall.scoreThreshold).toBe(0.3);
    const result = await recall;
    expect.soft(result?.recalledL1Memories?.map((memory) => memory.content)).toEqual(["strong-vector"]);
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("Got 2 candidates, kept 1 after threshold=0.3"));
    expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/Recall timing:.*\bvec=\d+ms\/1hits\b/));
  });

  it("keeps keyword hits in keyword rank order when all vectors are filtered", async () => {
    const { recall, logger } = setupSearch({
      fts: [hit("keyword-only", 0.25), hit("shared-low-vector", 0.2)],
      vector: [hit("shared-low-vector", 0.29), hit("other-low-vector", 0.2)],
    });

    const contents = (await recall)?.recalledL1Memories?.map((memory) => memory.content);
    expect.soft(contents).toEqual(["keyword-only", "shared-low-vector"]);
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("Got 2 candidates, kept 0 after threshold=0.3"));
    expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/Recall timing:.*\bfts=\d+ms\/2hits,vec=\d+ms\/0hits\b/));
  });

  it("keeps a vector candidate whose score equals the configured threshold", async () => {
    const { recall } = setupSearch({ vector: [hit("at-threshold", 0.3)] });

    expect((await recall)?.recalledL1Memories?.map((memory) => memory.content)).toEqual(["at-threshold"]);
  });

  it("uses a custom threshold for vector candidates", async () => {
    const { recall } = setupSearch({
      threshold: 0.7,
      vector: [hit("strong-vector", 0.8), hit("below-custom-threshold", 0.6)],
    });

    expect((await recall)?.recalledL1Memories?.map((memory) => memory.content)).toEqual(["strong-vector"]);
  });

  it("returns no memories when all vector candidates are filtered and there are no keyword hits", async () => {
    const { recall } = setupSearch({ threshold: 0.7, vector: [hit("weak-vector", 0.6)] });

    expect(await recall).toBeUndefined();
  });

  it("keeps the result and score from native hybrid search", async () => {
    const { recall, searchL1Hybrid, embed } = setupSearch({ native: [hit("native-result", 0.1)] });

    expect((await recall)?.recalledL1Memories).toEqual([
      { content: "native-result", score: 0.1, type: "fact" },
    ]);
    expect(searchL1Hybrid).toHaveBeenCalledOnce();
    expect(embed).not.toHaveBeenCalled();
  });
});
