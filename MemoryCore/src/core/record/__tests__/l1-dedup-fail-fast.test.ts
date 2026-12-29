/**
 * Regression for issue #1640: L1 batch dedup failures must fail closed when
 * `extraction.dedupFailFast` is enabled.
 *
 * Main fail-fast paths through the real `createL1Runner` with a real SQLite
 * store (FTS5), checkpoint manager and controlled LLM stub. Write-path and
 * target-side regressions live in l1-dedup-fail-fast-write.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseConfig } from "../../../config.js";
import { L1DedupJudgmentError } from "../l1-dedup.js";
import { metricProducer } from "../../report/kafka-metric-producer.js";
import { VectorStore } from "../../store/sqlite/memory-store.js";
import {
  SESSION_KEY,
  SESSION_ID,
  SESSION_ID_B,
  MSG_1,
  MSG_2,
  MSG_3,
  MSG_4,
  createL1Harness,
  type JudgmentMode,
  type L1Harness,
} from "./l1-fail-fast.helpers.js";

describe("L1 dedup fail-fast (#1640)", () => {
  let store: VectorStore;
  let addL0Message: L1Harness["addL0Message"];
  let buildRunner: L1Harness["buildRunner"];
  let cursorOf: L1Harness["cursorOf"];
  let newState: L1Harness["newState"];
  let seedFirstMessage: L1Harness["seedFirstMessage"];
  let harness: L1Harness;

  beforeEach(() => {
    harness = createL1Harness();
    ({ store, addL0Message, buildRunner, cursorOf, newState, seedFirstMessage } = harness);
  });

  afterEach(() => {
    harness.close();
  });

  async function seedTwoGroups(secondMode: JudgmentMode) {
    const state = newState();
    const runner = buildRunner({ dedupFailFast: true, state });

    state.extractionMessageIds = [MSG_1, MSG_2];
    addL0Message(1, MSG_1, SESSION_ID);
    const seedCursor = addL0Message(2, MSG_2, SESSION_ID_B);
    const seed = await runner({ sessionKey: SESSION_KEY });
    expect(seed.processedCount).toBe(2);
    expect(seed.storedCount).toBe(2);
    expect(store.countL1()).toBe(2);
    expect(await cursorOf()).toBe(seedCursor);

    state.extractionMessageIds = [MSG_3, MSG_4];
    addL0Message(3, MSG_3, SESSION_ID);
    const newCursor = addL0Message(4, MSG_4, SESSION_ID_B);
    state.judgmentModes = ["skip", secondMode];
    return { state, runner, seedCursor, newCursor };
  }

  it("config defaults dedupFailFast to false and accepts opt-in true", () => {
    expect(parseConfig({}).extraction.dedupFailFast).toBe(false);
    expect(parseConfig({ extraction: { dedupFailFast: true } }).extraction.dedupFailFast).toBe(true);
  });

  it("skip decision keeps a single row", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "skip";

    const res = await runner({ sessionKey: SESSION_KEY });
    expect(res.processedCount).toBe(1);
    expect(res.storedCount).toBe(0);
    expect(state.judgmentCalls).toBe(1);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor2);
    expect(cursor2).toBeGreaterThan(cursor1);
  });

  it("dedupFailFast=true: judgment timeout leaves no new row and cursor at message 1; retry succeeds", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "timeout";

    const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
    expect(failure).toBeInstanceOf(L1DedupJudgmentError);
    expect((failure as L1DedupJudgmentError).code).toBe("L1_DEDUP_JUDGMENT_FAILED");
    expect((failure as Error).message).toMatch(/L1 conflict detection failed|dedupFailFast/i);
    expect(state.judgmentCalls).toBe(1);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor1);

    // Retry reads the same message again and applies a valid skip decision.
    state.judgmentMode = "skip";
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(0);
    expect(state.judgmentCalls).toBe(2);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor2);
  });

  it("dedupFailFast=true: malformed judgment leaves no new row and cursor at message 1; retry succeeds", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "malformed";

    const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
    expect(failure).toBeInstanceOf(L1DedupJudgmentError);
    expect((failure as L1DedupJudgmentError).code).toBe("L1_DEDUP_JUDGMENT_FAILED");
    expect((failure as Error).message).toMatch(/Malformed L1 conflict detection response|dedupFailFast/i);
    expect(state.judgmentCalls).toBe(1);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor1);

    state.judgmentMode = "skip";
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(0);
    expect(state.judgmentCalls).toBe(2);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor2);
  });

  it("dedupFailFast=true: phase-1 FTS recall error fails closed and retry succeeds", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    const original = store.searchL1Fts.bind(store);
    store.searchL1Fts = () => {
      throw new Error("FTS backend exploded");
    };
    try {
      const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
      expect(failure).toBeInstanceOf(L1DedupJudgmentError);
      expect((failure as Error).message).toMatch(/candidate recall failed|dedupFailFast/i);
      expect(state.judgmentCalls).toBe(0);
      expect(store.countL1()).toBe(1);
      expect(await cursorOf()).toBe(cursor1);
    } finally {
      store.searchL1Fts = original;
    }
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(0);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor2);
  });

  it("default dedupFailFast=false: phase-1 FTS recall error keeps legacy store-all", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(false);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    const original = store.searchL1Fts.bind(store);
    store.searchL1Fts = () => {
      throw new Error("FTS backend exploded");
    };
    let res: Awaited<ReturnType<typeof runner>>;
    try {
      res = await runner({ sessionKey: SESSION_KEY });
    } finally {
      store.searchL1Fts = original;
    }
    expect(res.processedCount).toBe(1);
    expect(res.storedCount).toBe(1);
    expect(store.countL1()).toBe(2);
    expect(await cursorOf()).toBe(cursor2);
    expect(cursor2).toBeGreaterThan(cursor1);
  });

  it("dedupFailFast=true: invalid action, missing decision, and structural malformed entries fail closed", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;

    const modes: JudgmentMode[] = [
      "invalid-action",
      "missing-decision",
      "null-entry",
      "missing-action",
      "bad-record-id",
      "bad-target-ids",
      "bad-merged-type",
      "bad-optional-types",
      "unknown-record-id",
    ];
    for (const mode of modes) {
      state.judgmentMode = mode;
      const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
      expect(failure, `mode=${mode}`).toBeInstanceOf(L1DedupJudgmentError);
      expect(store.countL1(), `mode=${mode}`).toBe(1);
      expect(await cursorOf(), `mode=${mode}`).toBe(cursor1);
    }

    state.judgmentMode = "skip";
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(0);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor2);
  });

  it("dedupFailFast=true: extraction call and parse failures leave cursor at message 1", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;

    state.extractionMode = "throw";
    await expect(runner({ sessionKey: SESSION_KEY })).rejects.toThrow(/L1 extraction failed/i);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor1);

    for (const mode of ["no_json", "parse_fail"] as const) {
      state.extractionMode = mode;
      await expect(runner({ sessionKey: SESSION_KEY })).rejects.toThrow(/L1 extraction parse failed/i);
      expect(store.countL1(), `mode=${mode}`).toBe(1);
      expect(await cursorOf(), `mode=${mode}`).toBe(cursor1);
    }

    state.extractionMode = "ok";
    state.judgmentMode = "skip";
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(0);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor2);
  });

  it("dedupFailFast=true: multi-group batch with second group timeout writes nothing and retries to one row per group", async () => {
    const { state, runner, seedCursor, newCursor } = await seedTwoGroups("timeout");

    const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
    expect(failure).toBeInstanceOf(L1DedupJudgmentError);
    expect(state.judgmentCalls).toBe(2);
    expect(store.countL1()).toBe(2);
    expect(store.queryL1Records({ sessionId: SESSION_ID }).length).toBe(1);
    expect(store.queryL1Records({ sessionId: SESSION_ID_B }).length).toBe(1);
    expect(await cursorOf()).toBe(seedCursor);

    state.extractionMessageIds = [MSG_3, MSG_4];
    state.judgmentModes = ["skip", "skip"];
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(2);
    expect(retry.storedCount).toBe(0);
    expect(store.queryL1Records({ sessionId: SESSION_ID }).length).toBe(1);
    expect(store.queryL1Records({ sessionId: SESSION_ID_B }).length).toBe(1);
    expect(await cursorOf()).toBe(newCursor);
  });

  it("dedupFailFast=true: multi-group batch with second group malformed writes nothing and retries to one row per group", async () => {
    const { state, runner, seedCursor, newCursor } = await seedTwoGroups("malformed");

    const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
    expect(failure).toBeInstanceOf(L1DedupJudgmentError);
    expect(state.judgmentCalls).toBe(2);
    expect(store.countL1()).toBe(2);
    expect(store.queryL1Records({ sessionId: SESSION_ID }).length).toBe(1);
    expect(store.queryL1Records({ sessionId: SESSION_ID_B }).length).toBe(1);
    expect(await cursorOf()).toBe(seedCursor);

    state.extractionMessageIds = [MSG_3, MSG_4];
    state.judgmentModes = ["skip", "skip"];
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(2);
    expect(retry.storedCount).toBe(0);
    expect(store.queryL1Records({ sessionId: SESSION_ID }).length).toBe(1);
    expect(store.queryL1Records({ sessionId: SESSION_ID_B }).length).toBe(1);
    expect(await cursorOf()).toBe(newCursor);
  });

  it("default dedupFailFast=false: judgment timeout keeps legacy store-all (2 rows, cursor advances)", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(false);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "timeout";

    const res = await runner({ sessionKey: SESSION_KEY });
    expect(res.processedCount).toBe(1);
    expect(res.storedCount).toBe(1);
    expect(state.judgmentCalls).toBe(1);
    expect(store.countL1()).toBe(2);
    expect(await cursorOf()).toBe(cursor2);
    expect(cursor2).toBeGreaterThan(cursor1);
  });

  it("default dedupFailFast=false: malformed judgment keeps legacy store-all (2 rows, cursor advances)", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(false);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "malformed";

    const res = await runner({ sessionKey: SESSION_KEY });
    expect(res.processedCount).toBe(1);
    expect(res.storedCount).toBe(1);
    expect(state.judgmentCalls).toBe(1);
    expect(store.countL1()).toBe(2);
    expect(await cursorOf()).toBe(cursor2);
    expect(cursor2).toBeGreaterThan(cursor1);
  });

  it("dedupFailFast=true: update/merge decisions with empty target_ids fail closed", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;

    for (const mode of ["update-empty-targets", "merge-empty-targets"] as const) {
      state.judgmentMode = mode;
      const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
      expect(failure, `mode=${mode}`).toBeInstanceOf(L1DedupJudgmentError);
      expect((failure as Error).message, `mode=${mode}`).toMatch(/requires non-empty target_ids/);
      expect(store.countL1(), `mode=${mode}`).toBe(1);
      expect(await cursorOf(), `mode=${mode}`).toBe(cursor1);
    }

    state.judgmentMode = "skip";
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(0);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor2);
  });

  it("dedupFailFast=true: structurally invalid extraction replies fail closed; [] stays a valid empty batch", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;

    for (const mode of ["null_entry", "missing_memories", "missing_content", "bad_type"] as const) {
      state.extractionMode = mode;
      const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
      expect(failure, `mode=${mode}`).toBeInstanceOf(Error);
      expect((failure as Error).message, `mode=${mode}`).toMatch(/structure invalid|invalid memory type|dedupFailFast/i);
      expect(store.countL1(), `mode=${mode}`).toBe(1);
      expect(await cursorOf(), `mode=${mode}`).toBe(cursor1);
    }

    state.extractionMode = "empty_array";
    const empty = await runner({ sessionKey: SESSION_KEY });
    expect(empty.processedCount).toBe(1);
    expect(empty.storedCount).toBe(0);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor2);
  });

  it("default dedupFailFast=false: parseable [null] extraction keeps legacy empty batch and advances cursor", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(false);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.extractionMode = "null_entry";

    const res = await runner({ sessionKey: SESSION_KEY });
    expect(res.processedCount).toBe(1);
    expect(res.storedCount).toBe(0);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor2);
    expect(cursor2).toBeGreaterThan(cursor1);
  });

  it("SQLite queryL1Records filters by recordIds", async () => {
    await seedFirstMessage(true);
    const seedId = store.queryL1Records({ sessionId: SESSION_ID })[0].record_id;
    expect(store.queryL1Records({ recordIds: [seedId] }).map((r) => r.record_id)).toEqual([seedId]);
    expect(store.queryL1Records({ recordIds: ["m_missing"] })).toEqual([]);
  });

  it("dedupFailFast=true: scene with empty memories array is a valid empty batch", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.extractionMode = "empty_memories_scene";

    const res = await runner({ sessionKey: SESSION_KEY });
    expect(res.processedCount).toBe(1);
    expect(res.storedCount).toBe(0);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor2);
    expect(cursor2).toBeGreaterThan(cursor1);
  });

  it("extraction latency metric is captured in prepare, excluding commit write time", async () => {
    const state = newState();
    state.messageId = MSG_1;
    const runner = buildRunner({ dedupFailFast: true, state, instanceId: "test-instance" });
    addL0Message(1, MSG_1);

    const sent: Array<{ metric?: string; value?: number }> = [];
    const originalSend = metricProducer.send.bind(metricProducer);
    metricProducer.send = ((msg: { metric?: string; value?: number }) => {
      sent.push(msg);
    }) as typeof metricProducer.send;
    const originalUpsert = store.upsertL1.bind(store);
    store.upsertL1 = (record, embedding) => {
      const started = Date.now();
      while (Date.now() - started < 120) { /* simulate slow commit */ }
      return originalUpsert(record, embedding);
    };
    const startedAt = Date.now();
    let res: Awaited<ReturnType<typeof runner>>;
    try {
      res = await runner({ sessionKey: SESSION_KEY });
    } finally {
      store.upsertL1 = originalUpsert;
      metricProducer.send = originalSend;
    }
    const elapsed = Date.now() - startedAt;
    expect(res.processedCount).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(100);
    const extractionMetric = sent.find((m) => m.metric === "l1_extraction_latency_ms");
    expect(extractionMetric).toBeDefined();
    expect(extractionMetric!.value).toBeLessThan(elapsed - 60);
  });
});
