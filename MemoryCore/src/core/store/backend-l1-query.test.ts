import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildMongoL1FindOptions, buildMongoL1Query, MONGO_L1_SUPPORTING_INDEXES } from "./mongodb/memory-store.js";
import { VectorStore } from "./sqlite/memory-store.js";
import { l1RecordToDoc } from "./mongodb/doc-mappers.js";
import { TcvdbMemoryStore, buildIsolationConditions } from "./tcvdb/memory-store.js";

const quietLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function tcvdbDoc(id: string, ts: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    text: `content ${id}`,
    type: "episodic",
    priority: 50,
    scene_name: "",
    session_key: "s1",
    session_id: "s1",
    team_id: "default",
    task_id: "",
    user_id: "default",
    agent_id: "default",
    version: 1,
    timestamp_str: ts,
    timestamp_start: ts,
    timestamp_end: ts,
    created_time_ms: Date.parse(ts),
    updated_time_ms: Date.parse(ts),
    metadata_json: "{}",
    ...extra,
  };
}

function queryTcvdbDataset(
  dataset: Array<Record<string, unknown>>,
  params: Record<string, unknown>,
  reorder?: (call: number, docs: Array<Record<string, unknown>>) => Array<Record<string, unknown>>,
  call = 1,
): Array<Record<string, unknown>> {
  const filter = String(params.filter ?? "");
  let docs = dataset;
  const eq = /updated_time_ms = (\d+)/.exec(filter);
  if (eq) {
    docs = docs.filter((d) => Number(d.updated_time_ms) === Number(eq[1]));
  } else {
    const ge = /updated_time_ms >= (\d+)/.exec(filter);
    if (ge) {
      docs = docs.filter((d) => Number(d.updated_time_ms) >= Number(ge[1]));
    } else {
      const gt = /updated_time_ms > (\d+)/.exec(filter);
      if (gt) docs = docs.filter((d) => Number(d.updated_time_ms) > Number(gt[1]));
    }
  }
  docs = [...docs].sort((a, b) => Number(a.updated_time_ms) - Number(b.updated_time_ms));
  if (reorder) docs = reorder(call, docs);
  const offset = Number(params.offset ?? 0);
  const limit = Number(params.limit ?? 100);
  return docs.slice(offset, offset + limit);
}

function makeTcvdbStore(handler: (params: Record<string, unknown>) => Array<Record<string, unknown>>) {
  const calls: Array<Record<string, unknown>> = [];
  const store = new TcvdbMemoryStore({
    url: "http://127.0.0.1:1",
    username: "root",
    apiKey: "test-key",
    database: "db",
  }, quietLogger);
  (store as any)._initPromise = Promise.resolve();
  (store as any).degraded = false;
  (store as any).client = {
    query: async (_collection: string, params: Record<string, unknown>) => {
      calls.push(params);
      return { documents: handler(params) };
    },
  };
  return { store, calls };
}

