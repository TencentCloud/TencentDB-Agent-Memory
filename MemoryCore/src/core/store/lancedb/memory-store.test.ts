/**
 * LanceDB store tests: the shared IMemoryStore contract suite plus a few
 * LanceDB-specific assertions (vector search + isolation post-filter).
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as lance from "@lancedb/lancedb";
import { LanceMemoryStore } from "./memory-store.js";
import { runMemoryStoreContract } from "../__contract__/memory-store.contract.js";
import type { IMemoryStore } from "../types.js";

const tempDirs: string[] = [];
function freshDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lance-store-test-"));
  tempDirs.push(d);
  return d;
}
afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const l0 = (id: string, recordedAt: string, timestamp: number, extra: Record<string, string> = {}) => ({
  id, sessionKey: "sk", sessionId: id, role: "user", messageText: id, recordedAt, timestamp, ...extra,
});
const l1 = (id: string, updatedAt: string, extra: Record<string, string> = {}) => ({
  id, content: id, type: "persona" as const, priority: 50, scene_name: "",
  source_message_ids: [], metadata: {}, timestamps: [updatedAt], createdAt: updatedAt, updatedAt,
  sessionKey: "sk", sessionId: id, ...extra,
});

runMemoryStoreContract({
  backend: "lancedb",
  createStore: async (): Promise<IMemoryStore> => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 8 });
    await store.init();
    return store;
  },
  disposeStore: async (store) => store.close(),
});

describe("LanceMemoryStore vector search + isolation", () => {
  const now = () => new Date().toISOString();

  it("vector search returns cosine-ranked results and honours isolation", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 3 });
    await store.init();
    const ts = now();
    const rec = (id: string, team: string, vec: number[]) => ({
      id, content: id, type: "persona" as const, priority: 50, scene_name: "",
      source_message_ids: [], metadata: {}, timestamps: [ts], createdAt: ts, updatedAt: ts,
      sessionKey: "sk", sessionId: "sid", teamId: team, agentId: "agent", userId: "u",
    });
    await store.upsertL1(rec("a", "team-a", [1, 0, 0]), new Float32Array([1, 0, 0]));
    await store.upsertL1(rec("b", "team-b", [1, 0, 0]), new Float32Array([1, 0, 0]));

    const all = await store.searchL1Vector(new Float32Array([1, 0, 0]), 10);
    expect(all.map((r) => r.record_id).sort()).toEqual(["a", "b"]);
    expect(all[0].score).toBeGreaterThan(0.9);

    const scoped = await store.searchL1Vector(new Float32Array([1, 0, 0]), 10, undefined, { teamId: "team-a" });
    expect(scoped.map((r) => r.record_id)).toEqual(["a"]);
    store.close();
  });

  it("supports deferred L0 embedding updates", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 3 });
    await store.init();
    const ts = now();
    await store.upsertL0({
      id: "l0", sessionKey: "sk", sessionId: "sid", role: "user",
      messageText: "hello", recordedAt: ts, timestamp: Date.now(),
    });
    expect((await store.searchL0Vector(new Float32Array([1, 0, 0]), 5)).length).toBe(0);
    await store.updateL0Embedding!("l0", new Float32Array([1, 0, 0]));
    const hits = await store.searchL0Vector(new Float32Array([1, 0, 0]), 5);
    expect(hits.map((r) => r.record_id)).toEqual(["l0"]);
    store.close();
  });

  it("reindexAll preserves rows and refreshes vectors", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 3 });
    await store.init();
    const ts = now();
    await store.upsertL1({
      id: "l1", content: "keep me", type: "persona", priority: 50, scene_name: "",
      source_message_ids: [], metadata: {}, timestamps: [ts], createdAt: ts, updatedAt: ts,
      sessionKey: "sk", sessionId: "sid",
    });
    const result = await store.reindexAll(async () => new Float32Array([0, 1, 0]));
    expect(result.l1Count).toBe(1);
    expect((await store.queryL1Records()).map((r) => r.record_id)).toEqual(["l1"]);
    expect((await store.searchL1Vector(new Float32Array([0, 1, 0]), 5)).map((r) => r.record_id)).toEqual(["l1"]);
    store.close();
  });
});

describe("LanceMemoryStore review regressions", () => {
  it("L0 cursor uses recorded_at (not timestamp) and returns oldest-first rows", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await store.init();
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    await store.upsertL0(l0("m1", new Date(base + 1000).toISOString(), 3000));
    await store.upsertL0(l0("m2", new Date(base + 2000).toISOString(), 2000));
    await store.upsertL0(l0("m3", new Date(base + 3000).toISOString(), 1000));

    expect((await store.queryL0ForL1("sk", undefined, 2)).map((r) => r.record_id)).toEqual(["m1", "m2"]);
    expect((await store.queryL0ForL1("sk", base + 1000, 2)).map((r) => r.record_id)).toEqual(["m2", "m3"]);

    const groups = await store.queryL0GroupedBySessionId("sk", undefined, 3);
    expect(groups.map((g) => g.sessionId)).toEqual(["m3", "m2", "m1"]);
    store.close();
  });

  it("queryL0Paginated honours filters, DESC order and offset", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await store.init();
    const base = Date.parse("2026-02-01T00:00:00.000Z");
    for (let i = 1; i <= 5; i++) {
      await store.upsertL0(l0(`n${i}`, new Date(base + i).toISOString(), i, { sessionKey: i === 5 ? "other" : "sk" }));
    }
    const page1 = await store.queryL0Paginated({ limit: 2, offset: 0 });
    expect(page1.total).toBe(5);
    expect(page1.rows.map((r) => r.record_id)).toEqual(["n5", "n4"]);
    const page2 = await store.queryL0Paginated({ limit: 2, offset: 2 });
    expect(page2.rows.map((r) => r.record_id)).toEqual(["n3", "n2"]);

    const filtered = { limit: 10, offset: 0, sessionId: "sk", timeStartMs: 2, timeEndMs: 4 };
    expect((await store.queryL0Paginated(filtered)).rows.map((r) => r.record_id).sort()).toEqual(["n2", "n3", "n4"]);
    expect(await store.countL0(filtered)).toBe(3);
    expect(await store.countL0({ sessionId: "n5" })).toBe(1);
    store.close();
  });

  it("countL1/queryL1Paginated apply time range, DESC order and offset", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await store.init();
    for (const [id, sec] of [["a", "1"], ["b", "3"], ["c", "5"]] as const) {
      await store.upsertL1(l1(id, `2026-03-01T00:00:0${sec}.000Z`));
    }
    expect(await store.countL1({ timeStart: "2026-03-01T00:00:02.000Z", timeEnd: "2026-03-01T00:00:04.000Z" })).toBe(1);
    const page = await store.queryL1Paginated({
      limit: 1, offset: 1, timeStart: "2026-03-01T00:00:00.000Z", timeEnd: "2026-03-01T00:00:09.000Z",
    });
    expect(page.total).toBe(3);
    expect(page.rows.map((r) => r.record_id)).toEqual(["b"]);
    store.close();
  });

  it("clearMemoryContent narrows to the supplied userId", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await store.init();
    for (const user of ["u1", "u2"]) {
      const ts = new Date().toISOString();
      const scope = { teamId: "team", agentId: "agent", userId: user };
      await store.upsertL0({ ...l0(`l0-${user}`, ts, 1), ...scope });
      await store.upsertL1({ ...l1(`l1-${user}`, ts), ...scope });
      await store.syncProfiles!([{
        id: `p-${user}`, type: "l2", filename: "f", content: user, contentMd5: "",
        version: 1, createdAtMs: 1, updatedAtMs: 1, ...scope,
      }]);
    }
    expect(await store.clearMemoryContent!({ teamId: "team", agentId: "agent", userId: "u1" }))
      .toEqual({ l0Deleted: 1, l1Deleted: 1, profilesDeleted: 1 });
    expect(await store.countL0({ teamId: "team", agentId: "agent" })).toBe(1);
    expect(await store.countL1({ teamId: "team", agentId: "agent" })).toBe(1);
    expect((await store.queryProfiles!({ teamId: "team", agentId: "agent" })).map((p) => p.id)).toEqual(["p-u2"]);
    store.close();
  });

  it("deleteL0BySession rejects empty ids and matches either session column", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await store.init();
    const ts = new Date().toISOString();
    await store.upsertL0({ ...l0("a", ts, 1), sessionKey: "target", sessionId: "" });
    await store.upsertL0({ ...l0("b", ts, 2), sessionKey: "other", sessionId: "target" });
    await store.upsertL0({ ...l0("c", ts, 3), sessionKey: "", sessionId: "" });

    await expect(store.deleteL0BySession!("  ")).rejects.toThrow(/non-empty sessionId/);
    expect(await store.deleteL0BySession!("target")).toBe(2);
    expect((await store.getAllL0Texts()).map((r) => r.record_id)).toEqual(["c"]);
    store.close();
  });

  it("does not advertise FTS when index creation fails", async () => {
    const spy = vi.spyOn(lance.Index, "fts").mockImplementation(() => { throw new Error("fts unavailable"); });
    try {
      const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
      await store.init();
      expect(store.isFtsAvailable()).toBe(false);
      expect(store.getCapabilities().ftsSearch).toBe(false);
      store.close();
    } finally {
      spy.mockRestore();
    }
  });

  it("a failed upsert leaves the previous row intact", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 3 });
    await store.init();
    const ts = new Date().toISOString();
    const record = l1("keep", ts);
    expect(await store.upsertL1(record, new Float32Array([1, 0, 0]))).toBe(true);
    // Force the transactional write itself to fail (delete-then-add used to
    // lose the old row in exactly this situation).
    const probe = await lance.connect(freshDir());
    const probeTable = await probe.createTable("probe", [{ id: "p" }], { mode: "overwrite" });
    const proto = Object.getPrototypeOf(probeTable) as any;
    const spy = vi.spyOn(proto, "mergeInsert").mockImplementation(() => {
      throw new Error("write failed");
    });
    try {
      expect(await store.upsertL1({ ...record, content: "replacement" })).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect((await store.queryL1Records()).map((r) => r.content)).toEqual(["keep"]);
    store.close();
  });
});

describe("LanceMemoryStore follow-up review fixes", () => {
  it("reuses an existing FTS index on reopen instead of rebuilding it", async () => {
    const dir = freshDir();
    const s1 = new LanceMemoryStore({ uri: dir, dimensions: 0 });
    await s1.init();
    s1.close();

    const probe = await lance.connect(freshDir());
    const probeTable = await probe.createTable("probe", [{ id: "p" }], { mode: "overwrite" });
    const proto = Object.getPrototypeOf(probeTable) as any;
    const spy = vi.spyOn(proto, "createIndex");
    try {
      const s2 = new LanceMemoryStore({ uri: dir, dimensions: 0 });
      await s2.init();
      expect(spy).not.toHaveBeenCalled();
      s2.close();
    } finally {
      spy.mockRestore();
    }
  });

  it("deleteL0/deleteL1 only report success when a row was actually removed", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await store.init();
    const ts = new Date().toISOString();

    await store.upsertL0({ ...l0("l0-a", ts, 1), teamId: "team-a" });
    expect(await store.deleteL0("missing")).toBe(false);
    expect(await store.deleteL0("l0-a", { teamId: "team-b" })).toBe(false);
    expect(await store.countL0()).toBe(1);
    expect(await store.deleteL0("l0-a", { teamId: "team-a" })).toBe(true);
    expect(await store.countL0()).toBe(0);

    await store.upsertL1({ ...l1("l1-a", ts), teamId: "team-a" });
    expect(await store.deleteL1("missing")).toBe(false);
    expect(await store.deleteL1("l1-a", { teamId: "team-b" })).toBe(false);
    expect(await store.countL1()).toBe(1);
    expect(await store.deleteL1("l1-a", { teamId: "team-a" })).toBe(true);
    expect(await store.countL1()).toBe(0);
    store.close();
  });

  it("syncProfiles enforces baselineVersion to reject stale writes", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await store.init();
    const base = {
      type: "l2" as const, filename: "f", contentMd5: "", teamId: "team", agentId: "agent",
      createdAtMs: 1, updatedAtMs: 1,
    };
    await store.syncProfiles!([{ ...base, id: "p", content: "v1", version: 1 }]);

    await expect(
      store.syncProfiles!([{ ...base, id: "p", content: "stale", version: 2, baselineVersion: 0 }]),
    ).rejects.toThrow(/conflict/i);
    expect((await store.pullProfiles!()).map((p) => p.content)).toEqual(["v1"]);

    await store.syncProfiles!([{ ...base, id: "p", content: "v2", version: 2, baselineVersion: 1 }]);
    expect((await store.pullProfiles!()).map((p) => p.content)).toEqual(["v2"]);

    // A new row may be created with a zero baseline.
    await store.syncProfiles!([{ ...base, id: "q", content: "new", version: 1, baselineVersion: 0 }]);
    expect((await store.pullProfiles!()).map((p) => p.id).sort()).toEqual(["p", "q"]);

    // Without a baseline the write stays an unconditional upsert.
    await store.syncProfiles!([{ ...base, id: "p", content: "v3", version: 3 }]);
    expect((await store.pullProfiles!()).find((p) => p.id === "p")!.content).toBe("v3");
    store.close();
  });

  it("TTL cleanup ignores empty timestamps and blocks deleting more than 80% at once", async () => {
    const cutoff = "2026-01-01T00:00:00.000Z";

    const l0Store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await l0Store.init();
    await l0Store.upsertL0(l0("empty", "", 1));
    await l0Store.upsertL0(l0("old", "2020-01-01T00:00:00.000Z", 2));
    await l0Store.upsertL0(l0("new", "2030-01-01T00:00:00.000Z", 3));
    expect(await l0Store.deleteL0Expired(cutoff)).toBe(1);
    expect((await l0Store.getAllL0Texts()).map((r) => r.record_id).sort()).toEqual(["empty", "new"]);
    l0Store.close();

    const l0Bulk = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await l0Bulk.init();
    for (const id of ["a", "b", "c", "d", "e"]) {
      await l0Bulk.upsertL0(l0(id, "2020-01-01T00:00:00.000Z", 1));
    }
    expect(await l0Bulk.deleteL0Expired(cutoff)).toBe(0);
    expect(await l0Bulk.countL0()).toBe(5);
    l0Bulk.close();

    const l1Store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await l1Store.init();
    await l1Store.upsertL1(l1("empty", ""));
    await l1Store.upsertL1(l1("old", "2020-01-01T00:00:00.000Z"));
    await l1Store.upsertL1(l1("new", "2030-01-01T00:00:00.000Z"));
    expect(await l1Store.deleteL1Expired(cutoff)).toBe(1);
    expect((await l1Store.queryL1Records()).map((r) => r.record_id).sort()).toEqual(["empty", "new"]);
    l1Store.close();

    const l1Bulk = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await l1Bulk.init();
    for (const id of ["a", "b", "c", "d", "e"]) {
      await l1Bulk.upsertL1(l1(id, "2020-01-01T00:00:00.000Z"));
    }
    expect(await l1Bulk.deleteL1Expired(cutoff)).toBe(0);
    expect(await l1Bulk.countL1()).toBe(5);
    l1Bulk.close();
  });

  it("adds a vector column and requests reindex when enabling embeddings later", async () => {
    const dir = freshDir();
    const s1 = new LanceMemoryStore({ uri: dir, dimensions: 0 });
    await s1.init();
    await s1.upsertL1(l1("a", "2026-01-01T00:00:00.000Z"));
    await s1.upsertL0(l0("m", "2026-01-01T00:00:00.000Z", 1));
    s1.close();

    const s2 = new LanceMemoryStore({ uri: dir, dimensions: 3 });
    const info = await s2.init({ provider: "openai", model: "m1" });
    expect(info.needsReindex).toBe(true);
    expect(s2.getCapabilities().vectorSearch).toBe(true);
    expect(await s2.upsertL1(l1("b", "2026-01-01T00:00:00.000Z"), new Float32Array([1, 0, 0]))).toBe(true);
    expect((await s2.searchL1Vector(new Float32Array([1, 0, 0]), 5)).map((r) => r.record_id)).toEqual(["b"]);
    const re = await s2.reindexAll(async () => new Float32Array([1, 0, 0]));
    expect(re).toEqual({ l1Count: 2, l0Count: 1 });
    expect((await s2.searchL1Vector(new Float32Array([1, 0, 0]), 5)).map((r) => r.record_id).sort()).toEqual(["a", "b"]);
    expect((await s2.searchL0Vector(new Float32Array([1, 0, 0]), 5)).map((r) => r.record_id)).toEqual(["m"]);
    s2.close();
  });

  it("migrates the vector column and requests reindex when dimensions change", async () => {
    const dir = freshDir();
    const s1 = new LanceMemoryStore({ uri: dir, dimensions: 3 });
    await s1.init({ provider: "openai", model: "m1" });
    expect(await s1.upsertL1(l1("a", "2026-01-01T00:00:00.000Z", { content: "lantern" }), new Float32Array([1, 0, 0]))).toBe(true);
    expect(await s1.upsertL0(l0("m", "2026-01-01T00:00:00.000Z", 1), new Float32Array([1, 0, 0]))).toBe(true);
    expect((await s1.searchL1Fts("lantern", 5)).map((r) => r.record_id)).toEqual(["a"]);
    s1.close();

    const s2 = new LanceMemoryStore({ uri: dir, dimensions: 4 });
    const info = await s2.init({ provider: "openai", model: "m1" });
    expect(info.needsReindex).toBe(true);
    // The old 3-dim column must be gone: stale vectors are not searchable.
    expect(await s2.searchL1Vector(new Float32Array([1, 0, 0, 0]), 5)).toEqual([]);
    expect(await s2.searchL0Vector(new Float32Array([1, 0, 0, 0]), 5)).toEqual([]);
    // FTS survives the vector-column migration.
    expect((await s2.searchL1Fts("lantern", 5)).map((r) => r.record_id)).toEqual(["a"]);
    expect(await s2.upsertL1(l1("b", "2026-01-01T00:00:00.000Z"), new Float32Array([0, 1, 0, 0]))).toBe(true);
    expect((await s2.searchL1Vector(new Float32Array([0, 1, 0, 0]), 5)).map((r) => r.record_id)).toEqual(["b"]);
    const re = await s2.reindexAll(async () => new Float32Array([0, 1, 0, 0]));
    expect(re).toEqual({ l1Count: 2, l0Count: 1 });
    expect((await s2.searchL1Vector(new Float32Array([0, 1, 0, 0]), 5)).map((r) => r.record_id).sort()).toEqual(["a", "b"]);
    expect((await s2.searchL0Vector(new Float32Array([0, 1, 0, 0]), 5)).map((r) => r.record_id)).toEqual(["m"]);
    s2.close();
  });

  it("clears stale vectors and requests reindex when the embedding model changes", async () => {
    const dir = freshDir();
    const s1 = new LanceMemoryStore({ uri: dir, dimensions: 3 });
    await s1.init({ provider: "openai", model: "m1" });
    await s1.upsertL1(l1("a", "2026-01-01T00:00:00.000Z"), new Float32Array([1, 0, 0]));
    s1.close();

    const s2 = new LanceMemoryStore({ uri: dir, dimensions: 3 });
    const info = await s2.init({ provider: "openai", model: "m2" });
    expect(info.needsReindex).toBe(true);
    expect(await s2.searchL1Vector(new Float32Array([1, 0, 0]), 5)).toEqual([]);
    expect((await s2.reindexAll(async () => new Float32Array([0, 1, 0]))).l1Count).toBe(1);
    expect((await s2.searchL1Vector(new Float32Array([0, 1, 0]), 5)).map((r) => r.record_id)).toEqual(["a"]);
    s2.close();

    const s3 = new LanceMemoryStore({ uri: dir, dimensions: 3 });
    const info3 = await s3.init({ provider: "openai", model: "m2" });
    expect(info3.needsReindex).toBe(false);
    expect((await s3.searchL1Vector(new Float32Array([0, 1, 0]), 5)).map((r) => r.record_id)).toEqual(["a"]);
    s3.close();
  });

  it("stores timestamp_start/end as the min/max timestamps", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await store.init();
    await store.upsertL1({
      ...l1("a", "2026-01-03T00:00:00.000Z"),
      timestamps: [
        "2026-01-03T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
        "2026-01-02T00:00:00.000Z",
      ],
    });
    const [row] = await store.queryL1Records({ recordIds: ["a"] });
    expect(row.timestamp_str).toBe("2026-01-03T00:00:00.000Z");
    expect(row.timestamp_start).toBe("2026-01-01T00:00:00.000Z");
    expect(row.timestamp_end).toBe("2026-01-03T00:00:00.000Z");
    store.close();
  });

  it("close() releases the connection so the same instance can be re-initialized", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await store.init();
    await store.upsertL0(l0("a", new Date().toISOString(), 1));
    expect(await store.countL0()).toBe(1);
    store.close();
    expect(store.isDegraded()).toBe(false);
    const res = await store.init();
    expect(res.needsReindex).toBe(false);
    expect(await store.countL0()).toBe(1);
    store.close();
  });

  it("insertL0Batch rejects duplicate record ids instead of appending duplicate rows", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await store.init();
    const ts = new Date().toISOString();
    expect(await store.insertL0Batch!([l0("a", ts, 1), l0("b", ts, 2)])).toBe(2);
    await expect(store.insertL0Batch!([l0("b", ts, 3)])).rejects.toThrow(/duplicate/i);
    expect(await store.countL0()).toBe(2);
    // Duplicates inside the same batch are rejected too.
    await expect(store.insertL0Batch!([l0("c", ts, 4), l0("c", ts, 5)])).rejects.toThrow(/duplicate/i);
    expect(await store.countL0()).toBe(2);
    store.close();
  });

  it("defaults task_id to an empty string like SQLite", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await store.init();
    const ts = new Date().toISOString();
    await store.upsertL1(l1("l1", ts));
    await store.upsertL0(l0("l0", ts, 1));
    const [r1] = await store.queryL1Records({ recordIds: ["l1"] });
    const [r0] = await store.queryL0ForL1("sk");
    expect(r1.task_id).toBe("");
    expect(r0.task_id).toBe("");
    expect((await store.queryL1Records({ taskId: "" })).map((r) => r.record_id)).toEqual(["l1"]);
    store.close();
  });
});
