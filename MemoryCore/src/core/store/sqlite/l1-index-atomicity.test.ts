import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StatementSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MemoryRecord } from "../../record/l1-writer.js";
import { VectorStore } from "./memory-store.js";

const early = "2026-01-01T00:00:00.000Z";
const late = "2026-03-01T00:00:00.000Z";
const embedding = new Float32Array([0.1, 0.2, 0.3]);
let dir: string;
let store: VectorStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tdai-l1-atomicity-"));
  store = new VectorStore(join(dir, "memory.db"), 3);
  store.init();
  expect(store.isDegraded()).toBe(false);
  expect(store.isFtsAvailable()).toBe(true);
});

afterEach(() => {
  store?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function record(id: string, content: string, updatedAt = early): MemoryRecord {
  return {
    id, content, type: "persona", priority: 50, scene_name: "preferences",
    source_message_ids: [], metadata: {}, timestamps: [early],
    createdAt: early, updatedAt, sessionKey: "test-session", sessionId: "test",
  };
}

function injectFtsFailure(name: "stmtL1FtsInsert" | "stmtL1FtsDelete") {
  // Fail exactly one FTS statement while exercising the public methods against
  // real SQLite metadata, vector, and keyword tables.
  const statement = (store as unknown as Record<typeof name, StatementSync>)[name];
  return vi.spyOn(statement, "run").mockImplementationOnce(() => {
    throw new Error("injected FTS write failure");
  });
}

function indexedIds(keyword: string): string[] {
  return store.searchL1Fts(keyword).map((row) => row.record_id).sort();
}

function vectorIds(): string[] {
  return (store.getRawDb().prepare("SELECT record_id FROM l1_vec").all() as { record_id: string }[])
    .map((row) => row.record_id).sort();
}

it("rolls back metadata and vector changes when an FTS insert fails after deleting the old entry", () => {
  const old = record("a", "papaya");
  expect(store.upsertL1(old, embedding)).toBe(true);
  const vectorBefore = store.getRawDb().prepare("SELECT embedding FROM l1_vec WHERE record_id = ?").get(old.id);
  injectFtsFailure("stmtL1FtsInsert");
  expect(store.upsertL1(record("a", "mango", late), new Float32Array([0.9, 0.8, 0.7]))).toBe(false);

  expect(store.queryL1Records({ recordIds: [old.id] })).toMatchObject([{ content: "papaya" }]);
  expect(store.getRawDb().prepare("SELECT embedding FROM l1_vec WHERE record_id = ?").get(old.id)).toEqual(vectorBefore);
  expect(indexedIds("papaya")).toEqual(["a"]);
  expect(indexedIds("mango")).toEqual([]);
});

it("rolls back a single L1 deletion when its FTS delete fails", () => {
  expect(store.upsertL1(record("a", "papaya"), embedding)).toBe(true);
  injectFtsFailure("stmtL1FtsDelete");
  expect(store.deleteL1("a")).toBe(false);
  expect(store.countL1()).toBe(1);
  expect(vectorIds()).toEqual(["a"]);
  expect(indexedIds("papaya")).toEqual(["a"]);
});

it("rolls back all L1 deletions when a later batch FTS delete fails", () => {
  expect(store.upsertL1(record("a", "papaya"), embedding)).toBe(true);
  expect(store.upsertL1(record("b", "papaya"), embedding)).toBe(true);
  const statement = (store as unknown as { stmtL1FtsDelete: StatementSync }).stmtL1FtsDelete;
  const run = statement.run.bind(statement);
  vi.spyOn(statement, "run").mockImplementationOnce(run).mockImplementationOnce(() => {
    throw new Error("injected later FTS delete failure");
  });
  expect(store.deleteL1Batch(["a", "b"])).toBe(false);
  expect(store.countL1()).toBe(2);
  expect(vectorIds()).toEqual(["a", "b"]);
  expect(indexedIds("papaya")).toEqual(["a", "b"]);
});
