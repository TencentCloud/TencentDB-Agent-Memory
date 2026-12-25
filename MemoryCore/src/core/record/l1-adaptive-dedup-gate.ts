/** Experimental L1 relevance scorer. No training or model downloads at runtime. */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { EmbeddingService } from "../store/embedding.js";
import { rowMatchesIsolation } from "../store/isolation.js";
import { extractQueryTokens } from "../store/tokenize.js";
import type { IMemoryStore, IsolationFilter, L1SearchResult } from "../store/types.js";
import type { RecallL1CandidatesResult } from "../tools/l1-candidate-recall.js";

// A numeric sklearn histogram-gradient-boosting tree (no arbitrary code or pickle).
export type GateNode = [feature: number, threshold: number, left: number, right: number, value: number, leaf: boolean];
export interface GateModel { intercept: number; trees: GateNode[][] }
export interface GateProfile {
  version: "l1-hgb-20-v1";
  backend: "sqlite";
  provider: string;
  model: string;
  dimensions: number;
  scopeFingerprint: string;
  scopeSize: number;
  topK: number;
  batchSize: number;
  threshold: number;
  riskBudget: number;
  calibration: { positiveGroups: number; missedGroups: number; upper95: number };
  estimator: GateModel;
}
const MAX_SCOPE = 2048;
const MAX_PROFILE_BYTES = 2 * 1024 * 1024;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const positiveInt = (v: unknown): v is number => finite(v) && Number.isSafeInteger(v) && v > 0;

/** Bind the profile to the exact isolation predicates, not just the model name. */
export function gateScopeFingerprint(filter: IsolationFilter): string {
  return createHash("sha256").update(JSON.stringify([
    filter.teamId ?? null, filter.userId ?? null, filter.agentId ?? null,
    filter.sessionId ?? null, filter.taskId ?? null, filter.sessionKey ?? null,
  ])).digest("hex");
}

export function validateGateProfile(input: unknown): GateProfile | undefined {
  if (!input || typeof input !== "object") return;
  const p = input as GateProfile;
  if (p.version !== "l1-hgb-20-v1" || p.backend !== "sqlite" ||
      typeof p.provider !== "string" || !p.provider || typeof p.model !== "string" || !p.model ||
      !positiveInt(p.dimensions) || typeof p.scopeFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(p.scopeFingerprint) ||
      !positiveInt(p.scopeSize) || p.scopeSize > MAX_SCOPE || !positiveInt(p.topK) || p.topK > 20 ||
      !positiveInt(p.batchSize) || p.batchSize > 20 || !finite(p.threshold) || p.threshold < 0 || p.threshold > 1 ||
      !finite(p.riskBudget) || p.riskBudget <= 0 || p.riskBudget > 0.025 ||
      !p.calibration || !positiveInt(p.calibration.positiveGroups) || !finite(p.calibration.missedGroups) ||
      !Number.isSafeInteger(p.calibration.missedGroups) || p.calibration.missedGroups < 0 ||
      p.calibration.missedGroups > p.calibration.positiveGroups || !finite(p.calibration.upper95) ||
      p.calibration.upper95 < p.calibration.missedGroups / p.calibration.positiveGroups || p.calibration.upper95 > p.riskBudget ||
      !p.estimator || !finite(p.estimator.intercept) || !Array.isArray(p.estimator.trees) ||
      p.estimator.trees.length < 1 || p.estimator.trees.length > 256) return;
  for (const tree of p.estimator.trees) {
    if (!Array.isArray(tree) || !tree.length || tree.length > 63) return;
    for (let i = 0; i < tree.length; i++) {
      const n = tree[i];
      if (!Array.isArray(n) || n.length !== 6 || !finite(n[4]) || typeof n[5] !== "boolean") return;
      if (!n[5] && (!Number.isSafeInteger(n[0]) || n[0] < 0 || n[0] >= 20 || !finite(n[1]) ||
          !Number.isSafeInteger(n[2]) || !Number.isSafeInteger(n[3]) || n[2] <= i || n[3] <= i ||
          n[2] >= tree.length || n[3] >= tree.length)) return;
    }
  }
  return p;
}

export function readGateProfile(file: string): GateProfile | undefined {
  try {
    if (!isAbsolute(file)) return;
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_PROFILE_BYTES) return;
    const data = readFileSync(file, "utf8");
    if (Buffer.byteLength(data) > MAX_PROFILE_BYTES) return;
    return validateGateProfile(JSON.parse(data));
  } catch { return; }
}

export function predictGate(model: GateModel, features: number[]): number | undefined {
  if (features.length !== 20 || !features.every(finite)) return;
  let raw = model.intercept;
  for (const tree of model.trees) {
    let i = 0;
    while (!tree[i][5]) {
      const [feature, threshold, left, right] = tree[i];
      i = features[feature] <= threshold ? left : right;
    }
    raw += tree[i][4];
  }
  return finite(raw) ? 1 / (1 + Math.exp(-raw)) : undefined;
}

const tokens = (content: string) => new Set(extractQueryTokens(content).map(x => x.toLowerCase()));
export interface GateCorpus {
  tokensById: Map<string, Set<string>>;
  contentById: Map<string, string>;
  df: Map<string, number>;
  size: number;
}
export function buildGateCorpus(rows: Array<{ record_id: string; content: string }>): GateCorpus | undefined {
  const tokensById = new Map<string, Set<string>>(), contentById = new Map<string, string>(), df = new Map<string, number>();
  let totalChars = 0;
  if (!rows.length || rows.length > MAX_SCOPE) return;
  for (const row of rows) {
    if (typeof row.content !== "string" || !row.record_id || tokensById.has(row.record_id)) return;
    totalChars += row.content.length;
    if (totalChars > 2_000_000) return;
    const ts = tokens(row.content); tokensById.set(row.record_id, ts); contentById.set(row.record_id, row.content);
    for (const t of ts) df.set(t, (df.get(t) ?? 0) + 1);
  }
  return { tokensById, contentById, df, size: rows.length };
}

