/**
 * Regression test for #1996: the SQLite backend silently ignored
 * `L1QueryFilter.recordIds`, so `queryL1Records({ recordIds: [id] })` fell
 * through to `stmtQueryAll` and returned every L1 row ordered by `updated_time`
 * ASC. Callers that address a single record — most importantly
 * `/v3/meta/atomic/update` (`src/gateway/v2-router.ts`, `existing[0]`) — then
 * resolved the OLDEST row in the table and wrote it back under the requested
 * `record_id`, corrupting that record's content and tenant fields.
 *
 * MongoDB (`_id: { $in: [...] }`) and TCVDB (`documentIds`) already honor the
 * filter, including the "empty array means no filter" convention; these tests
 * pin the SQLite backend to the same contract.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { VectorStore } from "./memory-store.js";
import type { MemoryRecord } from "../../record/l1-writer.js";

function makeRecord(id: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const updatedAt = overrides.updatedAt ?? "2026-01-01T00:00:00.000Z";
  return {
    id,
    content: `content-of-${id}`,
    type: "episodic",
    priority: 50,
    scene_name: "default",
    source_message_ids: [],
    metadata: {},
    timestamps: [updatedAt],
    createdAt: updatedAt,
    updatedAt,
    version: 1,
    sessionKey: "session-key",
    sessionId: "session-id",
    ...overrides,
  };
}

describe("VectorStore.queryL1Records recordIds (#1996)", () => {
  let dir: string;
  let store: VectorStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "l1-record-ids-"));
    // dimensions=0 keeps the store in metadata/FTS-only mode (no sqlite-vec needed).
    store = new VectorStore(join(dir, "vectors.db"), 0);
    store.init();
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns the requested row instead of the oldest row in the table", () => {
    expect(store.upsertL1(makeRecord("oldest"), undefined)).toBe(true);
    expect(
      store.upsertL1(
        makeRecord("target", { updatedAt: "2026-01-02T00:00:00.000Z" }),
        undefined,
      ),
    ).toBe(true);

    const rows = store.queryL1Records({ recordIds: ["target"] });

    expect(rows.map((row) => row.record_id)).toEqual(["target"]);
    expect(rows[0]?.content).toBe("content-of-target");
  });

  it("returns an empty array when none of the ids exist", () => {
    store.upsertL1(makeRecord("a"), undefined);

    expect(store.queryL1Records({ recordIds: ["missing"] })).toEqual([]);
  });

  it("treats an empty recordIds array as 'no filter' (Mongo/TCVDB parity)", () => {
    store.upsertL1(makeRecord("a"), undefined);
    store.upsertL1(makeRecord("b"), undefined);

    expect(store.queryL1Records({ recordIds: [] })).toHaveLength(2);
  });

  it("dedupes ids, keeps residual predicates and leaves other rows untouched", () => {
    store.upsertL1(makeRecord("a", { sessionId: "s1" }), undefined);
    store.upsertL1(makeRecord("b", { sessionId: "s2" }), undefined);

    expect(store.queryL1Records({ recordIds: ["a", "b", "a"] }).map((r) => r.record_id)).toEqual([
      "a",
      "b",
    ]);
    expect(store.queryL1Records({ recordIds: ["a"], sessionId: "s1" })).toHaveLength(1);
    expect(store.queryL1Records({ recordIds: ["a"], sessionId: "s2" })).toEqual([]);

    // Mirror the /atomic/update flow: read the addressed record, write it back.
    const record = store.queryL1Records({ recordIds: ["a"] })[0];
    expect(record?.record_id).toBe("a");
    expect(
      store.upsertL1(
        makeRecord("a", {
          content: "rewritten",
          sessionId: "s1",
          updatedAt: record?.updated_time ?? "2026-01-01T00:00:00.000Z",
        }),
        undefined,
      ),
    ).toBe(true);

    expect(store.queryL1Records({ recordIds: ["a"] })[0]?.content).toBe("rewritten");
    expect(store.queryL1Records({ recordIds: ["b"] })[0]?.content).toBe("content-of-b");
  });
});
