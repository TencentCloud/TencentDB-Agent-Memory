/**
 * Shared L1 candidate recall: text → top-K L1 hits.
 *
 * Used by memory_search (cross-session filter) and l1_dedup (session-scoped
 * filter). Callers own isolation / topK / query; this module only decides
 * native-hybrid vs FTS ∥ client-vector, then RRF-merges dual-path results.
 *
 * Native hybrid (TCVDB dense+sparse) is attempted before any client-embed
 * gate so NoopEmbeddingService does not block server-side search.
 */

import type { IMemoryStore, IsolationFilter, L1FtsResult, L1SearchResult } from "../store/types.js";
import { buildFtsQuery } from "../store/tokenize.js";
import { hasClientEmbedding, type EmbeddingService } from "../store/embedding.js";
import type { Logger } from "../types.js";

const DEFAULT_TAG = "[memory-tdai][l1-candidate-recall]";

/** Standard RRF constant from the original RRF paper. */
const RRF_K = 60;

export type L1RecallStrategy = "hybrid" | "embedding" | "fts" | "none";

export type L1RecallSource = "vector" | "fts" | "native-bm25" | "native-hybrid";

/**
 * Status as observed by the recall helper. An empty result can also mean a
 * backend handled its own error. Only exceptions caught on the client FTS/vector
 * legs are reported as failed; native BM25/hybrid exceptions propagate and
 * produce no recall result (regardless of includeEvidence).
 */
export type L1RecallPathStatus =
  | "not-attempted"
  | "unavailable"
  | "skipped"
  | "empty"
  | "failed"
  | "returned";

export interface L1RecallSourceEvidence {
  source: L1RecallSource;
  /** 1-based position in the source's returned list, prior to client RRF. */
  rank: number;
  /** Store-returned pre-fusion score; null means non-finite or unavailable. */
  score: number | null;
  /**
   * Scores are not interchangeable across sources or backends. In particular,
   * "bm25-derived" describes both client FTS (which may use a normalized
   * bm25RankToScore value) and native BM25 (the score returned by the store).
   * Use source to distinguish them; they need not be on the same scale.
   * Server-side hybrid scores are opaque (the backend may have internally
   * fallen back to dense search).
   */
  scoreKind: "vector-store-score" | "bm25-derived" | "native-hybrid-opaque";
}

export interface L1RecallCandidateEvidence {
  recordId: string;
  /** 1-based position in the final returned hits, before caller filtering. */
  rank: number;
  /** A missing leg is absent, never represented by an invented zero score. */
  sources: L1RecallSourceEvidence[];
  /** Present only for the client-side RRF merge performed by this helper. */
  rrfScore?: number;
}

export interface L1RecallEvidence {
  paths: Record<L1RecallSource, L1RecallPathStatus>;
  /** One evidence entry per returned hit, in exactly the same order. */
  candidates: L1RecallCandidateEvidence[];
}

export interface RecallL1CandidatesParams {
  query: string;
  topK: number;
  vectorStore: IMemoryStore;
  embeddingService?: EmbeddingService;
  logger?: Logger;
  filter?: IsolationFilter;
  /** Precomputed query vector; skips embed() on the client-vector path. */
  queryEmbedding?: Float32Array;
  embeddingTimeoutMs?: number;
  /** Log prefix so search/dedup keep their existing tag in logs. */
  logTag?: string;
  /** Opt in to pre-fusion score/rank provenance; does not change recall. */
  includeEvidence?: boolean;
}

export interface RecallL1CandidatesResult {
  hits: L1SearchResult[];
  strategy: L1RecallStrategy;
  /** Omitted unless includeEvidence is true. Never changes hits or their scores. */
  evidence?: L1RecallEvidence;
}