/** Never scan the entire database. A bounded scoped snapshot supplies the IDF terms. */
export async function loadGateCorpus(p: GateProfile, store: IMemoryStore, embedding: EmbeddingService | undefined,
  filter: IsolationFilter | undefined, topK: number, batchSize: number): Promise<GateCorpus | undefined> {
  try {
    if (!filter?.userId || !filter.agentId || !filter.sessionId || filter.sessionKey !== undefined ||
        p.scopeFingerprint !== gateScopeFingerprint(filter) || topK !== p.topK || batchSize !== p.batchSize ||
        !store.queryL1Paginated || store.isDegraded() || !embedding || embedding.getDimensions() !== p.dimensions) return;
    const info = embedding.getProviderInfo(), caps = store.getCapabilities();
    if (info?.provider !== p.provider || info?.model !== p.model || !caps.vectorSearch || !caps.ftsSearch ||
        caps.nativeHybridSearch || caps.nativeBm25Search) return;
    const { rows, total } = await store.queryL1Paginated({ ...filter, limit: p.scopeSize + 1, offset: 0 });
    if (total !== p.scopeSize || rows.length !== p.scopeSize || !rows.every(r => rowMatchesIsolation(r, filter))) return;
    return buildGateCorpus(rows);
  } catch { return; }
}

/** Feature order matches the offline 20-feature training and calibration pipeline. */
export function gateFeatures(query: string, recalled: RecallL1CandidatesResult, corpus: GateCorpus): Array<{ hit: L1SearchResult; features: number[] }> | undefined {
  const evidence = recalled.evidence;
  if (!evidence || evidence.paths.vector !== "returned" || !["returned", "empty"].includes(evidence.paths.fts) ||
      evidence.paths["native-bm25"] !== "not-attempted" || evidence.paths["native-hybrid"] !== "not-attempted" ||
      evidence.candidates.length !== recalled.hits.length || !recalled.hits.length) return;
  const vec = new Map<number, number>(), fts = new Map<number, number>(), ids = new Set<string>();
  for (let i = 0; i < evidence.candidates.length; i++) {
    const e = evidence.candidates[i], hit = recalled.hits[i];
    if (e.recordId !== hit.record_id || e.rank !== i + 1 || ids.has(e.recordId) || !e.sources.length ||
        corpus.contentById.get(e.recordId) !== hit.content) return;
    ids.add(e.recordId);
    const seen = new Set<string>();
    for (const s of e.sources) {
      if (seen.has(s.source) || !positiveInt(s.rank) || !finite(s.score)) return;
      seen.add(s.source);
      const leg = s.source === "vector" && s.scoreKind === "vector-store-score" ? vec
        : s.source === "fts" && s.scoreKind === "bm25-derived" ? fts : undefined;
      if (!leg || leg.has(s.rank)) return;
      leg.set(s.rank, s.score);
    }
  }
  const complete = (leg: Map<number, number>) => Array.from({length: leg.size}, (_, i) => leg.has(i+1)).every(Boolean);
  if (!vec.size || !complete(vec) || !complete(fts) || (evidence.paths.fts === "returned") !== (fts.size > 0)) return;
  const vm = vec.get(1) ?? 0, fm = fts.get(1) ?? 0;
  const q = tokens(query), idf = (t: string) => Math.log((1 + corpus.size) / (1 + (corpus.df.get(t) ?? 0))) + 1;
  const sum = (ts: Iterable<string>) => [...ts].reduce((a,t) => a + idf(t), 0), qw = sum(q);
  if (!q.size) return;
  return evidence.candidates.map((e,i) => {
    const t = corpus.tokensById.get(e.recordId)!, common = [...q].filter(x=>t.has(x)), w = sum(common), cw = sum(t);
    const d = e.sources.find(x=>x.source === "vector"), b = e.sources.find(x=>x.source === "fts");
    return { hit: recalled.hits[i], features: [d?.score ?? -1, b?.score ?? -1, d ? 1/d.rank : 0, b ? 1/b.rank : 0,
      e.rrfScore ?? 0, vm, fm, d ? vm-d.score! : 1, b ? fm-b.score! : 1,
      vm-(vec.get(2) ?? vm), fm-(fts.get(2) ?? fm), common.length/(q.size+t.size-common.length),
      w/Math.max(qw,1e-6), w/Math.max(cw,1e-6), w/Math.max(qw+cw-w,1e-6), common.length, q.size,t.size,
      d&&b ? 1 : 0, Math.abs(q.size-t.size)] };
  });
}

export function selectGateCandidates(profile: GateProfile, query: string, recalled: RecallL1CandidatesResult,
  corpus: GateCorpus, newIds: Set<string>): L1SearchResult[] | undefined {
  const rows = gateFeatures(query,recalled,corpus);
  if (!rows || rows.some(r=>newIds.has(r.hit.record_id))) return;
  const scored = rows.map(r=>({...r, score: predictGate(profile.estimator,r.features)}));
  if (scored.some(r=>r.score === undefined)) return;
  return scored.filter(r=>r.score! >= profile.threshold).sort((a,b)=>b.score!-a.score!).slice(0,profile.topK).map(r=>r.hit);
}
