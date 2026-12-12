import { describe, expect, it } from "vitest";

import { classifyL1Backlog } from "./l1-backlog.js";

const BATCH_QUERY = 20; // 2 * L1_BATCH_PROCESS(10)

describe("classifyL1Backlog", () => {
  it("flags a full backlog when a whole page came back and the cursor moved", () => {
    const flags = classifyL1Backlog({
      queriedCount: BATCH_QUERY, batchQuery: BATCH_QUERY, sliceEnd: 10,
      cursorBefore: 1000, cursorAfter: 2000,
    });
    expect(flags).toEqual({ hasFullBacklog: true, hasMore: false });
  });

  it("defers to the idle timer for a partial tail", () => {
    const flags = classifyL1Backlog({
      queriedCount: 14, batchQuery: BATCH_QUERY, sliceEnd: 10,
      cursorBefore: 1000, cursorAfter: 2000,
    });
    expect(flags).toEqual({ hasFullBacklog: false, hasMore: true });
  });

  it("reports no backlog when everything returned was processed", () => {
    const flags = classifyL1Backlog({
      queriedCount: 7, batchQuery: BATCH_QUERY, sliceEnd: 7,
      cursorBefore: 1000, cursorAfter: 2000,
    });
    expect(flags).toEqual({ hasFullBacklog: false, hasMore: false });
  });

  // #2069: a full page with unprocessed rows is not a backlog if the round made
  // no progress — the cursor stayed put, so re-enqueueing would spin forever.
  it("does not flag a full backlog when the cursor did not advance", () => {
    const flags = classifyL1Backlog({
      queriedCount: BATCH_QUERY, batchQuery: BATCH_QUERY, sliceEnd: 10,
      cursorBefore: 2000, cursorAfter: 2000,
    });
    expect(flags).toEqual({ hasFullBacklog: false, hasMore: false });
  });

  // A stalled cursor also rules out the small tail: hasMore schedules the idle
  // timer, which enqueues another round, which reads the same rows again.
  it("does not defer a stalled round to the idle timer", () => {
    const flags = classifyL1Backlog({
      queriedCount: BATCH_QUERY, batchQuery: BATCH_QUERY, sliceEnd: 10,
      cursorBefore: 100, cursorAfter: 100,
    });
    expect(flags).toEqual({ hasFullBacklog: false, hasMore: false });
  });

  it("still defers a partial tail that moved the cursor", () => {
    const flags = classifyL1Backlog({
      queriedCount: 14, batchQuery: BATCH_QUERY, sliceEnd: 10,
      cursorBefore: 100, cursorAfter: 150,
    });
    expect(flags).toEqual({ hasFullBacklog: false, hasMore: true });
  });
});
