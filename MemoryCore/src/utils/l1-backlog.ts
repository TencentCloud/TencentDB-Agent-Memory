/**
 * L1 batch slicing and backlog detection helpers.
 *
 * - `sliceL1Batch` mirrors `sliceL2Batch`: takes the leading slice of sorted
 *   L0 rows bounded by both record count and total character budget, always
 *   taking at least one row and never splitting rows that share the boundary
 *   `recordedAtMs` (the L1 cursor filter is a strict `>`).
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
  let end = 0;
  let chars = 0;
  while (end < sorted.length) {
    const next = sorted[end]!;
    if (end > 0 && (end >= maxRecords || chars + next.content.length > maxChars)) {
      break;
    }
    chars += next.content.length;
    end++;
  }
  while (end < sorted.length && end > 0 && sorted[end]!.recordedAtMs === sorted[end - 1]!.recordedAtMs) {
    end++;
  }
  return sorted.slice(0, end);
}

export function computeL1BacklogFlags(params: {
  queriedCount: number;
  sliceEnd: number;
  batchQueryLimit: number;
  cursorAdvanced: boolean;
}): L1BacklogFlags {
  const hasUnprocessedInBatch = params.queriedCount > params.sliceEnd;
  if (!hasUnprocessedInBatch || !params.cursorAdvanced) {
    return { hasMore: false, hasFullBacklog: false };
  }
  const hasFullBacklog = params.queriedCount === params.batchQueryLimit;
  return {
    hasMore: !hasFullBacklog,
    hasFullBacklog,
  };
}
