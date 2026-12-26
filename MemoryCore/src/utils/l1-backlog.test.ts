import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../config.js";
import { CheckpointManager } from "./checkpoint.js";
import { computeL1BacklogFlags } from "./l1-backlog.js";
import { createL1Runner, L1_BATCH_PROCESS, L1_BATCH_QUERY } from "./pipeline-factory.js";
import type { IMemoryStore } from "../core/store/types.js";
import type { LLMRunner } from "../core/types.js";

function createTestLogger() {
  const warnings: string[] = [];
  const logger = {
    info: () => {},
    warn: (msg: string) => {
      warnings.push(msg);
    },
    error: () => {},
    debug: () => {},
  };
  return { logger, warnings };
}

function makeMessages(count: number, recordedAtFn: (index: number) => number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `msg-${i + 1}`,
    role: "user" as const,
    content: `Detailed engineering decision number ${i + 1} for production memory extraction pipeline.`,
    timestamp: 1_700_000_000_000 + i * 1000,
    recordedAtMs: recordedAtFn(i),
  }));
}

function makeMockStore(
  messages: Array<{ id: string; role: string; content: string; timestamp: number; recordedAtMs: number }>,
): IMemoryStore {
  return {
    isDegraded: () => false,
    queryL0GroupedBySessionId: async () => [
      {
        sessionId: "sub-sess-1",
        teamId: "team-1",
        taskId: "task-1",
        userId: "user-1",
        agentId: "agent-1",
        messages,
      },
    ],
  } as unknown as IMemoryStore;
}

describe("computeL1BacklogFlags", () => {
  it("flags hasFullBacklog when full page has unprocessed rows and cursor advanced", () => {
    expect(
      computeL1BacklogFlags({
        queriedCount: L1_BATCH_QUERY,
        sliceEnd: L1_BATCH_PROCESS,
        batchQueryLimit: L1_BATCH_QUERY,
        cursorAdvanced: true,
      }),
    ).toEqual({ hasMore: false, hasFullBacklog: true });
  });

  it("flags hasMore for partial tail when cursor advanced", () => {
    expect(
      computeL1BacklogFlags({
        queriedCount: L1_BATCH_PROCESS + 3,
        sliceEnd: L1_BATCH_PROCESS,
        batchQueryLimit: L1_BATCH_QUERY,
        cursorAdvanced: true,
      }),
    ).toEqual({ hasMore: true, hasFullBacklog: false });
  });

  it("returns false for both flags when all fetched rows were consumed", () => {
    expect(
      computeL1BacklogFlags({
        queriedCount: L1_BATCH_PROCESS,
        sliceEnd: L1_BATCH_PROCESS,
        batchQueryLimit: L1_BATCH_QUERY,
        cursorAdvanced: true,
      }),
    ).toEqual({ hasMore: false, hasFullBacklog: false });
  });

  it("suppresses both hasFullBacklog and hasMore when cursor did not advance", () => {
    expect(
      computeL1BacklogFlags({
        queriedCount: L1_BATCH_QUERY,
        sliceEnd: L1_BATCH_PROCESS,
        batchQueryLimit: L1_BATCH_QUERY,
        cursorAdvanced: false,
      }),
    ).toEqual({ hasMore: false, hasFullBacklog: false });

    expect(
      computeL1BacklogFlags({
        queriedCount: L1_BATCH_PROCESS + 4,
        sliceEnd: L1_BATCH_PROCESS,
        batchQueryLimit: L1_BATCH_QUERY,
        cursorAdvanced: false,
      }),
    ).toEqual({ hasMore: false, hasFullBacklog: false });
  });
});

