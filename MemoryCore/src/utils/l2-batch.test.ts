import { describe, expect, it } from "vitest";
import { compareL2Cursors, sliceL2Batch } from "./l2-batch.js";

const rec = (id: string, updatedAt: string, len: number) => ({
  id,
  updatedAt,
  content: "x".repeat(len),
});

describe("sliceL2Batch budgets", () => {
  it("never exceeds maxRecords even when records share one timestamp", () => {
    const t = "2026-01-01T00:00:00.000Z";
    const records = [rec("a", t, 5), rec("b", t, 5), rec("c", t, 5), rec("d", t, 5)];
    const batch = sliceL2Batch(records, 2, 1000);
    expect(batch.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("never exceeds maxChars across same-timestamp records, but still takes one oversized record", () => {
    const t = "2026-01-01T00:00:00.000Z";
    const records = [rec("a", t, 80), rec("b", t, 80), rec("c", t, 80), rec("d", t, 80)];
    expect(sliceL2Batch(records, 10, 150).map((r) => r.id)).toEqual(["a"]);

    const huge = [rec("big", t, 500), rec("next", t, 10)];
    expect(sliceL2Batch(huge, 10, 150).map((r) => r.id)).toEqual(["big"]);
  });

  it("splits multiple same-timestamp groups cleanly with the composite cursor", () => {
    const t1 = "2026-01-01T00:00:00.000Z";
    const t2 = "2026-01-01T00:01:00.000Z";
    const all = [rec("a", t1, 5), rec("b", t1, 5), rec("c", t2, 5), rec("d", t2, 5)];

    const seen: string[] = [];
    let cursorTs = "";
    let cursorId = "";
    let remaining = all;
    for (let guard = 0; guard < 10 && remaining.length > 0; guard++) {
      const batch = sliceL2Batch(remaining, 2, 1000);
      for (const item of batch) {
        expect(compareL2Cursors(item.updatedAt, item.id, cursorTs, cursorId)).toBeGreaterThan(0);
        seen.push(item.id);
      }
      const last = batch[batch.length - 1]!;
      cursorTs = last.updatedAt;
      cursorId = last.id;
      remaining = remaining.filter((r) => compareL2Cursors(r.updatedAt, r.id, cursorTs, cursorId) > 0);
    }
    expect(seen).toEqual(["a", "b", "c", "d"]);
  });
});
