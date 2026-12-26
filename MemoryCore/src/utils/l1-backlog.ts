/**
 * Compute L1 backlog flags (`hasMore`, `hasFullBacklog`) with cursor-progress
 * guarding.
 *
 * Historically `hasFullBacklog` only checked whether the over-fetch query
 * returned a full page (`queriedCount === batchQueryLimit`) with unprocessed
 * rows remaining (`queriedCount > sliceEnd`). When a round fails to advance
 * the L1 cursor (for example due to non-advancing / zero `recordedAtMs` rows
 * or another worker concurrently advancing the persisted cursor past this
 * batch), returning `hasFullBacklog=true` or `hasMore=true` causes the
 * pipeline to re-enqueue the same stuck/stale batch repeatedly.
 */

export interface L1BacklogFlags {
  hasMore: boolean;
  hasFullBacklog: boolean;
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
