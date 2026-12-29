/**
 * Take the leading slice of `sorted` (ascending updatedAt, then id) within the
 * record and character budgets. Always takes at least one record (a single
 * record larger than maxChars is still processed alone). Same-timestamp
 * records may be split across batches; the composite cursor
 * `(updated_time, record_id)` guarantees the remainder is not skipped.
 */
export function sliceL2Batch<T extends { updatedAt: string; content: string }>(
  sorted: T[],
  maxRecords: number,
  maxChars: number,
): T[] {
  let end = 0;
  let chars = 0;
  while (end < sorted.length) {
    const next = sorted[end]!;
    if (end > 0 && (end >= maxRecords || chars + next.content.length > maxChars)) break;
    chars += next.content.length;
    end++;
  }
  return sorted.slice(0, end);
}

/**
 * Order two L2 cursor positions as (updated_time ASC, record_id ASC).
 * Returns -1/0/1. Empty timestamps sort before any real timestamp. When the
 * timestamp ties, an empty recordId sorts before a real id (an old timestamp-
 * only cursor can still advance to a composite cursor on the same timestamp).
 */
export function compareL2Cursors(
  aUpdatedAt: string | undefined,
  aRecordId: string | undefined,
  bUpdatedAt: string | undefined,
  bRecordId: string | undefined,
): number {
  const aTs = aUpdatedAt || "";
  const bTs = bUpdatedAt || "";
  if (aTs !== bTs) return aTs < bTs ? -1 : 1;
  const aId = aRecordId || "";
  const bId = bRecordId || "";
  if (aId === bId) return 0;
  return aId < bId ? -1 : 1;
}
