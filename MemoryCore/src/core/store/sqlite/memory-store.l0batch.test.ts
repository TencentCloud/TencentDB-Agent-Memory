import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VectorStore, buildFtsQuery } from "./memory-store.js";
import { DEFAULT_ISOLATION_ID, type L0Record } from "../types.js";

const openStores: Array<{ store: VectorStore; dir: string }> = [];

afterEach(() => {
  for (const { store, dir } of openStores.splice(0)) {
    try {
      store.close();
    } catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function openStore(): VectorStore {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tdai-l0-batch-"));
  const store = new VectorStore(path.join(dir, "vectors.db"), 0);
  const init = store.init();
  expect(init.needsReindex).toBe(false);
  expect(store.isDegraded()).toBe(false);
  openStores.push({ store, dir });
  return store;
}

function makeRecord(id: string, messageText: string, overrides: Partial<L0Record> = {}): L0Record {
  return {
    id,
    sessionKey: "sess-1",
    sessionId: "session-1",
    role: "user",
    messageText,
    recordedAt: "2026-12-23T00:00:00.000Z",
    timestamp: 1798012800000,
    ...overrides,
  };
}

describe("VectorStore.insertL0Batch", () => {
  it("returns 0 for an empty batch", () => {
    const store = openStore();
    expect(store.insertL0Batch([])).toBe(0);
    expect(store.queryL0ForL1("sess-1", undefined, 10)).toHaveLength(0);
  });

  it("inserts metadata and FTS rows for the whole batch", () => {
    const store = openStore();
    const records = [
      makeRecord("m-1", "alpha first batch message", { recordedAt: "2026-12-23T00:00:01.000Z" }),
      makeRecord("m-2", "beta second batch message", {
        role: "assistant",
        recordedAt: "2026-12-23T00:00:02.000Z",
      }),
      makeRecord("m-3", "gamma third batch message", { recordedAt: "2026-12-23T00:00:03.000Z" }),
    ];

    expect(store.insertL0Batch(records)).toBe(3);

    const rows = store.queryL0ForL1("sess-1", undefined, 10);
    expect(rows.map((r) => r.record_id)).toEqual(["m-1", "m-2", "m-3"]);
    expect(rows[1].role).toBe("assistant");
    expect(rows[1].message_text).toBe("beta second batch message");

    const hits = store.searchL0Fts(buildFtsQuery("beta")!, 10);
    expect(hits.map((h) => h.record_id)).toEqual(["m-2"]);
    expect(hits[0].message_text).toBe("beta second batch message");
  });

  it("rolls back the whole batch when a record id duplicates an existing row", () => {
    const store = openStore();
    expect(store.insertL0Batch([makeRecord("m-1", "original alpha message")])).toBe(1);

    const conflictingBatch = [
      makeRecord("m-new-1", "fresh beta content"),
      makeRecord("m-1", "overwritten gamma content"),
      makeRecord("m-new-2", "never delta content"),
    ];
    expect(() => store.insertL0Batch(conflictingBatch)).toThrow();

    // Neither the rows before the duplicate nor the existing row changed.
    const rows = store.queryL0ForL1("sess-1", undefined, 10);
    expect(rows.map((r) => r.record_id)).toEqual(["m-1"]);
    expect(rows[0].message_text).toBe("original alpha message");

    expect(store.searchL0Fts(buildFtsQuery("beta")!, 10)).toHaveLength(0);
    expect(store.searchL0Fts(buildFtsQuery("gamma")!, 10)).toHaveLength(0);
    expect(store.searchL0Fts(buildFtsQuery("delta")!, 10)).toHaveLength(0);
    expect(store.searchL0Fts(buildFtsQuery("alpha")!, 10).map((h) => h.record_id)).toEqual(["m-1"]);

    const ftsCount = store.getRawDb().prepare("SELECT COUNT(*) AS c FROM l0_fts").get() as { c: number };
    expect(ftsCount.c).toBe(1);
  });

  it("defaults isolation fields the same way as upsertL0 and keeps explicit values", () => {
    const store = openStore();
    store.insertL0Batch([
      makeRecord("m-default", "plain default message"),
      makeRecord("m-scoped", "scoped team message", {
        teamId: "team-a",
        userId: "user-a",
        agentId: "agent-a",
        sessionId: "sess-x",
        taskId: "task-1",
      }),
    ]);

    const rows = store.queryL0ForL1("sess-1", undefined, 10);
    const def = rows.find((r) => r.record_id === "m-default")!;
    expect(def.session_id).toBe("session-1");
    expect(def.team_id).toBe(DEFAULT_ISOLATION_ID);
    expect(def.user_id).toBe(DEFAULT_ISOLATION_ID);
    expect(def.agent_id).toBe(DEFAULT_ISOLATION_ID);
    expect(def.task_id).toBe("");

    const scoped = rows.find((r) => r.record_id === "m-scoped")!;
    expect(scoped.session_id).toBe("sess-x");
    expect(scoped.team_id).toBe("team-a");
    expect(scoped.user_id).toBe("user-a");
    expect(scoped.agent_id).toBe("agent-a");
    expect(scoped.task_id).toBe("task-1");

    expect(store.searchL0Fts(buildFtsQuery("scoped")!, 10, { teamId: "team-a" })).toHaveLength(1);
    expect(store.searchL0Fts(buildFtsQuery("scoped")!, 10, { teamId: "team-b" })).toHaveLength(0);
  });
});