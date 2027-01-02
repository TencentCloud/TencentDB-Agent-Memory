import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
    const extractor = makeExtractor(dataDir, ({ workspaceDir }) => {
      writeFileSync(join(workspaceDir, "alpha.md"), block("valid update", "Within budget."));
      writeFileSync(join(workspaceDir, "beta.md"), block("too big", "D".repeat(2000)));
    });

    const result = await extractor.extract([
      { content: "batch", created_at: "2026-01-01T00:00:00.000Z" },
    ]);

    expect(result.success).toBe(false);
    expect(readFileSync(join(sceneDir, "alpha.md"), "utf-8")).toBe(original);
    expect(existsSync(join(sceneDir, "beta.md"))).toBe(false);
  });

  it("accepts a scene exactly at the character budget", async () => {
    const atBudget = paddedToBudget("at limit", "## Section", "2026-01-01T00:00:00.000Z");
    expect(sceneBlockCharCount(atBudget)).toBe(SCENE_BLOCK_CHAR_BUDGET);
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

  it("fails closed when a pre-existing committed scene is still over budget", async () => {
    const legacy = block("legacy", "L".repeat(2000));
    writeFileSync(join(sceneDir, "legacy.md"), legacy);
    const extractor = makeExtractor(dataDir, ({ workspaceDir }) => {
      writeFileSync(join(workspaceDir, "valid.md"), block("valid", "Small valid scene."));
    });

    const result = await extractor.extract([
      { content: "new", created_at: "2026-01-01T00:00:00.000Z" },
    ]);

    expect(result.success).toBe(false);
    expect(result.error).toContain("legacy.md");
    expect(readFileSync(join(sceneDir, "legacy.md"), "utf-8")).toBe(legacy);
    expect(existsSync(join(sceneDir, "valid.md"))).toBe(false);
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