export async function recallL1Candidates(
  params: RecallL1CandidatesParams,
): Promise<RecallL1CandidatesResult> {
  const {
    query,
    topK,
    vectorStore,
    embeddingService,
    logger,
    filter,
    queryEmbedding,
    embeddingTimeoutMs,
  } = params;
  const tag = params.logTag ?? DEFAULT_TAG;
  const paths: L1RecallEvidence["paths"] | undefined = params.includeEvidence
    ? {
        vector: "not-attempted",
        fts: "not-attempted",
        "native-bm25": "not-attempted",
        "native-hybrid": "not-attempted",
      }
    : undefined;

  if (!query || query.trim().length === 0 || topK <= 0) {
    return recallResult([], "none", paths);
  }

  if (vectorStore.getCapabilities?.().nativeBm25Search) {
    const results = filter
      ? await vectorStore.searchL1Fts(query, topK, filter)
      : await vectorStore.searchL1Fts(query, topK);
    const hits = results.map(toL1Hit);
    if (paths) paths["native-bm25"] = hits.length > 0 ? "returned" : "empty";
    return recallResult(hits, "fts", paths, { kind: "single", source: "native-bm25" });
  }

  if (hasNativeL1Hybrid(vectorStore)) {
    logger?.debug?.(`${tag} [native-hybrid] Single-call hybrid search...`);
    const results = await vectorStore.searchL1Hybrid!(
      filter ? { query, topK, filter } : { query, topK },
    );
    if (paths) paths["native-hybrid"] = results.length > 0 ? "returned" : "empty";
    return recallResult(results, "hybrid", paths, { kind: "single", source: "native-hybrid" });
  }

  const hasEmbedding = hasClientEmbedding(embeddingService);
  const hasFts = vectorStore.isFtsAvailable();

  if (!hasEmbedding && !hasFts) {
    if (paths) {
      paths.fts = "unavailable";
      // Preserve the historical early return even when a precomputed vector
      // was supplied without an enabled retrieval leg.
      paths.vector = queryEmbedding?.length ? "skipped" : "unavailable";
    }
    return recallResult([], "none", paths);
  }

  const [ftsHits, vecHits] = await Promise.all([
    recallFts(query, topK, vectorStore, hasFts, filter, logger, tag, paths),
    recallVector(
      query,
      topK,
      vectorStore,
      hasEmbedding ? embeddingService : undefined,
      filter,
      queryEmbedding,
      embeddingTimeoutMs,
      logger,
      tag,
      paths,
    ),
  ]);

  const ftsOk = ftsHits.length > 0;
  const vecOk = vecHits.length > 0;
  let strategy: L1RecallStrategy;
  if (ftsOk && vecOk) {
    strategy = "hybrid";
  } else if (vecOk) {
    strategy = "embedding";
  } else if (ftsOk) {
    strategy = "fts";
  } else {
    logger?.debug?.(`${tag} Both search paths returned 0 results`);
    return recallResult([], hasEmbedding ? "embedding" : "fts", paths);
  }

  if (strategy === "hybrid") {
    const merged = rrfMergeL1Hits(ftsHits, vecHits);
    logger?.debug?.(
      `${tag} [hybrid] RRF merged: fts=${ftsHits.length}, vec=${vecHits.length} → ${merged.length} unique`,
    );
    return recallResult(merged, strategy, paths, {
      kind: "rrf", sourceLists: [["fts", ftsHits], ["vector", vecHits]],
    });
  }

  const hits = ftsOk ? ftsHits : vecHits;
  return recallResult(hits, strategy, paths, { kind: "single", source: ftsOk ? "fts" : "vector" });
}

function recallResult(
  hits: L1SearchResult[],
  strategy: L1RecallStrategy,
  paths: L1RecallEvidence["paths"] | undefined,
  input?:
    | { kind: "single"; source: L1RecallSource }
    | { kind: "rrf"; sourceLists: Array<[L1RecallSource, L1SearchResult[]]> },
): RecallL1CandidatesResult {
  if (!paths) return { hits, strategy };

  const sourceEvidence = (
    source: L1RecallSource,
    hit: L1SearchResult,
    rank: number,
  ): L1RecallSourceEvidence => ({
    source,
    rank,
    score: Number.isFinite(hit.score) ? hit.score : null,
    scoreKind: source === "native-hybrid"
      ? "native-hybrid-opaque"
      : source === "vector" ? "vector-store-score" : "bm25-derived",
  });

  // Sources stay separate even when RRF merges duplicate record IDs.
  // For a single leg, use the exact hit position (no joining or dedup needed).
  const byRecord = new Map<string, L1RecallSourceEvidence[]>();
  if (input?.kind === "rrf") {
    for (const [source, list] of input.sourceLists) {
      list.forEach((hit, index) => {
        const entries = byRecord.get(hit.record_id) ?? [];
        entries.push(sourceEvidence(source, hit, index + 1));
        byRecord.set(hit.record_id, entries);
      });
    }
  }

  const candidates = hits.map((hit, index): L1RecallCandidateEvidence => ({
    recordId: hit.record_id,
    rank: index + 1,
    sources: input?.kind === "rrf"
      ? byRecord.get(hit.record_id) ?? []
      : input?.kind === "single" ? [sourceEvidence(input.source, hit, index + 1)] : [],
    ...(input?.kind === "rrf" ? { rrfScore: hit.score } : {}),
  }));
  return { hits, strategy, evidence: { paths, candidates } };
}

function hasNativeL1Hybrid(store: IMemoryStore): boolean {
  return (
    typeof store.getCapabilities === "function" &&
    !!store.getCapabilities().nativeHybridSearch &&
    typeof store.searchL1Hybrid === "function"
  );
}

