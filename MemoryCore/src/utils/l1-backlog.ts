/**
 * Backlog classification for the L1 drain loop.
 *
 * The runner over-fetches `L1_BATCH_QUERY` (= 2 * L1_BATCH_PROCESS) L0 rows past
 * the cursor, processes at most `L1_BATCH_PROCESS` of them, and uses the rest as a
 * signal that more rows are waiting. `classifyL1Backlog` turns those raw counts
 * into the two flags the pipeline managers act on.
 */

export interface L1BacklogFlags {
  /** Drain immediately: another L1 round is enqueued right away. */
  hasFullBacklog: boolean;
  /** A small tail is left; defer to the idle timer instead of draining now. */
  hasMore: boolean;
}

export interface L1BacklogInput {
  /** Rows the over-fetch returned (bounded by the query limit). */
  queriedCount: number;
  /** The over-fetch limit, i.e. `L1_BATCH_QUERY` (= 2 * `L1_BATCH_PROCESS`). */
  batchQuery: number;
  /** How many of the returned rows this round actually processed. */
  sliceEnd: number;
  /** Cursor the round started from (`last_l1_cursor`, 0 when unset). */
  cursorBefore: number;
  /** Cursor the round ends on, i.e. max recordedAtMs of the processed slice. */
  cursorAfter: number;
}

export function classifyL1Backlog({
  queriedCount,
  batchQuery,
  sliceEnd,
  cursorBefore,
  cursorAfter,
}: L1BacklogInput): L1BacklogFlags {
  const hasUnprocessedInBatch = queriedCount > sliceEnd;
  // A full page with unprocessed rows only means there is more to do if this
  // round actually moved the cursor. When it did not, re-enqueueing the next
  // round would spin on the same rows until the backlog is exhausted (#2069).
  const cursorAdvanced = cursorAfter > cursorBefore;
  const hasFullBacklog = queriedCount === batchQuery && hasUnprocessedInBatch && cursorAdvanced;
  // A tail is only worth the idle timer if the round moved the cursor too. A round
  // that left rows unprocessed and did not move the cursor would re-read the same
  // rows on every idle tick, so it reports no more work and lets the next message
  // wake the loop instead.
  const hasMore = hasUnprocessedInBatch && cursorAdvanced && !hasFullBacklog;
  return { hasFullBacklog, hasMore };
}