describe("createL1Runner cursor progress guard (#2069)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-l1-backlog-test-"));
    tempDirs.push(dir);
    return dir;
  }

  it("sets hasFullBacklog=true when a full page advances the cursor", async () => {
    const dataDir = await makeTempDir();
    const { logger, warnings } = createTestLogger();
    const messages = makeMessages(L1_BATCH_QUERY, (i) => 1_700_000_000_000 + (i + 1) * 10);
    const llmRunner: LLMRunner = { async run() { return "[]"; } };

    const runner = createL1Runner({
      pluginDataDir: dataDir,
      cfg: parseConfig({ extraction: { enableDedup: false } }),
      openclawConfig: undefined,
      vectorStore: makeMockStore(messages),
      embeddingService: undefined,
      logger,
      llmRunner,
    });

    const result = await runner({ sessionKey: "sess-advancing" });
    expect(result.processedCount).toBe(L1_BATCH_PROCESS);
    expect(result.hasFullBacklog).toBe(true);
    expect(result.hasMore).toBe(false);
    expect(warnings.some((w) => w.includes("Cursor did not advance"))).toBe(false);

    const cp = await new CheckpointManager(dataDir, logger).read();
    expect(cp.runner_states?.["sess-advancing"]?.last_l1_cursor).toBe(1_700_000_000_000 + L1_BATCH_PROCESS * 10);
  });

  it("sets hasMore=true (not hasFullBacklog) when a partial tail advances the cursor", async () => {
    const dataDir = await makeTempDir();
    const { logger } = createTestLogger();
    const messages = makeMessages(L1_BATCH_PROCESS + 4, (i) => 1_700_000_000_000 + (i + 1) * 10);
    const llmRunner: LLMRunner = { async run() { return "[]"; } };

    const runner = createL1Runner({
      pluginDataDir: dataDir,
      cfg: parseConfig({ extraction: { enableDedup: false } }),
      openclawConfig: undefined,
      vectorStore: makeMockStore(messages),
      embeddingService: undefined,
      logger,
      llmRunner,
    });

    const result = await runner({ sessionKey: "sess-tail" });
    expect(result.processedCount).toBe(L1_BATCH_PROCESS);
    expect(result.hasFullBacklog).toBe(false);
    expect(result.hasMore).toBe(true);
  });

  it("suppresses hasFullBacklog when processed rows do not advance the cursor past persisted state", async () => {
    const dataDir = await makeTempDir();
    const { logger, warnings } = createTestLogger();
    const sessionKey = "sess-stuck";

    // Pre-seed cursor at 2000; store returns a full page whose leading slice is stuck at <= 2000
    // while trailing rows have higher recordedAtMs so boundary alignment keeps sliceEnd < queriedCount.
    const checkpoint = new CheckpointManager(dataDir, logger);
    await checkpoint.markL1ExtractionComplete(sessionKey, 0, 2000);

    const messages = makeMessages(L1_BATCH_QUERY, (i) => (i < L1_BATCH_PROCESS ? 2000 : 3000 + i));
    const llmRunner: LLMRunner = { async run() { return "[]"; } };

    const runner = createL1Runner({
      pluginDataDir: dataDir,
      cfg: parseConfig({ extraction: { enableDedup: false } }),
      openclawConfig: undefined,
      vectorStore: makeMockStore(messages),
      embeddingService: undefined,
      logger,
      llmRunner,
    });

    const result = await runner({ sessionKey });
    expect(result.processedCount).toBe(L1_BATCH_PROCESS);
    expect(result.hasFullBacklog).toBe(false);
    expect(result.hasMore).toBe(false);
    expect(warnings.some((w) => w.includes("Cursor did not advance"))).toBe(true);

    const cp = await checkpoint.read();
    expect(cp.runner_states?.[sessionKey]?.last_l1_cursor).toBe(2000);
  });

  it("suppresses hasFullBacklog when another worker concurrently advances the persisted cursor past this batch", async () => {
    const dataDir = await makeTempDir();
    const { logger, warnings } = createTestLogger();
    const sessionKey = "sess-concurrent";
    const checkpoint = new CheckpointManager(dataDir, logger);
    await checkpoint.markL1ExtractionComplete(sessionKey, 0, 1000);

    // Leading slice covers 1010..1100; trailing rows go up to 1200.
    const messages = makeMessages(L1_BATCH_QUERY, (i) => 1000 + (i + 1) * 10);
    const llmRunner: LLMRunner = {
      async run() {
        // Simulate a concurrent worker advancing the persisted cursor to 5000 while this run is in flight.
        await checkpoint.markL1ExtractionComplete(sessionKey, 1, 5000);
        return "[]";
      },
    };

    const runner = createL1Runner({
      pluginDataDir: dataDir,
      cfg: parseConfig({ extraction: { enableDedup: false } }),
      openclawConfig: undefined,
      vectorStore: makeMockStore(messages),
      embeddingService: undefined,
      logger,
      llmRunner,
    });

    const result = await runner({ sessionKey });
    expect(result.processedCount).toBe(L1_BATCH_PROCESS);
    expect(result.hasFullBacklog).toBe(false);
    expect(result.hasMore).toBe(false);
    expect(warnings.some((w) => w.includes("Cursor did not advance"))).toBe(true);

    const cp = await checkpoint.read();
    expect(cp.runner_states?.[sessionKey]?.last_l1_cursor).toBe(5000);
  });
});
