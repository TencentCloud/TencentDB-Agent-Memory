import { sliceBatchByBudget } from "./batch-slice.js";

/**
 * Take the leading slice of `sorted` (ascending updatedAt) within the record
 * and character budgets. Always takes at least one record, and never cuts
 * between records that share an updatedAt (the L2 cursor is a strict `>`).
 */
export function sliceL2Batch<T extends { updatedAt: string; content: string }>(
  sorted: T[],
  maxRecords: number,
  maxChars: number,
): T[] {
  return sliceBatchByBudget(sorted, maxRecords, maxChars, (item) => item.updatedAt);
}
