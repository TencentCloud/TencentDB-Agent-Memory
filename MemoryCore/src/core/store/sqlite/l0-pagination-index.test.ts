import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { L0PaginatedFilter, L0Record } from "../types.js";
import { VectorStore } from "./memory-store.js";

const INDEX = "idx_l0_team_agent_user_ts";
const scope = { teamId: "team", userId: "user", agentId: "agent" };
const start = Date.parse("2026-01-01T00:00:00.000Z");
const minute = 60_000;

/** 60 messages in the scope under test, plus neighbours that differ in exactly one dimension. */
function fixture(): L0Record[] {
  const tenants = [scope, { ...scope, teamId: "other" }, { ...scope, userId: "other" }, { ...scope, agentId: "other" }];
  return tenants.flatMap((tenant, t) =>
    Array.from({ length: 60 }, (_, i): L0Record => {
      // Insertion order differs from message time, and every timestamp is unique.
      const timestamp = start + ((i * 7) % 60) * minute + t;
      return {
        ...tenant,
        id: `${t}-${i}`,
        sessionKey: `key-${i % 4}`,
        sessionId: `session-${i % 4}`,
        taskId: i % 3 === 0 ? "task" : "",
        role: i % 2 ? "assistant" : "user",
        messageText: `message ${t}-${i}`,
        recordedAt: new Date(start + 90 * minute + i).toISOString(),
        timestamp,
      };
    }),
  );
}

const filters: Array<[string, Omit<L0PaginatedFilter, "limit" | "offset">]> = [
  ["tenant", scope],
  ["tenant and time window", { ...scope, timeStartMs: start + 10 * minute, timeEndMs: start + 40 * minute }],
  ["tenant and task", { ...scope, taskId: "task" }],
  ["tenant and session id", { ...scope, sessionId: "session-1" }],
  ["tenant and session key", { ...scope, sessionId: "key-1" }],
  ["tenant, session, task and time window", {
    ...scope, sessionId: "session-1", taskId: "task", timeStartMs: start, timeEndMs: start + 50 * minute,
  }],
];

describe("SQLite L0 pagination", () => {
  let store: VectorStore;
  const records = fixture();

  beforeEach(() => {
    store = new VectorStore(":memory:", 0);
    store.init();
    for (const record of records) expect(store.upsertL0(record, undefined)).toBe(true);
  });

  afterEach(() => store.close());

  /** Query plans of the statements the store actually issues while `run` executes. */
  function plans(run: () => unknown): string[] {
    const db = store.getRawDb();
    const prepare = vi.spyOn(db, "prepare");
    run();
    const statements = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    return statements.map((sql) =>
      db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((step) => String(step.detail)).join("; "),
    );
  }

  it.each(filters)("returns every matching message once, newest first: %s", (_name, filter) => {
    const expected = records
      .filter((r) => r.teamId === filter.teamId && r.userId === filter.userId && r.agentId === filter.agentId)
      .filter((r) => !filter.sessionId || r.sessionId === filter.sessionId || r.sessionKey === filter.sessionId)
      .filter((r) => !filter.taskId || r.taskId === filter.taskId)
      .filter((r) => r.timestamp >= (filter.timeStartMs ?? 0) && r.timestamp <= (filter.timeEndMs ?? Infinity))
      .sort((a, b) => b.timestamp - a.timestamp)
      .map((r) => r.id);
    expect(expected.length).toBeGreaterThan(0);

    const seen: string[] = [];
    for (let offset = 0; offset < expected.length; offset += 7) {
      const page = store.queryL0Paginated({ ...filter, limit: 7, offset });
      expect(page.total).toBe(expected.length);
      seen.push(...page.rows.map((row) => row.record_id));
    }
    expect(seen).toEqual(expected);
    expect(store.countL0(filter)).toBe(expected.length);
  });

  // Only the index and the missing sort matter; the rest of the plan text is not a
  // stable interface. Checked with SQLite 3.49.1 (Node 22.16.0) and 3.54.1 (Node 22.24.0).
  it.each(filters)("counts without reading the table and pages without sorting: %s", (_name, filter) => {
    const [pageCount, page] = plans(() => store.queryL0Paginated({ ...filter, limit: 20, offset: 0 }));
    const [count] = plans(() => store.countL0(filter));

    const covering = new RegExp(`covering index ${INDEX}\\b`, "i");
    expect(pageCount).toMatch(covering);
    expect(count).toMatch(covering);
    expect(page).toMatch(new RegExp(`index ${INDEX}\\b`, "i"));
    expect(page).not.toMatch(/temp b-tree/i);
  });
});

describe("SQLite L0 pagination on an existing database", () => {
  let dir: string;

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "l0-pagination-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Open the database file, run `use`, and always release the file handle again. */
  function withStore<T>(use: (store: VectorStore) => T): T {
    const store = new VectorStore(join(dir, "vectors.db"), 0);
    try {
      store.init();
      return use(store);
    } finally {
      store.close();
    }
  }

  it("adds the index on the next start and keeps the stored messages", () => {
    const before = withStore((store) => {
      for (const record of fixture()) store.upsertL0(record, undefined);
      store.getRawDb().exec(`DROP INDEX IF EXISTS ${INDEX}`); // a database written by an earlier version
      return store.queryL0Paginated({ ...scope, limit: 20, offset: 20 });
    });

    withStore((store) => {
      const names = store.getRawDb().prepare("SELECT name FROM pragma_index_list('l0_conversations')").all();
      expect(names.map((row) => row.name)).toContain(INDEX);
      expect(store.queryL0Paginated({ ...scope, limit: 20, offset: 20 })).toEqual(before);
    });
  });
});
