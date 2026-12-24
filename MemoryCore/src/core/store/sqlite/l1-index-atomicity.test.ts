import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StatementSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeMemory, type MemoryRecord } from "../../record/l1-writer.js";
import { VectorStore } from "./memory-store.js";

const early = "2026-01-01T00:00:00.000Z";
const late = "2026-03-01T00:00:00.000Z";
const embedding = new Float32Array([0.1, 0.2, 0.3]);
let dir: string;
let store: VectorStore;
const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tdai-l1-atomicity-"));
  store = new VectorStore(join(dir, "memory.db"), 3, logger);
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

it("allows the next write after a one-off FTS error", () => {
  injectFtsFailure("stmtL1FtsInsert");
  expect(store.upsertL1(record("a", "papaya"), embedding)).toBe(false);
  expect(store.getL1FtsWriteState()).toBe("ready");
  expect(store.upsertL1(record("a", "papaya"), embedding)).toBe(true);
  expect(indexedIds("papaya")).toEqual(["a"]);
});

it("limits attempts during persistent FTS errors and clears the fault only after a committed FTS mutation", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  expect(store.upsertL1(record("a", "papaya"), embedding)).toBe(true);
  const insert = (store as unknown as { stmtL1FtsInsert: StatementSync }).stmtL1FtsInsert;
  const fault = vi.spyOn(insert, "run").mockImplementation(() => { throw new Error("FTS unavailable"); });
  expect(store.upsertL1(record("a", "mango"), embedding)).toBe(false);
  expect(store.upsertL1(record("a", "mango"), embedding)).toBe(false);
  expect(store.getL1FtsWriteState()).toBe("degraded");
  expect(store.isFtsAvailable()).toBe(true);
  expect(store.upsertL1(record("a", "mango"), embedding)).toBe(false);
  expect(store.deleteL1("a")).toBe(false);
  expect(store.deleteL1Batch(["a"])).toBe(false);
  expect(fault).toHaveBeenCalledTimes(2);
  expect(store.queryL1Records({ recordIds: ["a"] })).toMatchObject([{ content: "papaya" }]);
  expect(indexedIds("papaya")).toEqual(["a"]);
  expect(vectorIds()).toEqual(["a"]);

  now.mockReturnValue(31_000);
  expect(store.deleteL1Batch(["absent"], { sessionId: "test" })).toBe(true);
  expect(store.getL1FtsWriteState()).toBe("degraded");
  expect(store.upsertL1(record("a", "mango"), embedding)).toBe(false);
  expect(fault).toHaveBeenCalledTimes(3);
  fault.mockRestore();
  expect(store.upsertL1(record("a", "mango"), embedding)).toBe(false);
  now.mockReturnValue(61_000);
  expect(store.upsertL1(record("a", "mango"), embedding)).toBe(true);
  expect(store.getL1FtsWriteState()).toBe("ready");
  expect(indexedIds("mango")).toEqual(["a"]);
  expect(indexedIds("papaya")).toEqual([]);
});

it("preserves metadata and vector writes and deletes when FTS was not enabled", () => {
  (store as unknown as { ftsAvailable: boolean }).ftsAvailable = false;
  const insert = injectFtsFailure("stmtL1FtsInsert");
  const remove = injectFtsFailure("stmtL1FtsDelete");
  expect(store.getL1FtsWriteState()).toBe("disabled");
  expect(store.upsertL1(record("a", "papaya"), embedding)).toBe(true);
  expect(store.upsertL1(record("b", "mango"), embedding)).toBe(true);
  expect(vectorIds()).toEqual(["a", "b"]);
  expect(store.deleteL1("a")).toBe(true);
  expect(store.deleteL1Batch(["b"])).toBe(true);
  expect(store.countL1()).toBe(0);
  expect(vectorIds()).toEqual([]);
  expect(insert).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it("distinguishes a missing unfiltered ID from its FTS statement failing", () => {
  expect(store.deleteL1("absent")).toBe(false);
  expect(logger.warn).not.toHaveBeenCalled();
  injectFtsFailure("stmtL1FtsDelete");
  expect(store.deleteL1("absent")).toBe(false);
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("injected FTS write failure"));
});

it("warns when the writer's delete and upsert return false without exposing memory content", async () => {
  expect(store.upsertL1(record("old", "papaya"), embedding)).toBe(true);
  const failedDelete = vi.spyOn(store, "deleteL1Batch").mockReturnValue(false);
  const failedUpsert = vi.spyOn(store, "upsertL1").mockReturnValue(false);
  const written = await writeMemory({
    memory: record("new", "private-test-content"),
    decision: { record_id: "new", action: "merge", target_ids: ["old"] },
    baseDir: dir,
    sessionKey: "test-session",
    sessionId: "test",
    logger,
    vectorStore: store,
  });
  expect(written).not.toBeNull();
  expect(failedDelete).toHaveBeenCalledTimes(1);
  expect(failedUpsert).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("VectorStore delete did not commit"));
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("VectorStore upsert did not commit"));
  expect(logger.warn.mock.calls.flat().join(" ")).not.toContain("private-test-content");
  expect(logger.debug.mock.calls.flat().join(" ")).not.toContain("removed [old]");
});

it("does not enter FTS cooldown for repeated metadata failures before FTS runs", () => {
  const meta = (store as unknown as { stmtUpsertMeta: StatementSync }).stmtUpsertMeta;
  const fault = vi.spyOn(meta, "run").mockImplementation(() => { throw new Error("metadata unavailable"); });
  expect(store.upsertL1(record("a", "papaya"), embedding)).toBe(false);
  expect(store.upsertL1(record("a", "papaya"), embedding)).toBe(false);
  expect(store.getL1FtsWriteState()).toBe("ready");
  fault.mockRestore();
  expect(store.upsertL1(record("a", "papaya"), embedding)).toBe(true);
  expect(indexedIds("papaya")).toEqual(["a"]);
});
