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
import { ProfileRowStorageBackend } from "../../storage/profile-row-backend.js";
import { parseConfig } from "../../../config.js";
import { createStoreBundle } from "../factory.js";
import { StorePool } from "../store-pool.js";
import { VectorStore } from "../sqlite/memory-store.js";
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

describe("LanceMemoryStore L2ncE review regressions", () => {
  const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

  it("supports rowfs roundtrip when teamId (or agentId) is omitted", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await store.init();

    const rowfs = new ProfileRowStorageBackend({
      store,
      isolation: { userId: "alice", agentId: "bot1" },
    });
    await rowfs.putObject("scene_blocks/work.md", "# Work\nhello");
    await rowfs.putObject("persona.md", "# Persona\nalice");

    expect((await rowfs.getObject("scene_blocks/work.md"))?.content.toString()).toBe("# Work\nhello");
    expect((await rowfs.getObject("persona.md"))?.content.toString()).toBe("# Persona\nalice");
    const listed = await rowfs.listObjects("scene_blocks/", { recursive: true });
    expect(listed.entries.map((e) => e.key)).toEqual(["scene_blocks/work.md"]);

    const [profile] = await store.pullProfiles!();
    expect(profile.teamId).toBeUndefined();

    // When both teamId and agentId are absent, lookup + listing still agree.
    const userOnly = new ProfileRowStorageBackend({ store, isolation: { userId: "bob" } });
    await userOnly.putObject("scene_blocks/life.md", "# Life");
    expect((await userOnly.getObject("scene_blocks/life.md"))?.content.toString()).toBe("# Life");
    expect((await userOnly.listObjects("scene_blocks/")).entries.map((e) => e.key)).toEqual([
      "scene_blocks/life.md",
    ]);
    store.close();
  });

  it("deleteL1Batch handles empty isolation filters and rejects calls after close()", async () => {
    const dir = freshDir();
    const store = new LanceMemoryStore({ uri: dir, dimensions: 0 });
    await store.init();
    const ts = new Date().toISOString();

    await store.upsertL1(l1("rec-1", ts));
    expect(await store.deleteL1Batch(["rec-1"], {})).toBe(true);
    expect(await store.countL1()).toBe(0);

    await store.upsertL1(l1("rec-2", ts));
    expect(await store.deleteL1Batch(["rec-2"], { teamId: undefined })).toBe(true);
    expect(await store.countL1()).toBe(0);

    await store.upsertL1(l1("rec-3", ts));
    store.close();
    expect(await store.deleteL1Batch(["rec-3"])).toBe(false);
    expect(await store.deleteL1Batch([])).toBe(false);

    const reopened = new LanceMemoryStore({ uri: dir, dimensions: 0 });
    await reopened.init();
    expect(await reopened.countL1()).toBe(1);
    reopened.close();
  });

  it("syncProfiles serializes concurrent optimistic-lock writes and propagates write errors", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 0 });
    await store.init();
    const base = {
      id: "p-race", type: "l2" as const, filename: "race.md", contentMd5: "md5",
      teamId: "team", agentId: "agent", createdAtMs: 1, updatedAtMs: 1,
    };
    await store.syncProfiles!([{ ...base, content: "v1", version: 1 }]);

    const results = await Promise.allSettled([
      store.syncProfiles!([{ ...base, content: "writer-a", version: 2, baselineVersion: 1 }]),
      store.syncProfiles!([{ ...base, content: "writer-b", version: 2, baselineVersion: 1 }]),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason)).toMatch(/conflict/i);

    const probe = await lance.connect(freshDir());
    const probeTable = await probe.createTable("probe", [{ id: "p" }], { mode: "overwrite" });
    const proto = Object.getPrototypeOf(probeTable) as any;
    const spy = vi.spyOn(proto, "mergeInsert").mockImplementation(() => {
      throw new Error("disk full");
    });
    try {
      await expect(
        store.syncProfiles!([{ ...base, content: "v3", version: 3 }]),
      ).rejects.toThrow("disk full");
    } finally {
      spy.mockRestore();
      probe.close();
    }
    store.close();
  });

  it("updates embedding_meta.json dimensions on schema migration even without providerInfo", async () => {
    const dir = freshDir();
    const s1 = new LanceMemoryStore({ uri: dir, dimensions: 3 });
    await s1.init({ provider: "openai", model: "m1" });
    s1.close();

    const s2 = new LanceMemoryStore({ uri: dir, dimensions: 4 });
    await s2.init();
    s2.close();
    expect(JSON.parse(fs.readFileSync(path.join(dir, "embedding_meta.json"), "utf8"))).toEqual({
      provider: "openai",
      model: "m1",
      dimensions: 4,
    });

    const s3 = new LanceMemoryStore({ uri: dir, dimensions: 0 });
    await s3.init();
    s3.close();
    expect(JSON.parse(fs.readFileSync(path.join(dir, "embedding_meta.json"), "utf8"))).toEqual({
      dimensions: 0,
    });
  });

  it("factory and StorePool disable vectorSearch when embedding.enabled is false", async () => {
    const dataDir = freshDir();
    const cfg = parseConfig({
      storeBackend: "lancedb",
      embedding: {
        enabled: false,
        provider: "openai",
        baseUrl: "https://example.invalid/v1",
        apiKey: "test-key",
        model: "text-embedding-3-small",
        dimensions: 1536,
      },
    });

    const bundle = createStoreBundle(cfg, { dataDir, logger });
    await bundle.store.init();
    expect(bundle.embedding).toBeUndefined();
    expect(bundle.store.getCapabilities().vectorSearch).toBe(false);
    bundle.store.close();

    const poolDir = freshDir();
    const pool = new StorePool({ mode: "lancedb", memoryCfg: cfg, dataDir: poolDir, logger });
    pool.setGraceCloseDelay(0);
    const pooled = await pool.getStore("default", null);
    expect(pooled.store.getCapabilities().vectorSearch).toBe(false);
    await pool.closeAll();
  });

  it("StorePool passes sendDimensions + providerInfo and triggers reindex on same-dim model change", async () => {
    const dataDir = freshDir();
    const fetchBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      fetchBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(
        JSON.stringify({ data: [{ embedding: [0, 1, 0], index: 0 }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const makeCfg = (model: string) => parseConfig({
      storeBackend: "lancedb",
      embedding: {
        enabled: true,
        provider: "openai",
        baseUrl: "https://example.invalid/v1",
        apiKey: "test-key",
        model,
        dimensions: 3,
        sendDimensions: false,
      },
    });

    const pool1 = new StorePool({ mode: "lancedb", memoryCfg: makeCfg("m1"), dataDir, logger });
    pool1.setGraceCloseDelay(0);
    const p1 = await pool1.getStore("default", null);
    expect(p1.needsReindex).toBeUndefined();
    await p1.embedding.embed("hello");
    expect(fetchBodies[0]).not.toHaveProperty("dimensions");

    const ts = new Date().toISOString();
    await p1.store.upsertL1(l1("row-1", ts, { content: "lantern" }), new Float32Array([1, 0, 0]));
    await pool1.closeAll();

    const pool2 = new StorePool({ mode: "lancedb", memoryCfg: makeCfg("m2"), dataDir, logger });
    pool2.setGraceCloseDelay(0);
    const p2 = await pool2.getStore("default", null);
    expect(p2.needsReindex).toBe(true);
    // closeAll waits for background reindex before closing the store.
    await pool2.closeAll();

    const meta = JSON.parse(fs.readFileSync(path.join(dataDir, "lance", "embedding_meta.json"), "utf8"));
    expect(meta).toEqual({ provider: "openai", model: "m2", dimensions: 3 });

    const verify = new LanceMemoryStore({ uri: path.join(dataDir, "lance"), dimensions: 3 });
    await verify.init({ provider: "openai", model: "m2" });
    const oldQueryHits = await verify.searchL1Vector(new Float32Array([1, 0, 0]), 5);
    expect(oldQueryHits[0]?.score ?? 0).toBeLessThan(0.01);
    const newQueryHits = await verify.searchL1Vector(new Float32Array([0, 1, 0]), 5);
    expect(newQueryHits.map((r) => r.record_id)).toEqual(["row-1"]);
    expect(newQueryHits[0].score).toBeGreaterThan(0.9);
    expect(fetchBodies).toHaveLength(2);
    expect(fetchBodies[1]).not.toHaveProperty("dimensions");
    verify.close();
  });
});

describe("LanceMemoryStore concurrent safety & pending reindex", () => {
  const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

  it("coalesces concurrent cold StorePool.getStore calls for lancedb", async () => {
    const dataDir = freshDir();
    const cfg = parseConfig({ storeBackend: "lancedb" });
    const pool = new StorePool({ mode: "lancedb", memoryCfg: cfg, dataDir, logger });
    pool.setGraceCloseDelay(0);

    const [p1, p2] = await Promise.all([
      pool.getStore("default", null),
      pool.getStore("default", null),
    ]);
    expect(p1).toBe(p2);
    expect(p1.store).toBe(p2.store);
    expect(p1.store.isDegraded()).toBe(false);

    const ts = new Date().toISOString();
    expect(await p1.store.upsertL1(l1("c1", ts))).toBe(true);
    expect(await p2.store.countL1()).toBe(1);
    await pool.closeAll();
  });

  it("reindexAll updates only vectors and does not overwrite concurrent content updates", async () => {
    const store = new LanceMemoryStore({ uri: freshDir(), dimensions: 3 });
    await store.init({ provider: "openai", model: "m1" });
    const ts = new Date().toISOString();
    const r1 = l1("r1", ts, { content: "old" });
    const r2 = l1("r2", ts, { content: "keep" });
    await store.upsertL1(r1, new Float32Array([1, 0, 0]));
    await store.upsertL1(r2, new Float32Array([1, 0, 0]));

    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    let oldEnteredResolve!: () => void;
    const oldEntered = new Promise<void>((resolve) => { oldEnteredResolve = resolve; });

    const reindexPromise = store.reindexAll(async (text) => {
      if (text === "old") {
        oldEnteredResolve();
        await oldGate;
      }
      return new Float32Array([0, 1, 0]);
    });

    await oldEntered;
    await store.upsertL1({ ...r1, content: "new" }, new Float32Array([0, 0, 1]));
    releaseOld();

    const res = await reindexPromise;
    expect(res.l1Count).toBe(1);

    const [row1] = await store.queryL1Records({ recordIds: ["r1"] });
    expect(row1.content).toBe("new");
    expect((await store.searchL1Vector(new Float32Array([0, 0, 1]), 1)).map((r) => r.record_id)).toEqual(["r1"]);
    expect((await store.searchL1Vector(new Float32Array([0, 1, 0]), 1)).map((r) => r.record_id)).toEqual(["r2"]);
    store.close();
  });

  it("persists pendingReindex across failed reindexAll attempts and retries via StorePool", async () => {
    const dir = freshDir();
    const s1 = new LanceMemoryStore({ uri: dir, dimensions: 3 });
    await s1.init({ provider: "openai", model: "m1" });
    await s1.upsertL1(l1("a", new Date().toISOString()), new Float32Array([1, 0, 0]));
    s1.close();

    const s2 = new LanceMemoryStore({ uri: dir, dimensions: 3 });
    const info2 = await s2.init({ provider: "openai", model: "m2" });
    expect(info2.needsReindex).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "embedding_meta.json"), "utf8")).pendingReindex).toBe(true);
    await expect(s2.reindexAll(async () => { throw new Error("embed down"); })).rejects.toThrow("embed down");
    s2.close();

    // Reopen with same m2: pendingReindex must still trigger needsReindex=true.
    const s3 = new LanceMemoryStore({ uri: dir, dimensions: 3 });
    const info3 = await s3.init({ provider: "openai", model: "m2" });
    expect(info3.needsReindex).toBe(true);
    expect((await s3.reindexAll(async () => new Float32Array([0, 1, 0]))).l1Count).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "embedding_meta.json"), "utf8")).pendingReindex).toBeUndefined();
    s3.close();

    const s4 = new LanceMemoryStore({ uri: dir, dimensions: 3 });
    const info4 = await s4.init({ provider: "openai", model: "m2" });
    expect(info4.needsReindex).toBe(false);
    expect((await s4.searchL1Vector(new Float32Array([0, 1, 0]), 5)).map((r) => r.record_id)).toEqual(["a"]);
    s4.close();

    // Same retry durability through StorePool background reindex:
    const dataDir = freshDir();
    const makeCfg = (model: string) => parseConfig({
      storeBackend: "lancedb",
      embedding: {
        enabled: true,
        provider: "openai",
        baseUrl: "https://example.invalid/v1",
        apiKey: "test-key",
        model,
        dimensions: 3,
      },
    });
    let failEmbed = false;
    vi.stubGlobal("fetch", async () => {
      if (failEmbed) {
        return new Response("bad request", { status: 400 });
      }
      return new Response(
        JSON.stringify({ data: [{ embedding: [0, 1, 0], index: 0 }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const pool1 = new StorePool({ mode: "lancedb", memoryCfg: makeCfg("m1"), dataDir, logger });
    pool1.setGraceCloseDelay(0);
    const p1 = await pool1.getStore("default", null);
    await p1.store.upsertL1(l1("row-p", new Date().toISOString()), new Float32Array([1, 0, 0]));
    await pool1.closeAll();

    failEmbed = true;
    const pool2 = new StorePool({ mode: "lancedb", memoryCfg: makeCfg("m2"), dataDir, logger });
    pool2.setGraceCloseDelay(0);
    const p2 = await pool2.getStore("default", null);
    expect(p2.needsReindex).toBe(true);
    await pool2.closeAll();
    expect(
      JSON.parse(fs.readFileSync(path.join(dataDir, "lance", "embedding_meta.json"), "utf8")).pendingReindex,
    ).toBe(true);

    failEmbed = false;
    const pool3 = new StorePool({ mode: "lancedb", memoryCfg: makeCfg("m2"), dataDir, logger });
    pool3.setGraceCloseDelay(0);
    const p3 = await pool3.getStore("default", null);
    expect(p3.needsReindex).toBe(true);
    await pool3.closeAll();
    expect(
      JSON.parse(fs.readFileSync(path.join(dataDir, "lance", "embedding_meta.json"), "utf8")).pendingReindex,
    ).toBeUndefined();
  });

  it("StorePool keeps sqlite init() without providerInfo so legacy sqlite DBs are untouched", async () => {
    const dataDir = freshDir();
    const cfg = parseConfig({
      storeBackend: "sqlite",
      embedding: {
        enabled: true,
        provider: "openai",
        baseUrl: "https://example.invalid/v1",
        apiKey: "test-key",
        model: "m1",
        dimensions: 3,
      },
    });
    const initSpy = vi.spyOn(VectorStore.prototype, "init");
    const pool = new StorePool({ mode: "sqlite", memoryCfg: cfg, dataDir, logger });
    pool.setGraceCloseDelay(0);
    try {
      const pooled = await pool.getStore("default", null);
      expect(initSpy).toHaveBeenCalledWith();
      expect(pooled.needsReindex).toBeUndefined();
    } finally {
      initSpy.mockRestore();
      await pool.closeAll();
    }
  });

  it("reindexAll preserves pendingReindex when a concurrent upsert modifies row text", async () => {
    const dir = freshDir();
    const s1 = new LanceMemoryStore({ uri: dir, dimensions: 3 });
    await s1.init({ provider: "openai", model: "m1" });
    const ts = new Date().toISOString();
    const r1 = l1("r1", ts, { content: "old" });
    await s1.upsertL1(r1, new Float32Array([1, 0, 0]));
    s1.close();

    const s2 = new LanceMemoryStore({ uri: dir, dimensions: 3 });
    const info = await s2.init({ provider: "openai", model: "m2" });
    expect(info.needsReindex).toBe(true);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });

    const reindexPromise = s2.reindexAll(async () => {
      enteredResolve();
      await gate;
      return new Float32Array([0, 1, 0]);
    });

    await entered;
    await s2.upsertL1({ ...r1, content: "new" });
    release();

    const res = await reindexPromise;
    expect(res.l1Count).toBe(0);
    expect(s2.hasPendingReindex()).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "embedding_meta.json"), "utf8")).pendingReindex).toBe(true);

    // Follow-up pass succeeds cleanly and clears pendingReindex.
    const res2 = await s2.reindexAll(async () => new Float32Array([0, 1, 0]));
    expect(res2.l1Count).toBe(1);
    expect(s2.hasPendingReindex()).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "embedding_meta.json"), "utf8")).pendingReindex).toBeUndefined();
    s2.close();
  });

  it("StorePool enforces maxStores under concurrent distinct-instance LanceDB cold starts", async () => {
    const dataDir = freshDir();
    const cfg = parseConfig({ storeBackend: "lancedb", embedding: { enabled: false } });
    const pool = new StorePool({ mode: "lancedb", memoryCfg: cfg, dataDir, maxStores: 1, logger });
    pool.setGraceCloseDelay(0);
    try {
      await Promise.all([
        pool.getStore("inst-a", null),
        pool.getStore("inst-b", null),
      ]);
      const internalPool = (pool as unknown as { pool: Map<string, unknown> }).pool;
      expect(internalPool.size).toBe(1);
    } finally {
      await pool.closeAll();
    }
  });

  it("StorePool.closeAll rejects concurrent getStore and leaves pool empty", async () => {
    const dataDir = freshDir();
    const cfg = parseConfig({ storeBackend: "lancedb", embedding: { enabled: false } });
    const pool = new StorePool({ mode: "lancedb", memoryCfg: cfg, dataDir, logger });
    pool.setGraceCloseDelay(0);
    await pool.getStore("inst-a", null);

    const closePromise = pool.closeAll();
    await expect(pool.getStore("inst-b", null)).rejects.toThrow(/closing/i);
    await closePromise;

    const internalPool = (pool as unknown as { pool: Map<string, unknown> }).pool;
    expect(internalPool.size).toBe(0);
  });
});