describe("Mongo/TCVDB L1 query alignment", () => {
  it("Mongo maps missing tenant to default and builds limit/sort/composite cursor options", () => {
    const doc = l1RecordToDoc({
      id: "m1",
      content: "hello",
      type: "episodic",
      priority: 50,
      scene_name: "",
      source_message_ids: [],
      metadata: {},
      timestamps: ["2026-01-01T00:00:00.000Z"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      sessionKey: "s1",
      sessionId: "s1",
      userId: "default",
    } as any);
    expect(doc.team_id).toBe("default");
    expect(doc.agent_id).toBe("default");

    const query = buildMongoL1Query({
      teamId: "default",
      agentId: "default",
      updatedAfter: "2026-01-01T00:00:00.000Z",
      afterRecordId: "m4",
    });
    expect(query.team_id).toEqual({ $in: ["default", ""] });
    expect(query.agent_id).toEqual({ $in: ["default", ""] });
    expect(query.$or).toEqual([
      { updated_time: { $gt: "2026-01-01T00:00:00.000Z" } },
      { updated_time: "2026-01-01T00:00:00.000Z", _id: { $gt: "m4" } },
    ]);

    const opts = buildMongoL1FindOptions({ limit: 7 });
    expect(opts.limit).toBe(7);
    expect(opts.sort).toEqual({ updated_time: 1, _id: 1 });
  });

  it("TCVDB isolation filter matches legacy empty tenant rows for default scope", () => {
    const conditions = buildIsolationConditions({ teamId: "default", agentId: "default" });
    expect(conditions).toEqual([
      '(team_id = "default" or team_id = "")',
      '(agent_id = "default" or agent_id = "")',
    ]);
  });

  it("TCVDB pushes limit/sort down and honors composite cursor without filtering primary key id", async () => {
    const t1 = "2026-01-01T00:00:00.000Z";
    const t2 = "2026-01-01T00:01:00.000Z";
    const dataset = [tcvdbDoc("a", t1), tcvdbDoc("b", t1), tcvdbDoc("c", t1), tcvdbDoc("d", t2)];
    const { store, calls } = makeTcvdbStore((params) => queryTcvdbDataset(dataset, params));

    const rows = await store.queryL1Records({
      teamId: "default",
      agentId: "default",
      updatedAfter: t1,
      afterRecordId: "b",
      limit: 2,
      throwOnError: true,
    });
    expect(rows.map((r) => r.record_id)).toEqual(["c", "d"]);
    // Two streaming pages + one complete same-ms group equality fetch.
    expect(calls).toHaveLength(3);
    expect(calls[0]!.limit).toBe(2);
    expect(calls[0]!.sort).toEqual([{ fieldName: "updated_time_ms", direction: "asc" }]);
    expect(String(calls[0]!.filter)).toContain('(team_id = "default" or team_id = "")');
    expect(String(calls[0]!.filter)).not.toContain("id >");
  });

  it("TCVDB keyset does not depend on stable offset order inside a same-timestamp group", async () => {
    const t = "2026-01-01T00:00:00.000Z";
    const t2 = "2026-01-01T00:01:00.000Z";
    const sameGroup = [tcvdbDoc("a", t), tcvdbDoc("b", t), tcvdbDoc("c", t), tcvdbDoc("d", t)];
    const dataset = [...sameGroup, tcvdbDoc("e", t2)];
    let call = 0;
    // Dynamically rotate the engine's same-ms order on every query, so offset
    // pages from different calls return different slices / duplicates.
    const { store } = makeTcvdbStore((params) => {
      call++;
      return queryTcvdbDataset(dataset, params, (n, docs) => {
        // Keep timestamps ascending but rotate ids inside each ms group.
        const out: Array<Record<string, unknown>> = [];
        let i = 0;
        while (i < docs.length) {
          const ts = Number(docs[i]!.updated_time_ms ?? 0);
          const group: Array<Record<string, unknown>> = [];
          while (i < docs.length && Number(docs[i]!.updated_time_ms ?? 0) === ts) {
            group.push(docs[i]!);
            i++;
          }
          const shift = group.length > 0 ? (n * 3) % group.length : 0;
          out.push(...group.slice(shift), ...group.slice(0, shift));
        }
        return out;
      }, call);
    });

    const page1 = await store.queryL1Records({
      teamId: "default",
      updatedAfter: t,
      afterRecordId: "a",
      limit: 2,
      throwOnError: true,
    });
    expect(page1.map((r) => r.record_id)).toEqual(["b", "c"]);

    const page2 = await store.queryL1Records({
      teamId: "default",
      updatedAfter: t,
      afterRecordId: "c",
      limit: 2,
      throwOnError: true,
    });
    expect(page2.map((r) => r.record_id)).toEqual(["d", "e"]);

    const seen: string[] = [];
    let cursorTs: string | undefined;
    let cursorId: string | undefined;
    for (let i = 0; i < 12; i++) {
      const rows = await store.queryL1Records({
        teamId: "default",
        ...(cursorTs ? { updatedAfter: cursorTs, afterRecordId: cursorId } : {}),
        limit: 1,
        throwOnError: true,
      });
      if (rows.length === 0) break;
      seen.push(...rows.map((r) => r.record_id));
      cursorTs = rows[rows.length - 1]!.updated_time;
      cursorId = rows[rows.length - 1]!.record_id;
    }
    expect(seen).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("Mongo declares the supporting {updated_time, _id} index for keyset sort", () => {
    expect(MONGO_L1_SUPPORTING_INDEXES.some(
      (idx) => JSON.stringify(idx.key) === JSON.stringify({ updated_time: 1, _id: 1 }),
    )).toBe(true);
  });

  it("TCVDB keyset orders same-timestamp groups by record_id and never skips siblings across pages", async () => {
    const t = "2026-01-01T00:00:00.000Z";
    // Engine returns same-millisecond rows in reverse id order, possibly split
    // across offset pages: cursor a + limit 2 must return [b, c], not [d, c].
    const engineOrder = [tcvdbDoc("d", t), tcvdbDoc("c", t), tcvdbDoc("b", t), tcvdbDoc("a", t)];
    const { store } = makeTcvdbStore((params) => {
      const offset = Number(params.offset ?? 0);
      const limit = Number(params.limit ?? 100);
      return engineOrder.slice(offset, offset + limit);
    });

    const page1 = await store.queryL1Records({
      teamId: "default",
      updatedAfter: t,
      afterRecordId: "a",
      limit: 2,
      throwOnError: true,
    });
    expect(page1.map((r) => r.record_id)).toEqual(["b", "c"]);

    const page2 = await store.queryL1Records({
      teamId: "default",
      updatedAfter: t,
      afterRecordId: "c",
      limit: 2,
      throwOnError: true,
    });
    expect(page2.map((r) => r.record_id)).toEqual(["d"]);

    // Full cursor sweep with limit=1 consumes every record exactly once.
    const seen: string[] = [];
    let cursorTs: string | undefined;
    let cursorId: string | undefined;
    for (let i = 0; i < 10; i++) {
      const rows = await store.queryL1Records({
        teamId: "default",
        ...(cursorTs ? { updatedAfter: cursorTs, afterRecordId: cursorId } : {}),
        limit: 1,
        throwOnError: true,
      });
      if (rows.length === 0) break;
      seen.push(...rows.map((r) => r.record_id));
      cursorTs = rows[rows.length - 1]!.updated_time;
      cursorId = rows[rows.length - 1]!.record_id;
    }
    expect(seen).toEqual(["a", "b", "c", "d"]);
  });

  it("SQLite honors recordIds filtering with parameterized IN", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tdai-sqlite-recordids-"));
    const store = new VectorStore(path.join(tmpDir, "vectors.db"), 0, quietLogger);
    store.init();
    try {
      const base = {
        content: "",
        type: "episodic" as const,
        priority: 50,
        scene_name: "",
        source_message_ids: [],
        metadata: {},
        timestamps: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        version: 1,
        sessionKey: "s1",
        sessionId: "s1",
        teamId: "default",
        userId: "default",
        agentId: "default",
      };
      store.upsertL1({ ...base, id: "a", content: "A", updatedAt: "2026-01-01T00:00:01.000Z" }, undefined);
      store.upsertL1({ ...base, id: "b", content: "B", updatedAt: "2026-01-01T00:00:02.000Z" }, undefined);

      expect(store.queryL1Records({ recordIds: ["b"] }).map((r) => r.record_id)).toEqual(["b"]);
      expect(store.queryL1Records({ recordIds: ["b", "a"] }).map((r) => r.record_id)).toEqual(["a", "b"]);
      expect(store.queryL1Records({ recordIds: [] }).map((r) => r.record_id)).toEqual(["a", "b"]);
    } finally {
      store.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("TCVDB full-scan path pushes limit and default-compatible team filter", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const store = new TcvdbMemoryStore({
      url: "http://127.0.0.1:1",
      username: "root",
      apiKey: "test-key",
      database: "db",
    }, quietLogger);
    (store as any)._initPromise = Promise.resolve();
    (store as any).degraded = false;
    (store as any).client = {
      query: async (_collection: string, params: Record<string, unknown>) => {
        calls.push(params);
        return { documents: [tcvdbDoc("m1", "2026-01-01T00:00:00.000Z")] };
      },
    };
    const rows = await store.queryL1Records({ teamId: "default", limit: 5, throwOnError: true });
    expect(rows).toHaveLength(1);
    expect(calls[0]!.limit).toBe(5);
    expect(String(calls[0]!.filter)).toContain('(team_id = "default" or team_id = "")');
  });

  it("TCVDB composite cursor still returns siblings when the cursor record was deleted", async () => {
    const t = "2026-01-01T00:00:00.000Z";
    const { store } = makeTcvdbStore((params) => (
      Number(params.offset ?? 0) === 0
        ? [tcvdbDoc("a", t), tcvdbDoc("c", t), tcvdbDoc("d", t)]
        : []
    ));
    const rows = await store.queryL1Records({
      teamId: "default",
      updatedAfter: t,
      afterRecordId: "b", // deleted / not returned
      limit: 10,
      throwOnError: true,
    });
    expect(rows.map((r) => r.record_id)).toEqual(["c", "d"]);
  });

  it("TCVDB composite cursor handles arbitrary order inside the same timestamp group", async () => {
    const t = "2026-01-01T00:00:00.000Z";
    const { store } = makeTcvdbStore(() => [
      tcvdbDoc("d", t),
      tcvdbDoc("a", t),
      tcvdbDoc("c", t),
      tcvdbDoc("b", t),
    ]);
    const rows = await store.queryL1Records({
      teamId: "default",
      updatedAfter: t,
      afterRecordId: "b",
      limit: 10,
      throwOnError: true,
    });
    expect(rows.map((r) => r.record_id).sort()).toEqual(["c", "d"]);
  });

  it("TCVDB composite cursor returns every remaining tail record in the same group", async () => {
    const t = "2026-01-01T00:00:00.000Z";
    const { store } = makeTcvdbStore((params) => (
      Number(params.offset ?? 0) === 0
        ? [tcvdbDoc("b", t), tcvdbDoc("c", t), tcvdbDoc("d", t), tcvdbDoc("e", t)]
        : []
    ));
    const rows = await store.queryL1Records({
      teamId: "default",
      updatedAfter: t,
      afterRecordId: "b",
      limit: 10,
      throwOnError: true,
    });
    expect(rows.map((r) => r.record_id)).toEqual(["c", "d", "e"]);
  });

  it("TCVDB count-lower-than-actual still reads the full group (limit is page size)", async () => {
    const t = "2026-01-01T00:00:00.000Z";
    const docs = Array.from({ length: 80 }, (_, i) => (
      tcvdbDoc(`doc-${String(i).padStart(3, "0")}`, t)
    ));
    const { store } = makeTcvdbStore((params) => queryTcvdbDataset(docs, params));
    (store as any).client.count = async () => 40;
    const rows = await store.queryL1Records({
      teamId: "default",
      updatedAfter: t,
      afterRecordId: "doc-039",
      limit: 2,
      throwOnError: true,
    });
    expect(rows.map((r) => r.record_id)).toEqual(["doc-040", "doc-041"]);
  });

  it("TCVDB collects a dynamically reordered 250-row same-ms group completely with or without count", async () => {
    const t = "2026-01-01T00:00:00.000Z";
    const dataset = Array.from({ length: 250 }, (_, i) => (
      tcvdbDoc(`doc-${String(i).padStart(3, "0")}`, t)
    ));
    const expected = dataset.map((d) => String(d.id));

    for (const withCount of [true, false]) {
      let call = 0;
      const { store } = makeTcvdbStore((params) => {
        call++;
        return queryTcvdbDataset(dataset, params, (n, docs) => {
          if (docs.length === 0) return docs;
          // Reorder every call: offsets from different calls see different
          // same-ms positions, so partial pages would lose rows.
          const shift = (n * 37) % docs.length;
          return [...docs.slice(shift), ...docs.slice(0, shift)];
        }, call);
      });
      if (withCount) (store as any).client.count = async () => dataset.length;

      const rows = await store.queryL1Records({
        teamId: "default",
        limit: 250,
        throwOnError: true,
      });
      expect(rows.map((r) => r.record_id).sort()).toEqual(expected);
      expect(new Set(rows.map((r) => r.record_id)).size).toBe(250);
    }
  });

  it("TCVDB throws when a same-ms group is incomplete instead of returning a partial group", async () => {
    const t = "2026-01-01T00:00:00.000Z";
    const docs = Array.from({ length: 100 }, (_, i) => (
      tcvdbDoc(`doc-${String(i).padStart(3, "0")}`, t)
    ));

    // Count branch: client claims 250 rows but pagination only sees 100.
    {
      const { store } = makeTcvdbStore((params) => {
        const filter = String(params.filter ?? "");
        const offset = Number(params.offset ?? 0);
        const limit = Number(params.limit ?? 100);
        if (filter.includes("updated_time_ms = ")) {
          return offset === 0 ? docs : [];
        }
        return docs.slice(offset, offset + limit);
      });
      (store as any).client.count = async () => 250;
      await expect(store.queryL1Records({
        teamId: "default",
        updatedAfter: t,
        afterRecordId: "doc-000",
        limit: 2,
        throwOnError: true,
      })).rejects.toThrow(/incomplete timestamp group/);
    }

    // No-count branch: pagination never advances (stalled pages).
    {
      const { store } = makeTcvdbStore((params) => {
        const filter = String(params.filter ?? "");
        const offset = Number(params.offset ?? 0);
        const limit = Number(params.limit ?? 100);
        if (filter.includes("updated_time_ms = ")) return docs;
        return docs.slice(offset, offset + limit);
      });
      await expect(store.queryL1Records({
        teamId: "default",
        updatedAfter: t,
        afterRecordId: "doc-000",
        limit: 2,
        throwOnError: true,
      })).rejects.toThrow(/incomplete timestamp group/);
    }
  });
});
