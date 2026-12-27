/**
 * Take the leading slice of `sorted` (ascending by `getBoundaryKey`) within
 * both the record-count and total-character budgets. Always takes at least
 * one record when `sorted` is non-empty, and never cuts between records that
 * share the boundary key (both L1 and L2 cursors use strict `>` filters).
 *
 * Note: `maxChars` is a soft cap — extending across same-key boundary siblings
 * (or taking a single oversized record) can exceed `maxChars` under a
 * single-field strict `>` cursor until a composite cursor allows splitting
 * same-key groups.
 */
export function sliceBatchByBudget<T extends { content: string }>(
  sorted: T[],
  maxRecords: number,
  maxChars: number,
  getBoundaryKey: (item: T) => string | number,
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
  while (
    end < sorted.length &&
    end > 0 &&
    getBoundaryKey(sorted[end]!) === getBoundaryKey(sorted[end - 1]!)
  ) {
    end++;
  }
  return sorted.slice(0, end);
}
