import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createL2Runner } from "../../utils/pipeline-factory.js";
import type { MemoryTdaiConfig } from "../../config.js";
import { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import type { IMemoryStore } from "../store/types.js";
import { SceneExtractor } from "./scene-extractor.js";
import { formatSceneBlock, sceneBlockCharCount, SCENE_BLOCK_CHAR_BUDGET } from "./scene-format.js";
import type { LLMRunner, LLMRunParams } from "../types.js";

function block(
  summary: string,
  body: string,
  lastEventTime?: string,
): string {
  return formatSceneBlock(
    {
      created: "2026-01-01T00:00:00.000Z",
      updated: "2026-01-01T00:00:00.000Z",
      summary,
      heat: 1,
      ...(lastEventTime ? { last_event_time: lastEventTime } : {}),
    },
    body,
  );
}

function paddedToBudget(
  summary: string,
  prefix: string,
  lastEventTime?: string,
  budget = SCENE_BLOCK_CHAR_BUDGET,
): string {
  const base = block(summary, prefix, lastEventTime);
  const rawChars = sceneBlockCharCount(base);
  return block(summary, prefix + "x".repeat(Math.max(0, budget - rawChars)), lastEventTime);
}

function makeExtractor(
  dataDir: string,
  behave: (params: LLMRunParams) => void | Promise<void>,
  storage?: StorageAdapter,
) {
  const runner: LLMRunner = {
    async run(params) {
      await behave(params);
      return "";
    },
  };
  return new SceneExtractor({
    dataDir,
    config: {},
    maxScenes: 15,
    llmRunner: runner,
    storage,
  });
}

describe("SceneExtractor scene-block character budget (#1543)", () => {
  let dataDir: string;
  let sceneDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "scene-budget-"));
    sceneDir = join(dataDir, "scene_blocks");
    mkdirSync(sceneDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects a newly created over-budget scene, removes it and reports failure", async () => {
    const extractor = makeExtractor(dataDir, ({ workspaceDir }) => {
      writeFileSync(join(workspaceDir, "oversized.md"), block("too big", "B".repeat(2000)));
    });

    const result = await extractor.extract([
      { content: "new memory", created_at: "2026-01-01T00:00:00.000Z" },
    ]);

    expect(result.success).toBe(false);
    expect(result.memoriesProcessed).toBe(0);
    expect(result.error).toContain("scene_block_budget_exceeded");
    expect(result.error).toContain("oversized.md");
    expect(result.error).toContain(`/${SCENE_BLOCK_CHAR_BUDGET} chars`);
    expect(existsSync(join(sceneDir, "oversized.md"))).toBe(false);
  });

  it("rolls back an over-budget update to an existing scene", async () => {
    const original = block("original", "Existing valid content.");
    writeFileSync(join(sceneDir, "alpha.md"), original);
    const extractor = makeExtractor(dataDir, ({ workspaceDir }) => {
      writeFileSync(join(workspaceDir, "alpha.md"), block("rewritten", "C".repeat(2000)));
    });

    const result = await extractor.extract([
      { content: "update", created_at: "2026-01-01T00:00:00.000Z" },
    ]);

    expect(result.success).toBe(false);
    expect(result.error).toContain("alpha.md");
    expect(readFileSync(join(sceneDir, "alpha.md"), "utf-8")).toBe(original);
  });

  it("rolls back the whole batch when one scene exceeds the budget", async () => {
    const original = block("original", "Existing valid content.");
    writeFileSync(join(sceneDir, "alpha.md"), original);
    writeFileSync(join(sceneDir, "merged-away.md"), original);
    const extractor = makeExtractor(dataDir, ({ workspaceDir }) => {
      writeFileSync(join(workspaceDir, "alpha.md"), block("valid update", "Within budget."));
      writeFileSync(join(workspaceDir, "merged-away.md"), "[DELETED]");
      writeFileSync(join(workspaceDir, "beta.md"), block("too big", "D".repeat(2000)));
    });

    const result = await extractor.extract([
      { content: "batch", created_at: "2026-01-01T00:00:00.000Z" },
    ]);

    expect(result.success).toBe(false);
    expect(readFileSync(join(sceneDir, "alpha.md"), "utf-8")).toBe(original);
    expect(readFileSync(join(sceneDir, "merged-away.md"), "utf-8")).toBe(original);
    expect(existsSync(join(sceneDir, "beta.md"))).toBe(false);
  });

  it("accepts a scene exactly at the character budget", async () => {
    const atBudget = paddedToBudget("at limit", "## Section \u{1F9E0}", "2026-01-01T00:00:00.000Z");
    expect(Array.from(atBudget)).toHaveLength(SCENE_BLOCK_CHAR_BUDGET);
    const extractor = makeExtractor(dataDir, ({ workspaceDir }) => {
      writeFileSync(join(workspaceDir, "at-limit.md"), atBudget);
    });

    const result = await extractor.extract([
      { content: "boundary", created_at: "2026-01-01T00:00:00.000Z" },
    ]);

    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();
    expect(readFileSync(join(sceneDir, "at-limit.md"), "utf-8")).toBe(atBudget);
  });

  it("allows new scenes when a legacy scene is unchanged", async () => {
    const legacy = block("legacy", "L".repeat(2000));
    writeFileSync(join(sceneDir, "legacy scene.md"), legacy);
    const extractor = makeExtractor(dataDir, ({ workspaceDir }) => {
      writeFileSync(join(workspaceDir, "valid.md"), block("valid", "Small valid scene."));
    });

    const result = await extractor.extract([
      { content: "new", created_at: "2026-01-01T00:00:00.000Z" },
    ]);

    expect(result.success).toBe(true);
    expect(readFileSync(join(sceneDir, "legacy-scene.md"), "utf-8")).toBe(legacy);
    expect(existsSync(join(sceneDir, "valid.md"))).toBe(true);
  });

  it("checks the final content after system-managed META is added", async () => {
    const atBudget = paddedToBudget("at limit", "## Section");
    const extractor = makeExtractor(dataDir, ({ workspaceDir }) => {
      writeFileSync(join(workspaceDir, "at-limit.md"), atBudget);
    });

    const result = await extractor.extract([{ content: "new", created_at: "2026-01-01T00:00:00.000Z" }]);
    expect(result.error).toContain("scene_block_budget_exceeded");
    expect(existsSync(join(sceneDir, "at-limit.md"))).toBe(false);
  });

  it("fails before model execution if a listed scene cannot be snapshotted", async () => {
    const storage = new StorageAdapter(new LocalStorageBackend(dataDir));
    await storage.writeFile("scene_blocks/original.md", block("original", "Existing content."));
    vi.spyOn(storage, "readFileOrThrow").mockRejectedValueOnce(new Error("snapshot read failed"));
    const run = vi.fn();
    const result = await makeExtractor(dataDir, run, storage).extract([{ content: "update", created_at: "2026-01-01" }]);

    expect(result).toMatchObject({
      success: false,
      sceneBatchRejected: true,
      error: expect.stringContaining("scene_block_snapshot_failed"),
    });
    expect(run).not.toHaveBeenCalled();
  });

  it.each(["runner", "validation"])("restores adapter writes after a %s failure", async (stage) => {
    const storage = new StorageAdapter(new LocalStorageBackend(dataDir));
    const original = block("original", "Existing content.");
    await storage.writeFile("scene_blocks/original.md", original);
    const extractor = makeExtractor(dataDir, async () => {
      await storage.writeFile("scene_blocks/original.md", block("update", "Modified content."));
      await storage.writeFile("scene_blocks/new.md", block("new", "New content."));
      if (stage === "runner") throw new Error("runner failed");
      const read = storage.readFileOrThrow.bind(storage);
      vi.spyOn(storage, "readFileOrThrow").mockImplementation(async (key) => {
        if (key === "scene_blocks/new.md") throw new Error("validation read failed");
        return read(key);
      });
    }, storage);

    const result = await extractor.extract([{ content: "update", created_at: "2026-01-01" }]);
    expect(result).toMatchObject({
      success: false,
      sceneBatchRejected: true,
      error: expect.stringContaining(stage === "runner" ? "runner failed" : "scene_block_validation_failed"),
    });
    expect(await storage.readFile("scene_blocks/original.md")).toBe(original);
    expect(await storage.readFile("scene_blocks/new.md")).toBeNull();
  });

  it("rejects the shared cursor when a group fails after another group succeeds", async () => {
    const vectorStore = {
      isDegraded: () => false,
      queryL1Records: async () => [
        { record_id: "1", agent_id: "first", content: "first", created_time: "2026-01-01", updated_time: "2026-01-01" },
        { record_id: "2", agent_id: "second", content: "second", created_time: "2026-01-02", updated_time: "2026-01-02" },
      ],
    } as unknown as IMemoryStore;
    let group = 0;
    const run = vi.fn(async ({ workspaceDir }: LLMRunParams) => {
      const body = ++group === 1 ? "Valid first group." : "S".repeat(2000);
      writeFileSync(join(workspaceDir, "scene.md"), block("scene", body));
      return "";
    });
    const runner = createL2Runner({
      pluginDataDir: dataDir,
      cfg: { persona: { l2MaxRecordsPerRun: 10, l2MaxCharsPerRun: 1000 } } as MemoryTdaiConfig,
      openclawConfig: {},
      vectorStore,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      llmRunner: { run },
    });

    await expect(runner("test-session")).rejects.toThrow("scene_block_budget_exceeded");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("still allows soft-delete markers and normal in-budget updates", async () => {
    const original = block("original", "Existing valid content.");
    writeFileSync(join(sceneDir, "alpha.md"), original);
    const extractor = makeExtractor(dataDir, ({ workspaceDir }) => {
      writeFileSync(join(workspaceDir, "alpha.md"), "[DELETED]");
      writeFileSync(join(workspaceDir, "beta.md"), block("new valid", "Small new scene."));
    });

    const result = await extractor.extract([
      { content: "merge", created_at: "2026-01-01T00:00:00.000Z" },
    ]);

    expect(result.success).toBe(true);
    expect(existsSync(join(sceneDir, "alpha.md"))).toBe(false);
    expect(readFileSync(join(sceneDir, "beta.md"), "utf-8")).toContain("Small new scene.");
  });
});
