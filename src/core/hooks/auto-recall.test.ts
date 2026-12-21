import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../config.js";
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
    session_key: "session",
    session_id: "session",
    metadata_json: "{}",
  };
}

function keywordHit(record_id: string, score: number): L1FtsResult {
  return hit(record_id, score);
}

function setupSearch(options: { fts?: L1FtsResult[]; vector?: L1SearchResult[]; threshold?: number } = {}) {
  const vectorStore = {
    getCapabilities: () => ({ nativeHybridSearch: false }),
    isFtsAvailable: () => true,
    searchL1Fts: vi.fn(async () => options.fts ?? []),
    searchL1Vector: vi.fn(async () => options.vector ?? []),
  } as unknown as IMemoryStore;
  const embeddingService = {
    embed: vi.fn(async () => new Float32Array([1, 0])),
  } as unknown as EmbeddingService;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const cfg = parseConfig({});
  if (options.threshold !== undefined) cfg.recall.scoreThreshold = options.threshold;
  const recall = performAutoRecall({
    userText: "memory question",
    actorId: "test",
    sessionKey: "session",
    cfg,
    pluginDataDir: "",
    vectorStore,
    embeddingService,
    logger,
  });

  return { cfg, recall, logger };
}

describe("hybrid auto-recall score threshold", () => {
  it("uses the factory-default threshold to keep strong vectors and reject weak ones", async () => {
    const { cfg, recall, logger } = setupSearch({
      vector: [hit("strong-vector", 0.8), hit("weak-vector", 0.2)],
    });

    expect(cfg.recall.strategy).toBe("hybrid");
    expect(cfg.recall.scoreThreshold).toBe(0.3);
    const result = await recall;
    expect(result?.recalledL1Memories?.map((memory) => memory.content)).toEqual(["strong-vector"]);
    expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/Recall timing:.*\bvec=\d+ms\/1hits\b/));
  });

  it("keeps keyword hits and gives a below-threshold duplicate no vector RRF contribution", async () => {
    const { recall, logger } = setupSearch({
      fts: [keywordHit("keyword-only", 0.9), keywordHit("shared-low-vector", 0.8)],
      vector: [hit("shared-low-vector", 0.29), hit("other-low-vector", 0.2)],
    });

    const contents = (await recall)?.recalledL1Memories?.map((memory) => memory.content);
    expect(contents).toEqual(["keyword-only", "shared-low-vector"]);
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

  it("returns no memories when all candidates are below threshold", async () => {
    const { recall } = setupSearch({
      threshold: 0.7,
      vector: [hit("weak-vector", 0.6)],
    });

    expect(await recall).toBeUndefined();
  });
});
