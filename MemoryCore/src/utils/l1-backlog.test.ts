import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../config.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { CheckpointManager } from "./checkpoint.js";
import { computeL1BacklogFlags, sliceL1Batch } from "./l1-backlog.js";
import { sliceL2Batch } from "./l2-batch.js";
import { MemoryPipelineManager } from "./pipeline-manager.js";
import {
  createL1Runner,
  L1_BATCH_MAX_CHARS,
  L1_BATCH_PROCESS,
  L1_BATCH_QUERY,
} from "./pipeline-factory.js";
import type { LLMRunner } from "../core/types.js";

function createTestLogger() {
  const infos: string[] = [];
  const warnings: string[] = [];
  const debugs: string[] = [];
  const logger = {
    info: (msg: string) => {
      infos.push(msg);
    },
    warn: (msg: string) => {
      warnings.push(msg);
    },
    error: () => {},
    debug: (msg: string) => {
      debugs.push(msg);
    },
  };
  return { logger, infos, warnings, debugs };
}

describe("sliceL1Batch", () => {
  it("slices up to maxRecords when within maxChars", () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({
      id: `m-${i}`,
      recordedAtMs: 1000 + i,
      content: "short message content",
    }));
    const sliced = sliceL1Batch(rows, L1_BATCH_PROCESS, L1_BATCH_MAX_CHARS);
    expect(sliced).toHaveLength(L1_BATCH_PROCESS);
    expect(sliced[sliced.length - 1]!.id).toBe(`m-${L1_BATCH_PROCESS - 1}`);
  });

  it("stops before maxRecords when total content exceeds maxChars", () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      id: `m-${i}`,
      recordedAtMs: 1000 + i,
      content: "x".repeat(5_000),
    }));
    const sliced = sliceL1Batch(rows, 30, 12_000);
    expect(sliced).toHaveLength(2);
  });

  it("always takes at least one message even if it exceeds maxChars", () => {
    const rows = [
      { id: "huge", recordedAtMs: 1000, content: "x".repeat(50_000) },
      { id: "next", recordedAtMs: 1001, content: "small" },
    ];
    const sliced = sliceL1Batch(rows, 30, 30_000);
    expect(sliced.map((r) => r.id)).toEqual(["huge"]);
  });

  it("extends past boundary siblings sharing the same recordedAtMs", () => {
    const rows = [
      { id: "m-0", recordedAtMs: 1000, content: "a" },
      { id: "m-1", recordedAtMs: 2000, content: "b" },
      { id: "m-2", recordedAtMs: 2000, content: "c" },
      { id: "m-3", recordedAtMs: 2000, content: "d" },
      { id: "m-4", recordedAtMs: 3000, content: "e" },
    ];
    const sliced = sliceL1Batch(rows, 2, 10_000);
    expect(sliced.map((r) => r.id)).toEqual(["m-0", "m-1", "m-2", "m-3"]);
  });

  it("shares sliceBatchByBudget behavior with sliceL2Batch on updatedAt boundaries", () => {
    const rows = [
      { id: "l2-0", updatedAt: "2026-01-01T00:00:00.000Z", content: "a".repeat(5_000) },
      { id: "l2-1", updatedAt: "2026-01-01T00:00:01.000Z", content: "b".repeat(5_000) },
      { id: "l2-2", updatedAt: "2026-01-01T00:00:01.000Z", content: "c".repeat(5_000) },
      { id: "l2-3", updatedAt: "2026-01-01T00:00:02.000Z", content: "d".repeat(5_000) },
    ];
    const sliced = sliceL2Batch(rows, 10, 10_000);
    expect(sliced.map((r) => r.id)).toEqual(["l2-0", "l2-1", "l2-2"]);
  });
});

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

  it("flags hasFullBacklog when char-capped below batchQueryLimit (while still gating on cursorAdvanced)", () => {
    expect(
      computeL1BacklogFlags({
        queriedCount: 50,
        sliceEnd: 5,
        batchQueryLimit: L1_BATCH_QUERY,
        cursorAdvanced: true,
        charCapped: true,
      }),
    ).toEqual({ hasMore: false, hasFullBacklog: true });

    expect(
      computeL1BacklogFlags({
        queriedCount: 50,
        sliceEnd: 5,
        batchQueryLimit: L1_BATCH_QUERY,
        cursorAdvanced: false,
        charCapped: true,
      }),
    ).toEqual({ hasMore: false, hasFullBacklog: false });
  });
});

