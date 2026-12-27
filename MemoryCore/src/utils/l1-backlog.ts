import { sliceBatchByBudget } from "./batch-slice.js";

/**
 * L1 batch slicing and backlog detection helpers.
 *
 * - `sliceL1Batch` shares `sliceBatchByBudget` with `sliceL2Batch`: takes the
 *   leading slice of sorted L0 rows bounded by both record count and total
 *   character budget, always taking at least one row and never splitting rows
 *   that share the boundary `recordedAtMs` (the L1 cursor filter is strict `>`).
 * - `computeL1BacklogFlags` gates `hasFullBacklog` / `hasMore` on actual L1
 *   cursor advancement returned by `CheckpointManager.markL1ExtractionComplete`.
 */

export interface L1BacklogFlags {
  hasMore: boolean;
  hasFullBacklog: boolean;
}

/**
 * Take the leading slice of `sorted` (ascending `recordedAtMs`) within both
 * the record-count and total-character budgets. Always takes at least one row
 * when `sorted` is non-empty, and extends past trailing siblings that share
 * the boundary `recordedAtMs` so the next round's strict `>` cursor never
 * skips same-millisecond rows.
 *
 * Note: `maxChars` is a soft cap — extending across same-millisecond boundary
 * siblings (or taking a single oversized row) can exceed `maxChars` under the
 * current single-field `recorded_at > cursor` query until a composite
 * `(recorded_at, record_id)` cursor allows splitting same-ms groups.
 */
export function sliceL1Batch<T extends { recordedAtMs: number; content: string }>(
  sorted: T[],
  maxRecords: number,
  maxChars: number,
): T[] {
  return sliceBatchByBudget(sorted, maxRecords, maxChars, (item) => item.recordedAtMs);
}

export function computeL1BacklogFlags(params: {
  queriedCount: number;
  sliceEnd: number;
  batchQueryLimit: number;
  cursorAdvanced: boolean;
  /**
   * True when the char budget truncated the slice below `L1_BATCH_PROCESS`.
   * Continues immediately via `hasFullBacklog` instead of deferring remaining
   * rows to the 600s `l1Idle` timer.
   */
  charCapped?: boolean;
}): L1BacklogFlags {
  const hasUnprocessedInBatch = params.queriedCount > params.sliceEnd;
  if (!hasUnprocessedInBatch || !params.cursorAdvanced) {
    return { hasMore: false, hasFullBacklog: false };
  }
  const hasFullBacklog =
    params.queriedCount === params.batchQueryLimit || Boolean(params.charCapped);
  return {
    hasMore: !hasFullBacklog,
    hasFullBacklog,
  };
}
