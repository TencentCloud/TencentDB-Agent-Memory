import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../config.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { createL1Runner, L1_BATCH_PROCESS, L1_BATCH_QUERY } from "./pipeline-factory.js";

describe("L1 extraction at a shared recorded_at boundary", () => {
  const sessionKey = "release";
  const first = "Keep the rollback snapshot for 48 hours.";
  const start = Date.parse("2026-12-01T09:00:00Z");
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

  function capture(index: number, recordedAt: number, role = "user") {
    expect(store.upsertL0({
      id: `msg-${index}`,
      sessionKey,
      sessionId: sessionKey,
      role,
      messageText: index === 0 ? first : `Review deployment step ${index}.`,
      recordedAt: new Date(start + recordedAt).toISOString(),
      timestamp: start + index,
    }, undefined)).toBe(true);
  }

  function runner(newBatches: string[][]) {
    return createL1Runner({
      pluginDataDir: dir,
      cfg: parseConfig({}),
      openclawConfig: undefined,
      vectorStore: store,
      embeddingService: undefined,
      logger: { info() {}, warn() {}, error() {} },
      llmRunner: {
        async run({ prompt }) {
          // The extraction prompt only permits facts from the new-message section.
          const fresh = prompt.split("【待提取的新消息】")[1] ?? "";
          const ids = Array.from(fresh.matchAll(/\[(msg-\d+)\]/g), (m) => m[1]);
          newBatches.push(ids);
          const memories = ids.includes("msg-0")
            ? [{ content: first, type: "instruction", priority: 80, source_message_ids: ["msg-0"] }]
            : [];
          return JSON.stringify([{ scene_name: "Deployment", message_ids: ids, memories }]);
        },
      },
    });
  }

  it("extracts the oldest fact when two messages straddle the cutoff, leaving the next turn for later", async () => {
    const n = L1_BATCH_PROCESS;
    for (let i = 0; i < n; i++) capture(i, i);
    capture(n, n - 1, "assistant");
    capture(n + 1, n + 1);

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

  it("keeps every message eligible when one capture fills the whole query page", async () => {
    for (let i = 0; i < L1_BATCH_QUERY; i++) capture(i, 0);
    const batches: string[][] = [];
    const result = await runner(batches)({ sessionKey });
    expect(batches[0]).toEqual(Array.from({ length: L1_BATCH_QUERY }, (_, i) => `msg-${i}`));
    expect(result).toMatchObject({ processedCount: L1_BATCH_QUERY, storedCount: 1 });
  });
});