function toL1Hit(r: L1SearchResult | L1FtsResult): L1SearchResult {
  return {
    record_id: r.record_id,
    content: r.content,
    type: r.type,
    priority: r.priority,
    scene_name: r.scene_name,
    score: r.score,
    timestamp_str: r.timestamp_str,
    timestamp_start: r.timestamp_start,
    timestamp_end: r.timestamp_end,
    version: r.version ?? 0,
    session_key: r.session_key,
    session_id: r.session_id,
    team_id: r.team_id,
    task_id: r.task_id,
    user_id: r.user_id,
    agent_id: r.agent_id,
    metadata_json: r.metadata_json,
  };
}

function rrfMergeL1Hits(...lists: L1SearchResult[][]): L1SearchResult[] {
  const map = new Map<string, { item: L1SearchResult; rrfScore: number }>();

  for (const list of lists) {
    for (let rank = 0; rank < list.length; rank++) {
      const item = list[rank];
      const score = 1 / (RRF_K + rank + 1);
      const existing = map.get(item.record_id);
      if (existing) {
        existing.rrfScore += score;
      } else {
        map.set(item.record_id, { item, rrfScore: score });
      }
    }
  }

  return [...map.values()]
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .map(({ item, rrfScore }) => ({ ...item, score: rrfScore }));
}

async function recallFts(
  query: string,
  topK: number,
  vectorStore: IMemoryStore,
  hasFts: boolean,
  filter: IsolationFilter | undefined,
  logger: Logger | undefined,
  tag: string,
  paths?: L1RecallEvidence["paths"],
): Promise<L1SearchResult[]> {
  if (!hasFts) {
    if (paths) paths.fts = "unavailable";
    return [];
  }
  try {
    const ftsQuery = buildFtsQuery(query);
    if (!ftsQuery) {
      if (paths) paths.fts = "skipped";
      logger?.debug?.(`${tag} [hybrid-fts] No usable FTS tokens from query`);
      return [];
    }
    logger?.debug?.(`${tag} [hybrid-fts] FTS5 query: "${ftsQuery}"`);
    const ftsResults = filter
      ? await vectorStore.searchL1Fts(ftsQuery, topK, filter)
      : await vectorStore.searchL1Fts(ftsQuery, topK);
    logger?.debug?.(`${tag} [hybrid-fts] FTS5 returned ${ftsResults.length} candidates`);
    if (paths) paths.fts = ftsResults.length > 0 ? "returned" : "empty";
    return ftsResults.map(toL1Hit);
  } catch (err) {
    if (paths) paths.fts = "failed";
    logger?.warn?.(
      `${tag} [hybrid-fts] FTS5 search failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

async function recallVector(
  query: string,
  topK: number,
  vectorStore: IMemoryStore,
  embeddingService: EmbeddingService | undefined,
  filter: IsolationFilter | undefined,
  queryEmbedding: Float32Array | undefined,
  embeddingTimeoutMs: number | undefined,
  logger: Logger | undefined,
  tag: string,
  paths?: L1RecallEvidence["paths"],
): Promise<L1SearchResult[]> {
  if (!hasClientEmbedding(embeddingService) && !(queryEmbedding && queryEmbedding.length > 0)) {
    if (paths) paths.vector = "unavailable";
    return [];
  }
  try {
    let vec = queryEmbedding && queryEmbedding.length > 0 ? queryEmbedding : undefined;
    if (!vec) {
      logger?.debug?.(`${tag} [hybrid-vec] Generating query embedding...`);
      vec = embeddingTimeoutMs != null
        ? await embeddingService!.embed(query, { timeoutMs: embeddingTimeoutMs })
        : await embeddingService!.embed(query);
    }
    if (!vec || vec.length === 0) {
      if (paths) paths.vector = "skipped";
      logger?.debug?.(`${tag} [hybrid-vec] Empty query embedding, skipping vector path`);
      return [];
    }
    logger?.debug?.(
      `${tag} [hybrid-vec] Embedding OK, dims=${vec.length}, searching top-${topK}...`,
    );
    const vecResults = filter
      ? await vectorStore.searchL1Vector(vec, topK, query, filter)
      : await vectorStore.searchL1Vector(vec, topK, query);
    logger?.debug?.(`${tag} [hybrid-vec] Vector search returned ${vecResults.length} candidates`);
    if (paths) paths.vector = vecResults.length > 0 ? "returned" : "empty";
    return vecResults.map(toL1Hit);
  } catch (err) {
    if (paths) paths.vector = "failed";
    logger?.warn?.(
      `${tag} [hybrid-vec] Embedding search failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}
