/**
 * L1 dedupFailFast (#1640) write-path regressions: JSONL/vector/embedding
 * failures, update/merge target scope validation, delete failures and default
 * (dedupFailFast=false) compatibility.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Logger } from "../../types.js";
import { VectorStore } from "../../store/sqlite/memory-store.js";
import type { StorageAdapter } from "../../storage/adapter.js";
import {
  SESSION_KEY,
  SESSION_ID,
  SESSION_ID_B,
  MSG_1,
  MSG_2,
  MSG_3,
  MSG_4,
  createL1Harness,
  makeEmbeddingService,
  readRecordLines,
  type L1Harness,
} from "./l1-fail-fast.helpers.js";

describe("L1 dedup fail-fast (#1640) write paths", () => {
  let dir: string;
  let store: VectorStore;
  let storage: StorageAdapter;
  let addL0Message: L1Harness["addL0Message"];
  let buildRunner: L1Harness["buildRunner"];
  let cursorOf: L1Harness["cursorOf"];
  let newState: L1Harness["newState"];
  let seedFirstMessage: L1Harness["seedFirstMessage"];
  let harness: L1Harness;

  beforeEach(() => {
    harness = createL1Harness();
    ({ dir, store, storage, addL0Message, buildRunner, cursorOf, newState, seedFirstMessage } = harness);
  });

  afterEach(() => {
    harness.close();
  });

  it("dedupFailFast=true: JSONL append failure aborts the batch with cursor unchanged", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "store-all";

    const originalAppend = storage.appendFile.bind(storage);
    storage.appendFile = async (key: string, content: string) => {
      if (key.includes("records/")) throw new Error("storage append failed");
      return originalAppend(key, content);
    };
    try {
      const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/JSONL append failed|dedupFailFast/i);
      expect(store.countL1()).toBe(1);
      expect(await cursorOf()).toBe(cursor1);
    } finally {
      storage.appendFile = originalAppend;
    }

    state.judgmentMode = "skip";
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(0);
    expect(await cursorOf()).toBe(cursor2);
  });

  it("default dedupFailFast=false: JSONL append failure is still swallowed (row stored, cursor advances)", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(false);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "store-all";

    const originalAppend = storage.appendFile.bind(storage);
    storage.appendFile = async (key: string, content: string) => {
      if (key.includes("records/")) throw new Error("storage append failed");
      return originalAppend(key, content);
    };
    let res: Awaited<ReturnType<typeof runner>>;
    try {
      res = await runner({ sessionKey: SESSION_KEY });
    } finally {
      storage.appendFile = originalAppend;
    }
    expect(res.processedCount).toBe(1);
    expect(res.storedCount).toBe(1);
    expect(store.countL1()).toBe(2);
    expect(await cursorOf()).toBe(cursor2);
    expect(cursor2).toBeGreaterThan(cursor1);
  });

  it("dedupFailFast=true: vector upsert returning false or throwing aborts the batch", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "store-all";

    const originalUpsert = store.upsertL1.bind(store);
    for (const failureCase of ["false", "throw"] as const) {
      store.upsertL1 = failureCase === "false"
        ? () => false
        : () => { throw new Error("vector store exploded"); };
      try {
        const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
        expect(failure, `case=${failureCase}`).toBeInstanceOf(Error);
        expect((failure as Error).message, `case=${failureCase}`).toMatch(/vector upsert failed|dedupFailFast/i);
        expect(store.countL1(), `case=${failureCase}`).toBe(1);
        expect(await cursorOf(), `case=${failureCase}`).toBe(cursor1);
      } finally {
        store.upsertL1 = originalUpsert;
      }
    }

    state.judgmentMode = "skip";
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(0);
    expect(await cursorOf()).toBe(cursor2);
  });

  it("dedupFailFast=true: second memory write failure keeps one written row, logs its id, cursor unchanged; retry dedups", async () => {
    const logs: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn(msg: string) { logs.push(`warn: ${msg}`); },
      error(msg: string) { logs.push(`error: ${msg}`); },
    };
    const { state, runner, cursor1 } = await seedFirstMessage(true, logger);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.extractionMode = "two_memories";
    state.judgmentMode = "store-all";

    const beforeIds = new Set(store.queryL1Records({ sessionId: SESSION_ID }).map((r) => r.record_id));
    const originalUpsert = store.upsertL1.bind(store);
    let upsertCalls = 0;
    store.upsertL1 = (record, embedding) => {
      upsertCalls += 1;
      if (upsertCalls === 2) return false;
      return originalUpsert(record, embedding);
    };
    let failure: unknown;
    try {
      failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
    } finally {
      store.upsertL1 = originalUpsert;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(store.countL1()).toBe(2);
    const newRow = store.queryL1Records({ sessionId: SESSION_ID }).find((r) => !beforeIds.has(r.record_id));
    expect(newRow).toBeDefined();
    expect(logs.some((line) => line.includes("already written") && line.includes(newRow!.record_id))).toBe(true);
    expect(await cursorOf()).toBe(cursor1);

    // Retry: dedup absorbs the already-written prefix; cursor advances once.
    state.extractionMode = "two_memories";
    state.judgmentMode = "skip-all";
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(0);
    expect(store.countL1()).toBe(2);
    expect(await cursorOf()).toBe(cursor2);
  });

  it("dedupFailFast=true: multi-group commit failure keeps earlier group rows, logs them, cursor unchanged", async () => {
    const logs: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn(msg: string) { logs.push(`warn: ${msg}`); },
      error(msg: string) { logs.push(`error: ${msg}`); },
    };
    const state = newState();
    const runner = buildRunner({ dedupFailFast: true, state, logger });

    state.extractionMessageIds = [MSG_1, MSG_2];
    addL0Message(1, MSG_1, SESSION_ID);
    const seedCursor = addL0Message(2, MSG_2, SESSION_ID_B);
    const seed = await runner({ sessionKey: SESSION_KEY });
    expect(seed.storedCount).toBe(2);
    expect(store.countL1()).toBe(2);

    state.extractionMessageIds = [MSG_3, MSG_4];
    addL0Message(3, MSG_3, SESSION_ID);
    const newCursor = addL0Message(4, MSG_4, SESSION_ID_B);
    state.judgmentModes = ["store-all", "store-all"];

    const beforeIds = new Set(store.queryL1Records({ sessionId: SESSION_ID }).map((r) => r.record_id));
    const originalUpsert = store.upsertL1.bind(store);
    let upsertCalls = 0;
    store.upsertL1 = (record, embedding) => {
      upsertCalls += 1;
      if (upsertCalls === 2) return false;
      return originalUpsert(record, embedding);
    };
    let failure: unknown;
    try {
      failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
    } finally {
      store.upsertL1 = originalUpsert;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(store.countL1()).toBe(3);
    const groupARow = store.queryL1Records({ sessionId: SESSION_ID }).find((r) => !beforeIds.has(r.record_id));
    expect(groupARow).toBeDefined();
    expect(logs.some((line) => line.includes("commit aborted") && line.includes(groupARow!.record_id))).toBe(true);
    expect(await cursorOf()).toBe(seedCursor);

    state.extractionMessageIds = [MSG_3, MSG_4];
    state.judgmentModes = ["skip-all", "skip-all"];
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(2);
    expect(await cursorOf()).toBe(newCursor);
  });

  it("dedupFailFast=true: update with existing target replaces the old row", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const seedId = store.queryL1Records({ sessionId: SESSION_ID })[0].record_id;
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "update-candidates";

    const res = await runner({ sessionKey: SESSION_KEY });
    expect(res.processedCount).toBe(1);
    expect(res.storedCount).toBe(1);
    expect(store.countL1()).toBe(1);
    const rows = store.queryL1Records({ sessionId: SESSION_ID });
    expect(rows.length).toBe(1);
    expect(rows[0].record_id).not.toBe(seedId);
    expect(rows[0].content).toContain("Merged:");
    expect(await cursorOf()).toBe(cursor2);
    expect(cursor2).toBeGreaterThan(cursor1);
  });

  it("dedupFailFast=true: update/merge target_ids missing from store fail closed with zero writes", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "update-missing-target";

    const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/target_ids not found|dedupFailFast/i);
    expect(store.countL1()).toBe(1);
    expect(readRecordLines(dir)).toHaveLength(1);
    expect(await cursorOf()).toBe(cursor1);

    state.judgmentMode = "skip";
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(0);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor2);
  });

  it("dedupFailFast=true: JSONL append failure during update preserves old target; retry converges", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(true);
    const seedId = store.queryL1Records({ sessionId: SESSION_ID })[0].record_id;
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "update-candidates";

    const originalAppend = storage.appendFile.bind(storage);
    storage.appendFile = async (key: string, content: string) => {
      if (key.includes("records/")) throw new Error("storage append failed");
      return originalAppend(key, content);
    };
    try {
      const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/JSONL append failed|dedupFailFast/i);
    } finally {
      storage.appendFile = originalAppend;
    }
    expect(store.countL1()).toBe(1);
    expect(store.queryL1Records({ sessionId: SESSION_ID })[0].record_id).toBe(seedId);
    expect(readRecordLines(dir)).toHaveLength(1);
    expect(await cursorOf()).toBe(cursor1);

    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(1);
    expect(store.countL1()).toBe(1);
    expect(store.queryL1Records({ sessionId: SESSION_ID })[0].content).toContain("Merged:");
    expect(await cursorOf()).toBe(cursor2);
  });

  it("dedupFailFast=true: deleteL1Batch false after new write logs ids and retry dedup converges", async () => {
    const logs: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn(msg: string) { logs.push(`warn: ${msg}`); },
      error(msg: string) { logs.push(`error: ${msg}`); },
    };
    const { state, runner, cursor1 } = await seedFirstMessage(true, logger);
    const seedId = store.queryL1Records({ sessionId: SESSION_ID })[0].record_id;
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "update-candidates";

    const originalDelete = store.deleteL1Batch.bind(store);
    store.deleteL1Batch = () => false;
    let failure: unknown;
    try {
      failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
    } finally {
      store.deleteL1Batch = originalDelete;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/deleteL1Batch returned false|target delete failed/i);
    expect(store.countL1()).toBe(2);
    const newRow = store.queryL1Records({ sessionId: SESSION_ID }).find((r) => r.record_id !== seedId);
    expect(newRow).toBeDefined();
    expect(
      logs.some((line) => line.includes("target delete FAILED") && line.includes(newRow!.record_id) && line.includes(seedId)),
    ).toBe(true);
    expect(await cursorOf()).toBe(cursor1);

    // Retry through real dedup: update-candidates targets every recalled row.
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(1);
    expect(store.countL1()).toBe(1);
    expect(store.queryL1Records({ sessionId: SESSION_ID })[0].content).toContain("Merged:");
    expect(await cursorOf()).toBe(cursor2);
  });

  it("dedupFailFast=true: embedding failure aborts before any write with cursor unchanged", async () => {
    const state = newState();
    state.messageId = MSG_1;
    const runner = buildRunner({
      dedupFailFast: true,
      state,
      embeddingService: makeEmbeddingService({
        embed: async () => { throw new Error("embedding provider down"); },
      }),
    });
    const cursorBefore = await cursorOf();
    addL0Message(1, MSG_1);

    const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/embedding failed|dedupFailFast/i);
    expect(store.countL1()).toBe(0);
    expect(readRecordLines(dir)).toHaveLength(0);
    expect(await cursorOf()).toBe(cursorBefore);
  });

  it("default dedupFailFast=false: embedding failure keeps legacy metadata-only write", async () => {
    const state = newState();
    state.messageId = MSG_1;
    const runner = buildRunner({
      dedupFailFast: false,
      state,
      embeddingService: makeEmbeddingService({
        embed: async () => { throw new Error("embedding provider down"); },
      }),
    });
    const cursor1 = addL0Message(1, MSG_1);

    const res = await runner({ sessionKey: SESSION_KEY });
    expect(res.processedCount).toBe(1);
    expect(res.storedCount).toBe(1);
    expect(store.countL1()).toBe(1);
    expect(await cursorOf()).toBe(cursor1);
  });

  it("default dedupFailFast=false: vector upsert false is swallowed and cursor advances", async () => {
    const state = newState();
    state.messageId = MSG_1;
    const runner = buildRunner({ dedupFailFast: false, state });
    const cursor1 = addL0Message(1, MSG_1);

    const originalUpsert = store.upsertL1.bind(store);
    store.upsertL1 = () => false;
    let res: Awaited<ReturnType<typeof runner>>;
    try {
      res = await runner({ sessionKey: SESSION_KEY });
    } finally {
      store.upsertL1 = originalUpsert;
    }
    expect(res.processedCount).toBe(1);
    expect(res.storedCount).toBe(1);
    expect(store.countL1()).toBe(0);
    expect(await cursorOf()).toBe(cursor1);
  });

  it("dedupFailFast=true: cross-session update/merge target fails closed with zero writes and cursor unchanged", async () => {
    const logs: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn(msg: string) { logs.push(`warn: ${msg}`); },
      error(msg: string) { logs.push(`error: ${msg}`); },
    };
    const state = newState();
    const runner = buildRunner({ dedupFailFast: true, state, logger });
    state.extractionMessageIds = [MSG_1, MSG_2];
    addL0Message(1, MSG_1, SESSION_ID);
    const seedCursor = addL0Message(2, MSG_2, SESSION_ID_B);
    const seed = await runner({ sessionKey: SESSION_KEY });
    expect(seed.processedCount).toBe(2);
    expect(seed.storedCount).toBe(2);
    expect(store.countL1()).toBe(2);
    const sessionARowId = store.queryL1Records({ sessionId: SESSION_ID })[0].record_id;
    state.extraTargetId = sessionARowId;

    addL0Message(3, MSG_3, SESSION_ID);
    const newCursor = addL0Message(4, MSG_4, SESSION_ID_B);
    for (const mode of ["update-extra-target", "merge-extra-target"] as const) {
      state.extractionMessageIds = [MSG_3, MSG_4];
      state.judgmentModes = ["skip", mode];
      const failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
      expect(failure, `mode=${mode}`).toBeInstanceOf(Error);
      expect((failure as Error).message, `mode=${mode}`).toMatch(/target_ids not found in isolation scope|dedupFailFast/i);
      expect(store.countL1(), `mode=${mode}`).toBe(2);
      expect(store.queryL1Records({ sessionId: SESSION_ID }).length, `mode=${mode}`).toBe(1);
      expect(store.queryL1Records({ sessionId: SESSION_ID_B }).length, `mode=${mode}`).toBe(1);
      expect(readRecordLines(dir), `mode=${mode}`).toHaveLength(2);
      expect(await cursorOf(), `mode=${mode}`).toBe(seedCursor);
      expect(logs.some((line) => line.includes(sessionARowId)), `mode=${mode}`).toBe(true);
    }

    state.extractionMessageIds = [MSG_3, MSG_4];
    state.judgmentModes = ["skip", "skip"];
    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(2);
    expect(retry.storedCount).toBe(0);
    expect(store.countL1()).toBe(2);
    expect(await cursorOf()).toBe(newCursor);
  });

  it("dedupFailFast=true: deleteL1Batch throwing after new write logs ids and retry dedup converges", async () => {
    const logs: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn(msg: string) { logs.push(`warn: ${msg}`); },
      error(msg: string) { logs.push(`error: ${msg}`); },
    };
    const { state, runner, cursor1 } = await seedFirstMessage(true, logger);
    const seedId = store.queryL1Records({ sessionId: SESSION_ID })[0].record_id;
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "update-candidates";

    const originalDelete = store.deleteL1Batch.bind(store);
    store.deleteL1Batch = () => { throw new Error("delete exploded"); };
    let failure: unknown;
    try {
      failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
    } finally {
      store.deleteL1Batch = originalDelete;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/target delete failed|delete exploded|dedupFailFast/i);
    expect(store.countL1()).toBe(2);
    const newRow = store.queryL1Records({ sessionId: SESSION_ID }).find((r) => r.record_id !== seedId);
    expect(newRow).toBeDefined();
    expect(
      logs.some((line) => line.includes("target delete FAILED") && line.includes(newRow!.record_id) && line.includes(seedId)),
    ).toBe(true);
    expect(await cursorOf()).toBe(cursor1);

    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(1);
    expect(store.countL1()).toBe(1);
    expect(store.queryL1Records({ sessionId: SESSION_ID })[0].content).toContain("Merged:");
    expect(await cursorOf()).toBe(cursor2);
  });

  it("default dedupFailFast=false: update with existing target still replaces the old row", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(false);
    const seedId = store.queryL1Records({ sessionId: SESSION_ID })[0].record_id;
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "update-candidates";

    const res = await runner({ sessionKey: SESSION_KEY });
    expect(res.processedCount).toBe(1);
    expect(res.storedCount).toBe(1);
    expect(store.countL1()).toBe(1);
    expect(store.queryL1Records({ sessionId: SESSION_ID })[0].record_id).not.toBe(seedId);
    expect(store.queryL1Records({ sessionId: SESSION_ID })[0].content).toContain("Merged:");
    expect(await cursorOf()).toBe(cursor2);
    expect(cursor2).toBeGreaterThan(cursor1);
  });

  it("default dedupFailFast=false: missing update target keeps legacy store without throwing", async () => {
    const { state, runner } = await seedFirstMessage(false);
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "update-missing-target";

    const res = await runner({ sessionKey: SESSION_KEY });
    expect(res.processedCount).toBe(1);
    expect(res.storedCount).toBe(1);
    expect(store.countL1()).toBe(2);
    expect(await cursorOf()).toBe(cursor2);
  });

  it("dedupFailFast=true: deleteL1Batch returning true but leaving target in scope fails closed", async () => {
    const logs: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn(msg: string) { logs.push(`warn: ${msg}`); },
      error(msg: string) { logs.push(`error: ${msg}`); },
    };
    const { state, runner, cursor1 } = await seedFirstMessage(true, logger);
    const seedId = store.queryL1Records({ sessionId: SESSION_ID })[0].record_id;
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "update-candidates";

    const originalDelete = store.deleteL1Batch.bind(store);
    store.deleteL1Batch = () => true; // claims success but leaves the row in place
    let failure: unknown;
    try {
      failure = await runner({ sessionKey: SESSION_KEY }).then(() => null, (err: unknown) => err);
    } finally {
      store.deleteL1Batch = originalDelete;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/targets still present after delete|target delete failed|dedupFailFast/i);
    expect(store.countL1()).toBe(2);
    const newRow = store.queryL1Records({ sessionId: SESSION_ID }).find((r) => r.record_id !== seedId);
    expect(newRow).toBeDefined();
    expect(
      logs.some((line) => line.includes("target delete FAILED") && line.includes(newRow!.record_id) && line.includes(seedId)),
    ).toBe(true);
    expect(readRecordLines(dir)).toHaveLength(2);
    expect(await cursorOf()).toBe(cursor1);

    const retry = await runner({ sessionKey: SESSION_KEY });
    expect(retry.processedCount).toBe(1);
    expect(retry.storedCount).toBe(1);
    expect(store.countL1()).toBe(1);
    expect(store.queryL1Records({ sessionId: SESSION_ID })[0].content).toContain("Merged:");
    expect(await cursorOf()).toBe(cursor2);
  });

  it("default dedupFailFast=false: deleteL1Batch returning true without deleting keeps legacy success", async () => {
    const { state, runner, cursor1 } = await seedFirstMessage(false);
    const seedId = store.queryL1Records({ sessionId: SESSION_ID })[0].record_id;
    const cursor2 = addL0Message(2, MSG_2);
    state.messageId = MSG_2;
    state.judgmentMode = "update-candidates";

    const originalDelete = store.deleteL1Batch.bind(store);
    store.deleteL1Batch = () => true;
    let res: Awaited<ReturnType<typeof runner>>;
    try {
      res = await runner({ sessionKey: SESSION_KEY });
    } finally {
      store.deleteL1Batch = originalDelete;
    }
    expect(res.processedCount).toBe(1);
    expect(res.storedCount).toBe(1);
    expect(store.countL1()).toBe(2);
    expect(store.queryL1Records({ sessionId: SESSION_ID }).some((r) => r.record_id === seedId)).toBe(true);
    expect(await cursorOf()).toBe(cursor2);
    expect(cursor2).toBeGreaterThan(cursor1);
  });
});