describe("createL1Runner backlog batching & cursor progress with real SqliteMemoryStore (#2069)", () => {
  const tempDirs: string[] = [];
  const openStores: VectorStore[] = [];
  const managers: MemoryPipelineManager[] = [];

  afterEach(async () => {
    while (managers.length > 0) {
      await managers.pop()!.destroy();
    }
    while (openStores.length > 0) {
      openStores.pop()!.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function setupStore() {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-l1-backlog-sqlite-"));
    tempDirs.push(dataDir);
    const { logger, infos, warnings, debugs } = createTestLogger();
    const store = new VectorStore(path.join(dataDir, "vectors.db"), 0, logger);
    openStores.push(store);
    store.init();
    return { dataDir, store, logger, infos, warnings, debugs };
  }

  function insertL0Rows(
    store: VectorStore,
    sessionKey: string,
    count: number,
    opts?: {
      recordedAtFn?: (index: number) => string;
      contentFn?: (index: number) => string;
    },
  ) {
    const baseMs = 1_700_000_000_000;
    for (let i = 0; i < count; i++) {
      const ts = baseMs + (i + 1) * 1000;
      const recordedAt = opts?.recordedAtFn ? opts.recordedAtFn(i) : new Date(ts).toISOString();
      const messageText = opts?.contentFn
        ? opts.contentFn(i)
        : `Engineering decision #${i + 1}: keep L1 memory extraction reliable under large backlogs.`;
      store.upsertL0(
        {
          id: `l0-${sessionKey}-${String(i + 1).padStart(4, "0")}`,
          sessionKey,
          sessionId: "sub-sess-1",
          role: "user",
          messageText,
          recordedAt,
          timestamp: ts,
        },
        undefined,
      );
    }
  }

  it("drains a 65-row backlog in 3 rounds at L1_BATCH_PROCESS=30 without truncating messages", async () => {
    const { dataDir, store, logger, warnings } = await setupStore();
    const sessionKey = "sess-drain";
    insertL0Rows(store, sessionKey, 65);

    const seenPrompts: string[] = [];
    const llmRunner: LLMRunner = {
      async run(params) {
        seenPrompts.push(params.prompt);
        return "[]";
      },
    };

    const runner = createL1Runner({
      pluginDataDir: dataDir,
      cfg: parseConfig({ extraction: { enableDedup: false } }),
      openclawConfig: undefined,
      vectorStore: store,
      embeddingService: undefined,
      logger,
      llmRunner,
    });

    // Round 1: queries 60 (full page), processes 30 → hasFullBacklog=true
    const r1 = await runner({ sessionKey });
    expect(r1.processedCount).toBe(30);
    expect(r1.hasFullBacklog).toBe(true);
    expect(r1.hasMore).toBe(false);
    // Verify the first and 30th messages were both sent to the LLM (no silent slice(-10) truncation).
    expect(seenPrompts[0]).toContain("l0-sess-drain-0001");
    expect(seenPrompts[0]).toContain("l0-sess-drain-0030");

    // Round 2: queries 35 (< 60), processes 30 → hasMore=true, hasFullBacklog=false
    const r2 = await runner({ sessionKey });
    expect(r2.processedCount).toBe(30);
    expect(r2.hasFullBacklog).toBe(false);
    expect(r2.hasMore).toBe(true);
    expect(seenPrompts[1]).toContain("l0-sess-drain-0031");
    expect(seenPrompts[1]).toContain("l0-sess-drain-0060");

    // Round 3: queries final 5, processes 5 → fully drained
    const r3 = await runner({ sessionKey });
    expect(r3.processedCount).toBe(5);
    expect(r3.hasFullBacklog).toBe(false);
    expect(r3.hasMore).toBe(false);
    expect(seenPrompts[2]).toContain("l0-sess-drain-0061");
    expect(seenPrompts[2]).toContain("l0-sess-drain-0065");

    // Round 4: cursor is at row 65 → 0 rows left
    const r4 = await runner({ sessionKey });
    expect(r4.processedCount).toBe(0);
    expect(warnings.some((w) => w.includes("reason=cursor_not_advanced"))).toBe(false);
  });

  it("caps single-batch prompt size via L1_BATCH_MAX_CHARS and continues immediately when < 60 rows remain", async () => {
    const { dataDir, store, logger } = await setupStore();
    const sessionKey = "sess-large-msgs";
    // 50 messages (< L1_BATCH_QUERY = 60) x 6,000 chars each → 30k budget slices 5 rows per round.
    // Char-capped rounds must flag hasFullBacklog=true so all 50 rows drain consecutively instead
    // of deferring every remaining round to the 600s l1Idle timer.
    insertL0Rows(store, sessionKey, 50, {
      contentFn: (i) => `Large decision #${i + 1}: ${"a".repeat(5_980)}`,
    });

    const llmRunner: LLMRunner = { async run() { return "[]"; } };
    const runner = createL1Runner({
      pluginDataDir: dataDir,
      cfg: parseConfig({ extraction: { enableDedup: false } }),
      openclawConfig: undefined,
      vectorStore: store,
      embeddingService: undefined,
      logger,
      llmRunner,
    });

    for (let round = 1; round <= 9; round++) {
      const res = await runner({ sessionKey });
      expect(res.processedCount).toBe(5);
      expect(res.hasFullBacklog).toBe(true);
      expect(res.hasMore).toBe(false);
    }

    // Round 10 consumes the final 5 rows and finishes cleanly.
    const last = await runner({ sessionKey });
    expect(last.processedCount).toBe(5);
    expect(last.hasFullBacklog).toBe(false);
    expect(last.hasMore).toBe(false);

    const after = await runner({ sessionKey });
    expect(after.processedCount).toBe(0);
  });

  it("suppresses re-enqueue on a real SqliteMemoryStore when empty recorded_at prevents cursor advance", async () => {
    const { dataDir, store, logger, warnings } = await setupStore();
    const sessionKey = "sess-empty-recorded-at";

    // Reachable non-advancing state in SqliteMemoryStore:
    // When last_l1_cursor === 0, stmtL0QueryAll runs `ORDER BY recorded_at ASC LIMIT 60`.
    // Empty `recorded_at` strings sort before ISO timestamps and parse to `recordedAtMs = 0`,
    // leaving `last_l1_cursor` at 0 after the leading 30 rows are processed.
    insertL0Rows(store, sessionKey, L1_BATCH_QUERY, {
      recordedAtFn: (i) =>
        i < L1_BATCH_PROCESS
          ? ""
          : new Date(1_700_000_000_000 + (i + 1) * 1000).toISOString(),
    });

    const llmRunner: LLMRunner = { async run() { return "[]"; } };
    const runner = createL1Runner({
      pluginDataDir: dataDir,
      cfg: parseConfig({ extraction: { enableDedup: false } }),
      openclawConfig: undefined,
      vectorStore: store,
      embeddingService: undefined,
      logger,
      llmRunner,
    });

    const result = await runner({ sessionKey });
    expect(result.processedCount).toBe(L1_BATCH_PROCESS);
    expect(result.hasFullBacklog).toBe(false);
    expect(result.hasMore).toBe(false);
    expect(warnings.some((w) => w.includes("reason=cursor_not_advanced"))).toBe(true);

    const cp = await new CheckpointManager(dataDir, logger).read();
    expect(cp.runner_states?.[sessionKey]?.last_l1_cursor ?? 0).toBe(0);
  });

  it("logs concurrent_cursor_advance (not stuck cursor) when another worker advances persisted cursor", async () => {
    const { dataDir, store, logger, infos, warnings } = await setupStore();
    const sessionKey = "sess-concurrent";
    insertL0Rows(store, sessionKey, L1_BATCH_QUERY);

    const checkpoint = new CheckpointManager(dataDir, logger);
    const llmRunner: LLMRunner = {
      async run() {
        // Simulate a concurrent worker reclaiming the session after lock expiry and advancing past this batch.
        await checkpoint.markL1ExtractionComplete(sessionKey, 1, 1_800_000_000_000);
        return "[]";
      },
    };

    const runner = createL1Runner({
      pluginDataDir: dataDir,
      cfg: parseConfig({ extraction: { enableDedup: false } }),
      openclawConfig: undefined,
      vectorStore: store,
      embeddingService: undefined,
      logger,
      llmRunner,
    });

    const result = await runner({ sessionKey });
    expect(result.processedCount).toBe(L1_BATCH_PROCESS);
    expect(result.hasFullBacklog).toBe(false);
    expect(result.hasMore).toBe(false);
    expect(infos.some((line) => line.includes("reason=concurrent_cursor_advance"))).toBe(true);
    expect(warnings.some((w) => w.includes("reason=cursor_not_advanced"))).toBe(false);

    const cp = await checkpoint.read();
    expect(cp.runner_states?.[sessionKey]?.last_l1_cursor).toBe(1_800_000_000_000);
  });

  it("defaults maxMemoriesPerSession to 30 for 30-row batches while strictly respecting explicit caps", async () => {
    // 1. Default config (maxMemoriesPerSession = 30) handles a 30-row batch producing 25 memories without truncation.
    {
      const { dataDir, store, logger, warnings } = await setupStore();
      const sessionKey = "sess-default-cap-30";
      insertL0Rows(store, sessionKey, L1_BATCH_PROCESS);

      const memories25 = Array.from({ length: 25 }, (_, i) => ({
        content: `Extracted engineering fact #${i + 1} from a 30-message batch.`,
        type: "episodic",
        priority: 80,
        source_message_ids: [`l0-${sessionKey}-${String(i + 1).padStart(4, "0")}`],
        metadata: {},
      }));
      const llmRunner: LLMRunner = {
        async run() {
          return JSON.stringify([
            {
              scene_name: "Large batch default cap",
              message_ids: [`l0-${sessionKey}-0001`],
              memories: memories25,
            },
          ]);
        },
      };

      const cfg = parseConfig({ extraction: { enableDedup: false } });
      expect(cfg.extraction.maxMemoriesPerSession).toBe(30);

      const runner = createL1Runner({
        pluginDataDir: dataDir,
        cfg,
        openclawConfig: undefined,
        vectorStore: store,
        embeddingService: undefined,
        logger,
        llmRunner,
      });

      const result = await runner({ sessionKey });
      expect(result.processedCount).toBe(L1_BATCH_PROCESS);
      expect(result.storedCount).toBe(25);
      expect(warnings.some((w) => w.includes("Truncating extracted memories"))).toBe(false);
    }

    // 2. An explicit maxMemoriesPerSession (2) is strictly enforced even when the input batch is larger (16 rows),
    //    storing only 2 memories and emitting a truncation warning.
    {
      const { dataDir, store, logger, warnings } = await setupStore();
      const sessionKey = "sess-explicit-cap-warn";
      insertL0Rows(store, sessionKey, 16);

      const memories4 = Array.from({ length: 4 }, (_, i) => ({
        content: `Extracted engineering fact #${i + 1} for explicit cap coverage.`,
        type: "episodic",
        priority: 80,
        source_message_ids: [`l0-${sessionKey}-0001`],
        metadata: {},
      }));
      const llmRunner: LLMRunner = {
        async run() {
          return JSON.stringify([
            {
              scene_name: "Testing explicit output cap warning",
              message_ids: [`l0-${sessionKey}-0001`],
              memories: memories4,
            },
          ]);
        },
      };

      const runner = createL1Runner({
        pluginDataDir: dataDir,
        cfg: parseConfig({ extraction: { enableDedup: false, maxMemoriesPerSession: 2 } }),
        openclawConfig: undefined,
        vectorStore: store,
        embeddingService: undefined,
        logger,
        llmRunner,
      });

      const result = await runner({ sessionKey });
      expect(result.processedCount).toBe(16);
      expect(result.storedCount).toBe(2);
      expect(warnings.some((w) => w.includes("Truncating extracted memories from 4 to 2 (dropped=2"))).toBe(true);
    }
  });

  it("drains 50 x 6k-char rows across 10 consecutive rounds end-to-end via MemoryPipelineManager", async () => {
    const { dataDir, store, logger, debugs, warnings } = await setupStore();
    const sessionKey = "sess-manager-char-drain";
    insertL0Rows(store, sessionKey, 50, {
      contentFn: (i) => `Large decision #${i + 1}: ${"a".repeat(5_980)}`,
    });

    const roundCounts: number[] = [];
    const llmRunner: LLMRunner = { async run() { return "[]"; } };
    const baseRunner = createL1Runner({
      pluginDataDir: dataDir,
      cfg: parseConfig({ extraction: { enableDedup: false } }),
      openclawConfig: undefined,
      vectorStore: store,
      embeddingService: undefined,
      logger,
      llmRunner,
    });

    const manager = new MemoryPipelineManager(
      {
        everyNConversations: 1,
        enableWarmup: false,
        l1: { idleTimeoutSeconds: 600 },
        l2: {
          delayAfterL1Seconds: 90,
          minIntervalSeconds: 900,
          maxIntervalSeconds: 3600,
          sessionActiveWindowHours: 24,
        },
      },
      logger,
    );
    managers.push(manager);
    manager.setL1Runner(async (params) => {
      const res = await baseRunner({ sessionKey: params.sessionKey });
      roundCounts.push(res.processedCount);
      return res;
    });
    manager.start();

    await manager.notifyConversation(sessionKey, [
      { role: "user", content: "trigger standalone backlog drain", timestamp: 1_700_000_050_000 },
    ]);
    await manager.flushSession(sessionKey);

    expect(roundCounts).toEqual(Array(10).fill(5));
    expect(debugs.some((d) => d.includes("L1 already queued, skipping"))).toBe(false);
    expect(warnings.some((w) => w.includes("reason=cursor_not_advanced"))).toBe(false);

    const cp = await new CheckpointManager(dataDir, logger).read();
    expect(cp.runner_states?.[sessionKey]?.last_l1_cursor).toBe(1_700_000_000_000 + 50 * 1000);
  });

  it("stops after 1 round in MemoryPipelineManager when cursor_not_advanced suppresses hasFullBacklog", async () => {
    const { dataDir, store, logger, warnings } = await setupStore();
    const sessionKey = "sess-manager-stuck-cursor";
    insertL0Rows(store, sessionKey, L1_BATCH_QUERY, {
      recordedAtFn: (i) =>
        i < L1_BATCH_PROCESS
          ? ""
          : new Date(1_700_000_000_000 + (i + 1) * 1000).toISOString(),
    });

    let calls = 0;
    const llmRunner: LLMRunner = { async run() { return "[]"; } };
    const baseRunner = createL1Runner({
      pluginDataDir: dataDir,
      cfg: parseConfig({ extraction: { enableDedup: false } }),
      openclawConfig: undefined,
      vectorStore: store,
      embeddingService: undefined,
      logger,
      llmRunner,
    });

    const manager = new MemoryPipelineManager(
      {
        everyNConversations: 1,
        enableWarmup: false,
        l1: { idleTimeoutSeconds: 600 },
        l2: {
          delayAfterL1Seconds: 90,
          minIntervalSeconds: 900,
          maxIntervalSeconds: 3600,
          sessionActiveWindowHours: 24,
        },
      },
      logger,
    );
    managers.push(manager);
    manager.setL1Runner(async (params) => {
      calls += 1;
      return baseRunner({ sessionKey: params.sessionKey });
    });
    manager.start();

    await manager.notifyConversation(sessionKey, [
      { role: "user", content: "trigger stuck cursor test", timestamp: 1_700_000_060_000 },
    ]);
    await manager.flushSession(sessionKey);

    expect(calls).toBe(1);
    expect(warnings.some((w) => w.includes("reason=cursor_not_advanced"))).toBe(true);
  });
});
