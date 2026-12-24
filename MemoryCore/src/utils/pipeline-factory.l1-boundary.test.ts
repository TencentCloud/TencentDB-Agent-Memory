import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, type MemoryPromptMode } from "../config.js";
import { MemoryGenerationLogStore } from "../core/memory-generation-log/store.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import type { L0Record } from "../core/store/types.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { CheckpointManager } from "./checkpoint.js";
import { createL1Runner, L1_BATCH_PROCESS, L1_BATCH_QUERY } from "./pipeline-factory.js";

describe("L1 extraction at a shared recorded_at boundary", () => {
  const sessionKey = "release";
  const first = "Keep the rollback snapshot for 48 hours.";
  const start = Date.parse("2026-12-01T09:00:00Z");
  const logger = { info() {}, warn() {}, error() {} };
  let dir: string;
  let store: VectorStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "l1-boundary-"));
    store = new VectorStore(":memory:", 0);
    store.init();
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function message(index: number, recordedAt = index): L0Record {
    return {
      id: `msg-${index}`,
      sessionKey,
      sessionId: sessionKey,
      role: "user",
      messageText: index === 0 ? first : `Review deployment step ${index}.`,
      recordedAt: new Date(start + recordedAt).toISOString(),
      timestamp: start + index,
    };
  }

  function capture(row: L0Record) {
    expect(store.upsertL0(row, undefined)).toBe(true);
  }

  function runner(newBatches: string[][], options: {
    promptMode?: MemoryPromptMode;
    jsonl?: boolean;
    candidates?: number;
  } = {}) {
    const { promptMode = "chat", jsonl = false, candidates } = options;
    const extraction = candidates === undefined ? {} : { enableDedup: false, maxMemoriesPerSession: 2 };
    return createL1Runner({
      pluginDataDir: dir,
      cfg: parseConfig({ promptMode, extraction }),
      openclawConfig: undefined,
      vectorStore: jsonl ? undefined : store,
      embeddingService: undefined,
      logger,
      llmRunner: {
        async run({ prompt }) {
          // The extraction prompt only permits facts from the new-message section.
          const fresh = prompt.split("【待提取的新消息】")[1] ?? "";
          const ids = Array.from(fresh.matchAll(/\[(msg-\d+)\]/g), (m) => m[1]);
          // Extraction catches runner errors, so record format failures as soft assertions.
          expect.soft(ids, "Expected [msg-N] IDs under 【待提取的新消息】").not.toHaveLength(0);
          newBatches.push(ids);
          const sources = candidates === undefined
            ? ids.filter((id) => id === "msg-0")
            : ids.slice(0, candidates);
          const memories = sources.map((id) => ({
            content: id === "msg-0" ? first : `Deployment rule for ${id}.`,
            type: promptMode === "code" ? "work_fact" : "instruction",
            priority: 80,
            source_message_ids: [id],
          }));
          return JSON.stringify([{ scene_name: "Deployment", message_ids: ids, memories }]);
        },
      },
    });
  }

  it("extracts the oldest fact when two messages straddle the cutoff, leaving the next turn for later", async () => {
    const n = L1_BATCH_PROCESS;
    for (let i = 0; i < n; i++) capture(message(i));
    capture({ ...message(n, n - 1), role: "assistant" });
    capture(message(n + 1));

    const batches: string[][] = [];
    const run = runner(batches);
    const initial = await run({ sessionKey });
    expect(batches[0]).toEqual(Array.from({ length: n + 1 }, (_, i) => `msg-${i}`));
    expect(initial).toMatchObject({ processedCount: n + 1, storedCount: 1, hasMore: true });
    expect(store.queryL1Records({ sessionKey }).map((r) => r.content)).toEqual([first]);

    expect(await run({ sessionKey })).toMatchObject({ processedCount: 1, hasMore: false });
    expect(batches[1]).toEqual([`msg-${n + 1}`]);
    expect(await run({ sessionKey })).toMatchObject({ processedCount: 0 });
  });

  // Same-ms rows beyond this single page still need a cursor tie-breaker (#1979).
  it("keeps a full page of one capture in the prompt and generation log", async () => {
    for (let i = 0; i < L1_BATCH_QUERY; i++) capture(message(i, 0));
    const batches: string[][] = [];
    const result = await runner(batches)({ sessionKey });
    expect(batches[0]).toEqual(Array.from({ length: L1_BATCH_QUERY }, (_, i) => `msg-${i}`));
    expect(result).toMatchObject({ processedCount: L1_BATCH_QUERY, storedCount: 1 });

    const [memory] = store.queryL1Records({ sessionKey });
    const ref = store.getMemoryGenerationRef("l1", memory.record_id);
    expect(ref).not.toBeNull();
    const logs = new MemoryGenerationLogStore(new StorageAdapter(new LocalStorageBackend(dir)), "standalone");
    const log = await logs.getByKey(ref!.generation_log_key);
    expect(log?.input_refs.map((r) => r.record_id)).toEqual(batches[0]);
  });

  describe.each(["chat", "code"] as const)("%s prompts", (promptMode) => {
    // Drain the checkpoint, including a final no-op run. Compare IDs rather
    // than counts so an omission cannot be hidden by a duplicate.
    async function replay(rows: L0Record[], { jsonl = false, candidates = 0 } = {}) {
      if (jsonl) {
        mkdirSync(join(dir, "conversations"), { recursive: true });
        const lines = rows.map(({ messageText, ...row }) => JSON.stringify({ ...row, content: messageText }));
        writeFileSync(join(dir, "conversations", "2026-12-01.jsonl"), lines.join("\n") + "\n");
      } else {
        rows.forEach(capture);
      }

      const batches: string[][] = [];
      const rounds = [];
      for (let i = 0; i <= rows.length; i++) {
        const run = runner(batches, { promptMode, jsonl, candidates });
        const result = await run({ sessionKey });
        rounds.push(result);
        if (result.processedCount === 0) break;
      }
      expect(rounds.at(-1)?.processedCount).toBe(0);
      expect(rounds.reduce((sum, r) => sum + r.processedCount, 0)).toBe(rows.length);

      const eligible = rows.filter((row) => row.messageText !== "???");
      expect(batches.flat().sort()).toEqual(eligible.map((row) => row.id).sort());
      const sessions = new Map(rows.map((row) => [row.id, row.sessionId]));
      for (const ids of batches) {
        expect(new Set(ids.map((id) => sessions.get(id))).size).toBe(1);
      }
      const checkpoint = new CheckpointManager(dir, logger);
      const state = checkpoint.getRunnerState(await checkpoint.read(), sessionKey);
      expect(state.last_l1_cursor).toBe(Math.max(...rows.map((row) => Date.parse(row.recordedAt))));
      return { rounds, batches };
    }

    const sizes = Array.from({ length: L1_BATCH_QUERY }, (_, i) => i + 1);
    it.each(sizes)("consumes a single capture of %i rows exactly once", async (size) => {
      const { rounds, batches } = await replay(Array.from({ length: size }, (_, i) => message(i, 0)));
      expect(rounds.map((r) => r.processedCount)).toEqual([size, 0]);
      expect(batches).toHaveLength(1);
    });

    const cutoffs = sizes.filter((size) => size >= L1_BATCH_PROCESS && size < L1_BATCH_QUERY);
    it.each(cutoffs)("resumes a multi-session backlog after %i rows, even with reversed event times", async (end) => {
      const boundary = L1_BATCH_PROCESS - 1;
      const rows = Array.from({ length: 35 }, (_, i) => {
        const row = message(i, i >= boundary && i < end ? boundary : i);
        row.timestamp = start - i;
        if (i % 7 === 2) row.sessionId = "other";
        if (i % 13 === 5) row.messageText = "???";
        return row;
      });
      const { rounds } = await replay(rows);
      expect(rounds[0]).toMatchObject({ processedCount: end, hasFullBacklog: true, hasMore: false });
    });

    it("preserves ordinary page and tail scheduling when capture times are distinct", async () => {
      const { rounds } = await replay(Array.from({ length: 33 }, (_, i) => message(i)));
      expect(rounds.map((r) => r.processedCount)).toEqual([10, 10, 10, 3, 0]);
      expect(rounds.map((r) => r.hasFullBacklog)).toEqual([true, true, false, false, false]);
      expect(rounds.map((r) => r.hasMore)).toEqual([false, false, true, false, false]);
    });

    function alignedRows(count = 16) {
      return Array.from({ length: count }, (_, i) => message(i, Math.min(i, L1_BATCH_PROCESS - 1)));
    }

    it("keeps interleaved sessions in separate prompts", async () => {
      const rows = alignedRows();
      for (let i = 3; i < rows.length; i += 4) rows[i].sessionId = "other";
      const { batches } = await replay(rows);
      expect(batches).toHaveLength(2);
    });

    it("still filters symbol-only messages in an expanded batch", async () => {
      const rows = alignedRows();
      for (let i = 3; i < rows.length; i += 5) rows[i].messageText = "???";
      const { batches } = await replay(rows);
      expect(batches[0]).toHaveLength(13);
    });

    it("keeps the configured output cap when the input grows", async () => {
      const { rounds } = await replay(alignedRows(), { candidates: 4 });
      expect(rounds[0].storedCount).toBe(2);
      expect(store.queryL1Records({ sessionKey })).toHaveLength(2);
    });

    it("keeps the aligned batch eligible when reading the JSONL fallback", async () => {
      const { batches } = await replay(alignedRows(14), { jsonl: true });
      expect(batches[0]).toHaveLength(14);
    });
  });
});
