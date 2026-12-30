/**
 * LanceDB memory store — embedded, file-backed vector + full-text store.
 *
 * Design notes:
 * - LanceDB tables are opened lazily and created on first init with a seed row
 *   (so the fixed-size vector column schema is inferred even before any data
 *   is written); the seed row is deleted immediately afterwards.
 * - Isolation is enforced twice: a SQL `where` predicate is pushed down to
 *   LanceDB, and results are re-checked with `rowMatchesIsolation()` after
 *   retrieval (over-fetch compensates for post-filtering).
 * - Embeddings are computed client-side (like SQLite); when the embedding
 *   provider is "none" (`dimensions === 0`) the store runs in keyword-only
 *   mode and no vector column is created.
 * - FTS uses an inverted (fts) index on a jieba-tokenized text column.
 */
import fs from "node:fs";
import path from "node:path";
import type { Connection, Table } from "@lancedb/lancedb";

type LanceModule = typeof import("@lancedb/lancedb");
type ArrowModule = typeof import("apache-arrow");
import type {
  IMemoryStore,
  MaybePromise,
  StoreInitResult,
  StoreCapabilities,
  StoreLogger,
  EmbeddingProviderInfo,
  IsolationFilter,
  L1QueryFilter,
  L1CountFilter,
  L1RecordRow,
  L1SearchResult,
  L1FtsResult,
  L0Record,
  L0CountFilter,
  L0QueryRow,
  L0SessionGroup,
  L0SearchResult,
  L0FtsResult,
  L0PaginatedFilter,
  L0PaginatedResult,
  L1PaginatedFilter,
  L1PaginatedResult,
  ProfileRecord,
  ProfileSyncRecord,
  ProfileFilter,
  MemoryContentClearFilter,
  MemoryContentClearResult,
} from "../types.js";
import {
  DEFAULT_ISOLATION_ID,
  rowMatchesIsolation,
} from "../types.js";
import type { MemoryRecord } from "../../record/l1-writer.js";
import { extractQueryTokens, tokenizeForFts } from "../tokenize.js";

const TAG = "[lancedb-store]";
const L1_TABLE = "l1_records";
const L0_TABLE = "l0_conversations";
const PROFILE_TABLE = "profiles";
const FTS_COLUMN = "fts_text";
const ZERO_VEC_BUFFER = 8;
const META_FILE = "embedding_meta.json";

/** Persisted description of the embedding space used for this dataset. */
interface LanceEmbeddingMeta {
  provider?: string;
  model?: string;
  dimensions: number;
  pendingReindex?: boolean;
  pendingReason?: string;
}

export interface LanceMemoryStoreOptions {
  /** Directory for the LanceDB dataset (one dataset per instance/tenant). */
  uri: string;
  /** Embedding dimensions; 0 → keyword-only mode (no vector column). */
  dimensions: number;
  logger?: StoreLogger;
}

type Row = Record<string, unknown>;

/** Escape a literal for a LanceDB SQL `where` string predicate. */
function lit(value: string): string {
  return `'${String(value).replaceAll("'", "''")}'`;
}

/** Build a LanceDB SQL `where` predicate from an IsolationFilter. */
function isolationWhere(filter?: IsolationFilter): string {
  if (!filter) return "";
  const parts: string[] = [];
  if (filter.teamId !== undefined) parts.push(`team_id = ${lit(filter.teamId)}`);
  if (filter.userId !== undefined) parts.push(`user_id = ${lit(filter.userId)}`);
  if (filter.agentId !== undefined) parts.push(`agent_id = ${lit(filter.agentId)}`);
  if (filter.sessionId !== undefined) parts.push(`session_id = ${lit(filter.sessionId)}`);
  if (filter.taskId !== undefined) parts.push(`task_id = ${lit(filter.taskId)}`);
  if (filter.sessionKey !== undefined) parts.push(`session_key = ${lit(filter.sessionKey)}`);
  return parts.join(" AND ");
}

/** Build a generic equality predicate from a snake_case filter object. */
function whereFrom(fields: Record<string, string | number | undefined>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    parts.push(typeof v === "number" ? `${k} = ${v}` : `${k} = ${lit(v)}`);
  }
  return parts.join(" AND ");
}

/** L0 filter predicates shared by countL0 and queryL0Paginated (SQLite parity). */
function l0WhereParts(filter?: L0CountFilter): string[] {
  const parts: string[] = [];
  if (filter?.sessionId) {
    const s = lit(filter.sessionId);
    parts.push(`(session_key = ${s} OR session_id = ${s})`);
  }
  if (filter?.teamId !== undefined) parts.push(`team_id = ${lit(filter.teamId)}`);
  if (filter?.userId !== undefined) parts.push(`user_id = ${lit(filter.userId)}`);
  if (filter?.agentId !== undefined) parts.push(`agent_id = ${lit(filter.agentId)}`);
  if (filter?.taskId !== undefined) parts.push(`task_id = ${lit(filter.taskId)}`);
  if (filter?.timeStartMs !== undefined) parts.push(`timestamp >= ${filter.timeStartMs}`);
  if (filter?.timeEndMs !== undefined) parts.push(`timestamp <= ${filter.timeEndMs}`);
  return parts;
}

/** L1 filter predicates shared by countL1 and queryL1Paginated (SQLite parity). */
function l1WhereParts(filter?: L1CountFilter): string[] {
  const parts: string[] = [];
  if (filter?.type) parts.push(`type = ${lit(filter.type)}`);
  if (filter?.sessionId) parts.push(`session_id = ${lit(filter.sessionId)}`);
  if (filter?.teamId !== undefined) parts.push(`team_id = ${lit(filter.teamId)}`);
  if (filter?.userId !== undefined) parts.push(`user_id = ${lit(filter.userId)}`);
  if (filter?.agentId !== undefined) parts.push(`agent_id = ${lit(filter.agentId)}`);
  if (filter?.taskId !== undefined) parts.push(`task_id = ${lit(filter.taskId)}`);
  if (filter?.timeStart) parts.push(`updated_time >= ${lit(filter.timeStart)}`);
  if (filter?.timeEnd) parts.push(`updated_time <= ${lit(filter.timeEnd)}`);
  return parts;
}

/** Turn an FTS5 MATCH expression (or raw query text) into a plain token string for LanceDB FTS. */
function ftsText(ftsQuery: string): string {
  const stripped = ftsQuery
    .replaceAll('"', " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t && !/^(OR|AND|NOT)$/i.test(t))
    .join(" ");
  if (!stripped) return "";
  const tokens = extractQueryTokens(stripped);
  if (tokens.length > 0) return tokens.join(" ");
  return (stripped.match(/[\p{L}\p{N}_]+/gu) ?? []).join(" ");
}

function num(v: unknown, fallback = 0): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}
function json(v: unknown): string {
  return typeof v === "string" ? v : JSON.stringify(v ?? {});
}

export class LanceMemoryStore implements IMemoryStore {
  readonly supportsDeferredEmbedding = true;

  private readonly uri: string;
  private readonly dimensions: number;
  private readonly logger?: StoreLogger;
  private conn?: Connection;
  private l1?: Table;
  private l0?: Table;
  private profiles?: Table;
  private initPromise?: Promise<StoreInitResult>;
  private degraded = false;
  private ftsAvailable = false;
  private vecReady = false;
  private embeddingInfo?: EmbeddingProviderInfo;
  private lanceMod?: LanceModule;
  private arrowMod?: ArrowModule;
  private profileWriteQueue: Promise<void> = Promise.resolve();
  private l0WriteQueue: Promise<void> = Promise.resolve();

  constructor(opts: LanceMemoryStoreOptions) {
    this.uri = opts.uri;
    this.dimensions = Math.max(0, Math.floor(opts.dimensions ?? 0));
    this.logger = opts.logger;
    this.vecReady = this.dimensions > 0;
  }

  // ── Lifecycle ────────────────────────────────────────────

  private async _loadDeps(): Promise<{ lance: LanceModule; arrow: ArrowModule }> {
    if (!this.lanceMod) {
      try {
        this.lanceMod = await import("@lancedb/lancedb");
      } catch (err) {
        throw new Error(
          `${TAG} @lancedb/lancedb is required for the "lancedb" backend (optionalDependency). ` +
          `Install @lancedb/lancedb and apache-arrow to enable it: ` +
          `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!this.arrowMod) {
      try {
        this.arrowMod = await import("apache-arrow");
      } catch (err) {
        throw new Error(
          `${TAG} apache-arrow is required for the "lancedb" backend (optionalDependency). ` +
          `Install @lancedb/lancedb and apache-arrow to enable it: ` +
          `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { lance: this.lanceMod, arrow: this.arrowMod };
  }

  private _withProfileLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.profileWriteQueue.then(fn, fn);
    this.profileWriteQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  private _withL0Lock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.l0WriteQueue.then(fn, fn);
    this.l0WriteQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  init(providerInfo?: EmbeddingProviderInfo): MaybePromise<StoreInitResult> {
    if (!this.initPromise) {
      this.embeddingInfo = providerInfo;
      this.initPromise = this._init().catch((err) => {
        try {
          this.conn?.close();
        } catch { /* already closed */ }
        this.conn = undefined;
        this.l1 = undefined;
        this.l0 = undefined;
        this.profiles = undefined;
        this.ftsAvailable = false;
        this.degraded = true;
        const msg = err instanceof Error ? err.message : String(err);
        this.logger?.warn?.(`${TAG} init failed; store degraded: ${msg}`);
        return { needsReindex: false, reason: `lancedb init failed: ${msg}` };
      });
    }
    return this.initPromise;
  }

  private async _init(): Promise<StoreInitResult> {
    const { lance } = await this._loadDeps();
    fs.mkdirSync(this.uri, { recursive: true });
    this.conn = await lance.connect(this.uri);
    const existing = new Set(await this.conn.tableNames());

    this.l1 = existing.has(L1_TABLE) ? await this.conn.openTable(L1_TABLE) : await this._createL1();
    this.l0 = existing.has(L0_TABLE) ? await this.conn.openTable(L0_TABLE) : await this._createL0();
    this.profiles = existing.has(PROFILE_TABLE)
      ? await this.conn.openTable(PROFILE_TABLE)
      : await this._createProfiles();

    // Reconcile the on-disk vector column with the configured embedding space
    // before advertising capabilities: a changed embedding requires re-indexing.
    const embedding = await this._reconcileEmbedding(this.embeddingInfo);

    // Ensure FTS indices exist (idempotent-ish: check existing indices first).
    // Only advertise FTS when *both* tables have a usable index — a failed
    // index must not be overwritten by an unconditional `true` here.
    const l1Fts = await this._ensureFtsIndex(this.l1, FTS_COLUMN);
    const l0Fts = await this._ensureFtsIndex(this.l0, FTS_COLUMN);
    this.ftsAvailable = l1Fts && l0Fts;
    return { needsReindex: embedding.needsReindex, reason: embedding.reason };
  }

  /**
   * Reconcile the vector column and persisted embedding metadata with the
   * current configuration. Mirrors SQLite's `embedding_meta` handling:
   * - dimensions changed (incl. keyword-only ↔ vector): recreate the vector
   *   column with null vectors and ask the caller to re-embed existing rows;
   * - provider/model changed with the same dimensions: wipe the stale vectors
   *   so they can never be matched against a different embedding space;
   * - a legacy dataset without metadata: treat its vectors as unverifiable and
   *   re-embed them once.
   */
  private async _reconcileEmbedding(
    providerInfo?: EmbeddingProviderInfo,
  ): Promise<{ needsReindex: boolean; reason?: string }> {
    const saved = this._readEmbeddingMeta();
    const hasData = (((await this.l1?.countRows()) ?? 0) + ((await this.l0?.countRows()) ?? 0)) > 0;
    const reasons: string[] = [];
    let needsReindex = false;

    const existingDims = await this._actualVectorDims();
    const schemaMatches = existingDims.every((d) => d === this.dimensions);
    if (!schemaMatches) {
      reasons.push(`vector dimensions: [${existingDims.join(", ")}] → ${this.dimensions}`);
      await this._migrateVectorColumns();
      if (this.dimensions > 0 && hasData) needsReindex = true;
    }

    if (providerInfo) {
      const sameSpace = saved !== null &&
        saved.provider === providerInfo.provider &&
        saved.model === providerInfo.model &&
        saved.dimensions === this.dimensions;
      const metaChanged = saved !== null && !sameSpace;
      const legacy = saved === null && hasData;
      if ((metaChanged || legacy) && this.dimensions > 0) {
        // If the schema already changed above, the column was just recreated
        // with null vectors — no need to clear it a second time.
        if (schemaMatches) await this._migrateVectorColumns();
        needsReindex = true;
        reasons.push(metaChanged
          ? `embedding changed: ${saved.provider ?? "?"}/${saved.model ?? "?"} → ${providerInfo.provider}/${providerInfo.model}`
          : "legacy dataset without embedding metadata");
      }
    }

    if (!needsReindex && saved?.pendingReindex && this.dimensions > 0 && hasData) {
      needsReindex = true;
      reasons.push(saved.pendingReason ?? "previous reindex did not complete");
    }

    const reason = reasons.length > 0 ? reasons.join("; ") : undefined;
    const pending = needsReindex
      ? { pendingReindex: true as const, ...(reason ? { pendingReason: reason } : {}) }
      : {};

    if (providerInfo) {
      this._writeEmbeddingMeta({
        provider: providerInfo.provider,
        model: providerInfo.model,
        dimensions: this.dimensions,
        ...pending,
      });
    } else if (
      saved === null ||
      saved.dimensions !== this.dimensions ||
      Boolean(saved.pendingReindex) !== needsReindex
    ) {
      // No provider info available (e.g. init() without providerInfo): still
      // keep dimensions and pendingReindex aligned with schema state without
      // clobbering a previously recorded provider/model pair unless vectors were dropped.
      this._writeEmbeddingMeta(
        this.dimensions > 0 && saved
          ? {
              ...(saved.provider !== undefined ? { provider: saved.provider } : {}),
              ...(saved.model !== undefined ? { model: saved.model } : {}),
              dimensions: this.dimensions,
              ...pending,
            }
          : { dimensions: this.dimensions, ...pending },
      );
    }

    return { needsReindex, reason };
  }

  /** Width of the `vector` column in the existing tables (0 when absent). */
  private async _actualVectorDims(): Promise<number[]> {
    const dims: number[] = [];
    for (const table of [this.l1, this.l0]) {
      if (!table) continue;
      const field = (await table.schema()).fields.find((f) => f.name === "vector");
      if (!field) {
        dims.push(0);
        continue;
      }
      const listSize = (field.type as unknown as { listSize?: number }).listSize;
      if (typeof listSize === "number") {
        dims.push(listSize);
        continue;
      }
      const m = /FixedSizeList\[(\d+)\]/.exec(String(field.type));
      dims.push(m ? Number(m[1]) : 0);
    }
    return dims;
  }

  /**
   * Drop the current vectors (if any) and add a fresh vector column for the
   * configured dimensions. Re-embedding happens through `reindexAll`; until
   * then affected rows carry null vectors and are skipped by vector search.
   */
  private async _migrateVectorColumns(): Promise<void> {
    const { arrow } = await this._loadDeps();
    for (const table of [this.l1, this.l0]) {
      if (!table) continue;
      const fields = (await table.schema()).fields;
      if (fields.some((f) => f.name === "vector")) {
        await table.dropColumns(["vector"]);
      }
      if (this.dimensions > 0) {
        const vectorType = new arrow.FixedSizeList(
          this.dimensions,
          new arrow.Field("item", new arrow.Float32(), true),
        );
        await table.addColumns(new arrow.Field("vector", vectorType, true));
      }
    }
  }

  hasPendingReindex(): boolean {
    return this._readEmbeddingMeta()?.pendingReindex === true;
  }

  private _clearPendingReindex(): void {
    const saved = this._readEmbeddingMeta();
    if (!saved?.pendingReindex) return;
    this._writeEmbeddingMeta({
      ...(saved.provider !== undefined ? { provider: saved.provider } : {}),
      ...(saved.model !== undefined ? { model: saved.model } : {}),
      dimensions: saved.dimensions,
    });
  }

  private _metaPath(): string {
    return path.join(this.uri, META_FILE);
  }

  private _readEmbeddingMeta(): LanceEmbeddingMeta | null {
    try {
      const raw = fs.readFileSync(this._metaPath(), "utf8");
      const parsed = JSON.parse(raw) as Partial<LanceEmbeddingMeta> | null;
      if (!parsed || typeof parsed.dimensions !== "number") return null;
      return {
        provider: typeof parsed.provider === "string" ? parsed.provider : undefined,
        model: typeof parsed.model === "string" ? parsed.model : undefined,
        dimensions: parsed.dimensions,
        pendingReindex: parsed.pendingReindex === true ? true : undefined,
        pendingReason: typeof parsed.pendingReason === "string" ? parsed.pendingReason : undefined,
      };
    } catch {
      return null;
    }
  }

  private _writeEmbeddingMeta(meta: LanceEmbeddingMeta): void {
    try {
      fs.writeFileSync(this._metaPath(), JSON.stringify(meta), "utf8");
    } catch (err) {
      this.logger?.warn?.(
        `${TAG} failed to persist embedding metadata: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private _seedRow(base: Row): Row {
    return {
      ...base,
      ...(this.vecReady ? { vector: new Array(this.dimensions).fill(0) } : {}),
    };
  }

  private async _createL1(): Promise<Table> {
    const seed = this._seedRow({
      record_id: "__seed__",
      content: "",
      [FTS_COLUMN]: "",
      type: "",
      priority: 0,
      scene_name: "",
      session_key: "",
      session_id: "",
      team_id: DEFAULT_ISOLATION_ID,
      task_id: "",
      user_id: DEFAULT_ISOLATION_ID,
      agent_id: DEFAULT_ISOLATION_ID,
      version: 0,
      timestamp_str: "",
      timestamp_start: "",
      timestamp_end: "",
      created_time: "",
      updated_time: "",
      metadata_json: "{}",
    });
    const table = await this.conn!.createTable(L1_TABLE, [seed], { mode: "overwrite" });
    await table.delete("record_id = '__seed__'");
    return table;
  }

  private async _createL0(): Promise<Table> {
    const seed = this._seedRow({
      record_id: "__seed__",
      session_key: "",
      session_id: "",
      team_id: DEFAULT_ISOLATION_ID,
      task_id: "",
      user_id: DEFAULT_ISOLATION_ID,
      agent_id: DEFAULT_ISOLATION_ID,
      role: "",
      message_text: "",
      [FTS_COLUMN]: "",
      recorded_at: "",
      timestamp: 0,
    });
    const table = await this.conn!.createTable(L0_TABLE, [seed], { mode: "overwrite" });
    await table.delete("record_id = '__seed__'");
    return table;
  }

  private async _createProfiles(): Promise<Table> {
    const seed: Row = {
      id: "__seed__",
      type: "l2",
      filename: "",
      content: "",
      content_md5: "",
      team_id: "",
      agent_id: "",
      user_id: "",
      session_id: "",
      version: 0,
      created_at_ms: 0,
      updated_at_ms: 0,
    };
    const table = await this.conn!.createTable(PROFILE_TABLE, [seed], { mode: "overwrite" });
    await table.delete("id = '__seed__'");
    return table;
  }

  private async _ensureFtsIndex(table: Table, column: string): Promise<boolean> {
    try {
      const { lance } = await this._loadDeps();
      const indices = await table.listIndices();
      // LanceDB reports FTS indices as `indexType: "FTS"`; accept the older
      // "inverted" spelling too so existing datasets are recognized as well.
      if (indices.some((i) => (i.columns ?? []).includes(column) &&
          ["fts", "inverted"].includes((i.indexType ?? "").toLowerCase()))) return true;
      await table.createIndex(column, { config: lance.Index.fts() });
      return true;
    } catch (err) {
      this.logger?.warn?.(
        `${TAG} FTS index unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  isDegraded(): boolean {
    return this.degraded;
  }

  getCapabilities(): StoreCapabilities {
    return {
      vectorSearch: this.vecReady && !this.degraded,
      ftsSearch: this.ftsAvailable && !this.degraded,
      nativeHybridSearch: false,
      sparseVectors: false,
      profileRows: true,
    };
  }

  isFtsAvailable(): boolean {
    return this.ftsAvailable && !this.degraded;
  }

  close(): void {
    try {
      this.conn?.close();
    } catch { /* already closed */ }
    this.conn = undefined;
    this.l1 = undefined;
    this.l0 = undefined;
    this.profiles = undefined;
    // Allow the same instance to be re-initialized after close().
    this.initPromise = undefined;
    this.ftsAvailable = false;
    this.degraded = false;
    this.embeddingInfo = undefined;
  }

  // ── Shared helpers ───────────────────────────────────────

  private async _upsertRow(table: Table | undefined, idField: string, id: string, row: Row): Promise<boolean> {
    if (!table || this.degraded) return false;
    try {
      // mergeInsert is a single transaction: a failed write leaves the old
      // row intact (delete-then-add used to lose it on any add failure).
      await table.mergeInsert(idField)
        .whenMatchedUpdateAll()
        .whenNotMatchedInsertAll()
        .execute([row]);
      return true;
    } catch (err) {
      this.logger?.warn?.(`${TAG} upsert failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private _l1Row(record: MemoryRecord, embedding?: Float32Array): Row {
    const timestamps = record.timestamps ?? [];
    const tsStr = timestamps[0] ?? "";
    const tsStart = timestamps.length > 0 ? timestamps.reduce((a, b) => (a < b ? a : b)) : tsStr;
    const tsEnd = timestamps.length > 0 ? timestamps.reduce((a, b) => (a > b ? a : b)) : tsStr;
    const row: Row = {
      record_id: record.id,
      content: record.content,
      [FTS_COLUMN]: tokenizeForFts(record.content),
      type: record.type ?? "",
      priority: num(record.priority, 50),
      scene_name: record.scene_name ?? "",
      session_key: record.sessionKey ?? "",
      session_id: record.sessionId || DEFAULT_ISOLATION_ID,
      team_id: record.teamId || DEFAULT_ISOLATION_ID,
      task_id: record.taskId || "",
      user_id: record.userId || DEFAULT_ISOLATION_ID,
      agent_id: record.agentId || DEFAULT_ISOLATION_ID,
      version: num(record.version, 0),
      timestamp_str: tsStr,
      timestamp_start: tsStart,
      timestamp_end: tsEnd,
      created_time: record.createdAt ?? "",
      updated_time: record.updatedAt ?? "",
      metadata_json: json(record.metadata),
    };
    if (this.vecReady && embedding && !embedding.every((v) => v === 0)) {
      row.vector = Array.from(embedding);
    }
    return row;
  }

  private _l0Row(record: L0Record, embedding?: Float32Array): Row {
    const row: Row = {
      record_id: record.id,
      session_key: record.sessionKey ?? "",
      session_id: record.sessionId || DEFAULT_ISOLATION_ID,
      team_id: record.teamId || DEFAULT_ISOLATION_ID,
      task_id: record.taskId || "",
      user_id: record.userId || DEFAULT_ISOLATION_ID,
      agent_id: record.agentId || DEFAULT_ISOLATION_ID,
      role: record.role ?? "",
      message_text: record.messageText ?? "",
      [FTS_COLUMN]: tokenizeForFts(record.messageText ?? ""),
      recorded_at: record.recordedAt ?? "",
      timestamp: num(record.timestamp, 0),
    };
    if (this.vecReady && embedding && !embedding.every((v) => v === 0)) {
      row.vector = Array.from(embedding);
    }
    return row;
  }

  // ── L1 Write ─────────────────────────────────────────────

  upsertL1(record: MemoryRecord, embedding?: Float32Array): MaybePromise<boolean> {
    return this._upsertRow(this.l1, "record_id", record.id, this._l1Row(record, embedding));
  }

  async deleteL1(recordId: string, filter?: IsolationFilter): Promise<boolean> {
    if (!this.l1) return false;
    const w = whereFrom({ record_id: recordId, ...(filter ? {
      team_id: filter.teamId, user_id: filter.userId, agent_id: filter.agentId,
      session_id: filter.sessionId, task_id: filter.taskId, session_key: filter.sessionKey,
    } : {}) });
    try {
      // `delete()` resolves even when the predicate matched nothing, so report
      // whether a row actually disappeared — callers use this for counts/audit.
      const before = await this.l1.countRows(w);
      if (before === 0) return false;
      await this.l1.delete(w);
      return (await this.l1.countRows(w)) < before;
    } catch { return false; }
  }

  async deleteL1Batch(recordIds: string[], filter?: IsolationFilter): Promise<boolean> {
    if (!this.l1 || this.degraded) return false;
    if (recordIds.length === 0) return true;
    const ids = recordIds.map((id) => lit(id)).join(", ");
    const isoSql = filter ? isolationWhere(filter) : "";
    const iso = isoSql ? ` AND ${isoSql}` : "";
    try { await this.l1.delete(`record_id IN (${ids})${iso}`); return true; } catch { return false; }
  }

  async deleteL1Expired(cutoffIso: string): Promise<number> {
    if (!this.l1) return 0;
    try {
      // Match SQLite: never treat an empty timestamp as expired, and refuse a
      // single pass that would remove more than 80% of the table (bad cutoff).
      const expiredWhere = `updated_time != '' AND updated_time < ${lit(cutoffIso)}`;
      const expired = await this.l1.countRows(expiredWhere);
      if (expired <= 0) return 0;
      const total = await this.l1.countRows();
      if (total > 0 && expired / total > 0.8) {
        this.logger?.warn?.(
          `${TAG} deleteL1Expired blocked: would delete ${expired}/${total} rows (>80%), cutoff=${cutoffIso}`,
        );
        return 0;
      }
      await this.l1.delete(expiredWhere);
      return total - (await this.l1.countRows());
    } catch { return 0; }
  }

  // ── L1 Read ──────────────────────────────────────────────

  async countL1(filter?: L1CountFilter): Promise<number> {
    if (!this.l1) return 0;
    try {
      const w = l1WhereParts(filter).join(" AND ");
      return await this.l1.countRows(w || undefined);
    } catch { return 0; }
  }

  async queryL1Records(filter?: L1QueryFilter): Promise<L1RecordRow[]> {
    if (!this.l1) return [];
    try {
      const parts: string[] = [];
      if (filter?.recordIds?.length) {
        parts.push(`record_id IN (${filter.recordIds.map((id) => lit(id)).join(", ")})`);
      }
      if (filter?.sessionKey !== undefined) parts.push(`session_key = ${lit(filter.sessionKey)}`);
      if (filter?.sessionId !== undefined) parts.push(`session_id = ${lit(filter.sessionId)}`);
      if (filter?.taskId !== undefined) parts.push(`task_id = ${lit(filter.taskId)}`);
      if (filter?.teamId !== undefined) parts.push(`team_id = ${lit(filter.teamId)}`);
      if (filter?.userId !== undefined) parts.push(`user_id = ${lit(filter.userId)}`);
      if (filter?.agentId !== undefined) parts.push(`agent_id = ${lit(filter.agentId)}`);
      if (filter?.updatedAfter !== undefined) parts.push(`updated_time > ${lit(filter.updatedAfter)}`);
      let q = this.l1.query();
      if (parts.length) q = q.where(parts.join(" AND "));
      const rows = await q.orderBy({ columnName: "updated_time", ascending: true }).toArray();
      return rows.map((r) => this._toL1Row(r as Row));
    } catch { return []; }
  }

  private _toL1Row(r: Row): L1RecordRow {
    return {
      record_id: str(r.record_id), content: str(r.content), type: str(r.type),
      priority: num(r.priority, 50), scene_name: str(r.scene_name),
      session_key: str(r.session_key), session_id: str(r.session_id),
      team_id: str(r.team_id), task_id: str(r.task_id),
      user_id: str(r.user_id), agent_id: str(r.agent_id), version: num(r.version),
      timestamp_str: str(r.timestamp_str), timestamp_start: str(r.timestamp_start),
      timestamp_end: str(r.timestamp_end), created_time: str(r.created_time),
      updated_time: str(r.updated_time), metadata_json: json(r.metadata_json),
    };
  }

  async getAllL1Texts(): Promise<Array<{ record_id: string; content: string; updated_time: string }>> {
    if (!this.l1) return [];
    try {
      const rows = await this.l1.query().select(["record_id", "content", "updated_time"]).toArray();
      return rows.map((r) => ({
        record_id: str(r.record_id), content: str(r.content), updated_time: str(r.updated_time),
      }));
    } catch { return []; }
  }

  // ── L1 Search ────────────────────────────────────────────

  async searchL1Vector(
    queryEmbedding: Float32Array, topK = 5, _queryText?: string, filter?: IsolationFilter,
  ): Promise<L1SearchResult[]> {
    if (!this.l1 || !this.vecReady || this.degraded) return [];
    try {
      const w = isolationWhere(filter);
      const retrieve = filter ? Math.max(topK * 5, topK + ZERO_VEC_BUFFER) : topK + ZERO_VEC_BUFFER;
      let q = this.l1.vectorSearch(Array.from(queryEmbedding)).distanceType("cosine").limit(retrieve);
      if (w) q = q.where(w);
      const rows = await q.toArray();
      const out: L1SearchResult[] = [];
      for (const r of rows) {
        const d = num((r as Row)._distance, Number.NaN);
        if (!Number.isFinite(d)) continue;
        const row = r as Row;
        if (filter && !rowMatchesIsolation(row as never, filter)) continue;
        const base = this._toL1Row(row);
        out.push({
          ...base,
          score: Math.max(0, Math.min(1, 1 - d)),
        });
        if (out.length >= topK) break;
      }
      return out;
    } catch (err) {
      this.logger?.warn?.(`${TAG} searchL1Vector failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  async searchL1Fts(ftsQuery: string, limit = 20, filter?: IsolationFilter): Promise<L1FtsResult[]> {
    if (!this.l1 || !this.ftsAvailable) return [];
    try {
      const text = ftsText(ftsQuery);
      if (!text) return [];
      const w = isolationWhere(filter);
      let q = this.l1.search(text, "fts", FTS_COLUMN);
      if (w) q = q.where(w);
      const rows = await q.limit(Math.max(limit * 5, limit)).toArray();
      const out: L1FtsResult[] = [];
      for (const r of rows) {
        const row = r as Row;
        if (filter && !rowMatchesIsolation(row, filter)) continue;
        const base = this._l1RowToSearch(row);
        out.push({ ...base, score: this._ftsScore(row) });
        if (out.length >= limit) break;
      }
      return out;
    } catch { return []; }
  }

  private _ftsScore(row: Row): number {
    const raw = row._score ?? row.score ?? 1;
    const n = num(raw, 1);
    return n > 0 && n <= 1 ? n : n / (1 + n);
  }

  private _l1RowToSearch(row: Row): Omit<L1SearchResult, "score"> {
    return {
      record_id: str(row.record_id),
      content: str(row.content),
      type: str(row.type),
      priority: num(row.priority),
      scene_name: str(row.scene_name),
      timestamp_str: str(row.timestamp_str),
      timestamp_start: str(row.timestamp_start),
      timestamp_end: str(row.timestamp_end),
      version: num(row.version),
      session_key: str(row.session_key),
      session_id: str(row.session_id),
      team_id: str(row.team_id),
      task_id: str(row.task_id),
      user_id: str(row.user_id),
      agent_id: str(row.agent_id),
      metadata_json: json(row.metadata_json),
    };
  }

  // ── L0 Write ─────────────────────────────────────────────

  upsertL0(record: L0Record, embedding?: Float32Array): MaybePromise<boolean> {
    return this._upsertRow(this.l0, "record_id", record.id, this._l0Row(record, embedding));
  }

  async updateL0Embedding(recordId: string, embedding: Float32Array): Promise<boolean> {
    if (!this.l0 || !this.vecReady || this.degraded) return false;
    try {
      const res = await this.l0.update({
        where: `record_id = ${lit(recordId)}`,
        values: { vector: Array.from(embedding) },
      });
      return res.rowsUpdated > 0;
    } catch (err) {
      this.logger?.warn?.(
        `${TAG} updateL0Embedding failed for ${recordId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  async insertL0Batch(records: L0Record[]): Promise<number> {
    if (!this.l0 || this.degraded || records.length === 0) return 0;

    return this._withL0Lock(async () => {
      if (!this.l0 || this.degraded) {
        throw new Error(`${TAG} insertL0Batch failed: store is closed or degraded`);
      }

      // The interface requires duplicate ids to surface as an error (like Mongo's
      // unique _id). LanceDB `add()` has no uniqueness constraint, so reject both
      // duplicates inside the batch and ids that already exist.
      const seen = new Set<string>();
      for (const r of records) {
        if (seen.has(r.id)) {
          throw new Error(`${TAG} insertL0Batch duplicate record id in batch: ${r.id}`);
        }
        seen.add(r.id);
      }
      const ids = [...seen].map((id) => lit(id)).join(", ");
      const existing = await this.l0.query().where(`record_id IN (${ids})`).toArray();
      if (existing.length > 0) {
        throw new Error(`${TAG} insertL0Batch duplicate record id: ${str(existing[0].record_id)}`);
      }

      try {
        await this.l0.add(records.map((r) => this._l0Row(r)));
        return records.length;
      } catch (err) {
        this.logger?.warn?.(
          `${TAG} insertL0Batch failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        throw err;
      }
    });
  }

  async deleteL0(recordId: string, filter?: IsolationFilter): Promise<boolean> {
    if (!this.l0) return false;
    const w = whereFrom({ record_id: recordId, ...(filter ? {
      team_id: filter.teamId, user_id: filter.userId, agent_id: filter.agentId,
      session_id: filter.sessionId, task_id: filter.taskId, session_key: filter.sessionKey,
    } : {}) });
    try {
      const before = await this.l0.countRows(w);
      if (before === 0) return false;
      await this.l0.delete(w);
      return (await this.l0.countRows(w)) < before;
    } catch { return false; }
  }

  async deleteL0Expired(cutoffIso: string): Promise<number> {
    if (!this.l0) return 0;
    try {
      // Match SQLite: never treat an empty timestamp as expired, and refuse a
      // single pass that would remove more than 80% of the table (bad cutoff).
      const expiredWhere = `recorded_at != '' AND recorded_at < ${lit(cutoffIso)}`;
      const expired = await this.l0.countRows(expiredWhere);
      if (expired <= 0) return 0;
      const total = await this.l0.countRows();
      if (total > 0 && expired / total > 0.8) {
        this.logger?.warn?.(
          `${TAG} deleteL0Expired blocked: would delete ${expired}/${total} rows (>80%), cutoff=${cutoffIso}`,
        );
        return 0;
      }
      await this.l0.delete(expiredWhere);
      return total - (await this.l0.countRows());
    } catch { return 0; }
  }

  // ── L0 Read ──────────────────────────────────────────────

  async countL0(filter?: L0CountFilter): Promise<number> {
    if (!this.l0) return 0;
    try {
      const w = l0WhereParts(filter).join(" AND ");
      return await this.l0.countRows(w || undefined);
    } catch { return 0; }
  }

  private async _queryL0Rows(sessionKey: string, afterRecordedAtMs?: number, limit = 50): Promise<L0QueryRow[]> {
    if (!this.l0) return [];
    const parts = [`session_key = ${lit(sessionKey)}`];
    // The L1 runner cursor is the write time (recorded_at), not the
    // conversation timestamp. Compare ISO strings just like SQLite does, and
    // read oldest-first so a limited backlog never skips earlier messages.
    if (afterRecordedAtMs !== undefined && afterRecordedAtMs > 0) {
      parts.push(`recorded_at > ${lit(new Date(afterRecordedAtMs).toISOString())}`);
    }
    try {
      const rows = await this.l0.query()
        .where(parts.join(" AND "))
        .orderBy({ columnName: "recorded_at", ascending: true })
        .limit(limit)
        .toArray();
      return rows.map((r) => this._toL0QueryRow(r as Row));
    } catch { return []; }
  }

  private _toL0QueryRow(r: Row): L0QueryRow {
    return {
      record_id: str(r.record_id), session_key: str(r.session_key), session_id: str(r.session_id),
      team_id: str(r.team_id), task_id: str(r.task_id), user_id: str(r.user_id),
      agent_id: str(r.agent_id), role: str(r.role), message_text: str(r.message_text),
      recorded_at: str(r.recorded_at), timestamp: num(r.timestamp),
    };
  }

  queryL0ForL1(sessionKey: string, afterRecordedAtMs?: number, limit = 50): Promise<L0QueryRow[]> {
    return this._queryL0Rows(sessionKey, afterRecordedAtMs, limit);
  }

  async queryL0GroupedBySessionId(
    sessionKey: string, afterRecordedAtMs?: number, limit = 50,
  ): Promise<L0SessionGroup[]> {
    const rows = await this._queryL0Rows(sessionKey, afterRecordedAtMs, limit);
    const groups = new Map<string, L0SessionGroup>();
    for (const r of rows) {
      const key = `${r.session_id}\u0000${r.team_id}\u0000${r.user_id}\u0000${r.agent_id}\u0000${r.task_id}`;
      let g = groups.get(key);
      if (!g) {
        g = {
          sessionId: r.session_id, teamId: r.team_id || undefined,
          userId: r.user_id, agentId: r.agent_id, taskId: r.task_id || undefined,
          messages: [],
        };
        groups.set(key, g);
      }
      g.messages.push({
        id: r.record_id, role: r.role, content: r.message_text,
        timestamp: r.timestamp, recordedAtMs: Date.parse(r.recorded_at),
      });
    }
    // Match SQLite: groups are ordered by their earliest message timestamp.
    return [...groups.values()].sort(
      (a, b) => (a.messages[0]?.timestamp ?? 0) - (b.messages[0]?.timestamp ?? 0),
    );
  }

  async getAllL0Texts(): Promise<Array<{ record_id: string; message_text: string; recorded_at: string }>> {
    if (!this.l0) return [];
    try {
      const rows = await this.l0.query().select(["record_id", "message_text", "recorded_at"]).toArray();
      return rows.map((r) => ({
        record_id: str(r.record_id), message_text: str(r.message_text), recorded_at: str(r.recorded_at),
      }));
    } catch { return []; }
  }

  // ── L0 Search ────────────────────────────────────────────

  async searchL0Vector(
    queryEmbedding: Float32Array, topK = 5, _queryText?: string, filter?: IsolationFilter,
  ): Promise<L0SearchResult[]> {
    if (!this.l0 || !this.vecReady || this.degraded) return [];
    try {
      const w = isolationWhere(filter);
      const retrieve = filter ? Math.max(topK * 5, topK + ZERO_VEC_BUFFER) : topK + ZERO_VEC_BUFFER;
      let q = this.l0.vectorSearch(Array.from(queryEmbedding)).distanceType("cosine").limit(retrieve);
      if (w) q = q.where(w);
      const rows = await q.toArray();
      const out: L0SearchResult[] = [];
      for (const r of rows) {
        const row = r as Row;
        const d = num(row._distance, Number.NaN);
        if (!Number.isFinite(d)) continue;
        if (filter && !rowMatchesIsolation(row, filter)) continue;
        const base = this._toL0QueryRow(row);
        out.push({
          ...base, role: base.role, score: Math.max(0, Math.min(1, 1 - d)),
        });
        if (out.length >= topK) break;
      }
      return out;
    } catch { return []; }
  }

  async searchL0Fts(ftsQuery: string, limit = 20, filter?: IsolationFilter): Promise<L0FtsResult[]> {
    if (!this.l0 || !this.ftsAvailable) return [];
    try {
      const text = ftsText(ftsQuery);
      if (!text) return [];
      const w = isolationWhere(filter);
      let q = this.l0.search(text, "fts", FTS_COLUMN);
      if (w) q = q.where(w);
      const rows = await q.limit(Math.max(limit * 5, limit)).toArray();
      const out: L0FtsResult[] = [];
      for (const r of rows) {
        const row = r as Row;
        if (filter && !rowMatchesIsolation(row, filter)) continue;
        out.push({ ...this._toL0QueryRow(row), score: this._ftsScore(row) });
        if (out.length >= limit) break;
      }
      return out;
    } catch { return []; }
  }

  // ── Profiles ─────────────────────────────────────────────

  private _toProfile(r: Row): ProfileRecord {
    return {
      id: str(r.id), type: (r.type === "l3" ? "l3" : "l2"),
      filename: str(r.filename), content: str(r.content), contentMd5: str(r.content_md5),
      teamId: str(r.team_id) || undefined, agentId: str(r.agent_id) || undefined,
      userId: str(r.user_id) || undefined, sessionId: str(r.session_id) || undefined,
      version: num(r.version), createdAtMs: num(r.created_at_ms), updatedAtMs: num(r.updated_at_ms),
    };
  }

  async pullProfiles(): Promise<ProfileRecord[]> {
    if (!this.profiles) return [];
    try {
      const rows = await this.profiles.query().toArray();
      return rows.map((r) => this._toProfile(r as Row));
    } catch { return []; }
  }

  async queryProfilesByIds(ids: string[]): Promise<ProfileRecord[]> {
    if (!this.profiles || ids.length === 0) return [];
    try {
      const rows = await this.profiles.query()
        .where(`id IN (${ids.map((id) => lit(id)).join(", ")})`).toArray();
      return rows.map((r) => this._toProfile(r as Row));
    } catch { return []; }
  }

  async queryProfiles(filter?: ProfileFilter): Promise<ProfileRecord[]> {
    if (!this.profiles) return [];
    try {
      const w = whereFrom({
        type: filter?.type, team_id: filter?.teamId,
        user_id: filter?.userId, agent_id: filter?.agentId,
      });
      let q = this.profiles.query();
      if (w) q = q.where(w);
      const rows = await q.toArray();
      return rows
        .map((r) => this._toProfile(r as Row))
        .filter((p) => !filter?.pathPrefix || p.filename.startsWith(filter.pathPrefix));
    } catch { return []; }
  }

  async countProfiles(filter?: ProfileFilter): Promise<number> {
    return (await this.queryProfiles(filter)).length;
  }

  async syncProfiles(records: ProfileSyncRecord[]): Promise<void> {
    if (!this.profiles || records.length === 0) return;

    await this._withProfileLock(async () => {
      if (!this.profiles) {
        throw new Error(`${TAG} syncProfiles failed: store is closed`);
      }

      // Optimistic lock (same contract as Mongo / TCVDB): when the caller
      // supplies the version it last read, reject the write if the stored row has
      // moved on. Rows without a baseline keep the unconditional upsert behavior.
      // Serialized via _withProfileLock so concurrent writers cannot pass the
      // version check simultaneously and silently overwrite each other.
      const locked = records.filter((r) => r.baselineVersion !== undefined);
      if (locked.length > 0) {
        const ids = locked.map((r) => lit(r.id)).join(", ");
        const existing = await this.profiles.query().where(`id IN (${ids})`).toArray();
        const currentVersions = new Map(
          existing.map((row): [string, number] => [str(row.id), num(row.version)]),
        );
        for (const r of locked) {
          const current = currentVersions.get(r.id);
          if (current !== undefined && current !== r.baselineVersion) {
            throw new Error(
              `${TAG} profile optimistic-lock conflict id=${r.id} ` +
              `baseline=${r.baselineVersion} current=${current}`,
            );
          }
        }
      }

      try {
        const rows = records.map((r) => ({
          id: r.id, type: r.type, filename: r.filename, content: r.content,
          content_md5: r.contentMd5, team_id: r.teamId ?? "",
          agent_id: r.agentId ?? "", user_id: r.userId ?? "",
          session_id: r.sessionId ?? "", version: num(r.version),
          created_at_ms: num(r.createdAtMs), updated_at_ms: num(r.updatedAtMs),
        }));
        // Transactional replace: keep the previous rows if the new write fails.
        await this.profiles.mergeInsert("id")
          .whenMatchedUpdateAll()
          .whenNotMatchedInsertAll()
          .execute(rows);
      } catch (err) {
        this.logger?.warn?.(`${TAG} syncProfiles failed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
    });
  }

  async deleteProfiles(recordIds: string[]): Promise<void> {
    if (!this.profiles || recordIds.length === 0) return;
    await this._withProfileLock(async () => {
      if (!this.profiles) return;
      try {
        await this.profiles.delete(`id IN (${recordIds.map((id) => lit(id)).join(", ")})`);
      } catch { /* ignore */ }
    });
  }

  // ── Reindex ──────────────────────────────────────────────

  async reindexAll(
    embedFn: (text: string) => Promise<Float32Array>,
    onProgress?: (done: number, total: number, layer: "L1" | "L0") => void,
  ): Promise<{ l1Count: number; l0Count: number }> {
    if (!this.conn || !this.vecReady || this.degraded) return { l1Count: 0, l0Count: 0 };

    let interrupted = false;

    const reindexTable = async (
      table: Table | undefined,
      idField: string,
      textField: string,
      layer: "L1" | "L0",
    ): Promise<number> => {
      if (!table || !this.conn || this.degraded) {
        interrupted = true;
        return 0;
      }
      const all = await table.query().select([idField, textField]).toArray();
      let done = 0;
      for (let i = 0; i < all.length; i++) {
        if (!this.conn || this.degraded) {
          interrupted = true;
          return done;
        }
        const row = all[i] as Row;
        const id = str(row[idField]);
        const text = str(row[textField]);
        const vector = Array.from(await embedFn(text));
        if (!this.conn || this.degraded) {
          interrupted = true;
          return done;
        }
        // Update ONLY the vector column conditioned on unchanged text so
        // concurrent upsert/delete writes are never overwritten with a stale snapshot.
        const res = await table.update({
          where: `${idField} = ${lit(id)} AND ${textField} = ${lit(text)}`,
          values: { vector },
        });
        if (res.rowsUpdated > 0) {
          done++;
        } else if ((await table.countRows(`${idField} = ${lit(id)}`)) > 0) {
          // Concurrent write modified this row's text before we wrote its vector;
          // keep pendingReindex set so a follow-up pass can refresh it.
          interrupted = true;
        }
        onProgress?.(i + 1, all.length, layer);
      }
      return done;
    };

    const l1Count = await reindexTable(this.l1, "record_id", "content", "L1");
    const l0Count = await reindexTable(this.l0, "record_id", "message_text", "L0");
    if (!interrupted && this.conn && !this.degraded) {
      this._clearPendingReindex();
    }
    return { l1Count, l0Count };
  }

  // ── Optional v2 pagination ───────────────────────────────

  async queryL0Paginated(filter: L0PaginatedFilter): Promise<L0PaginatedResult> {
    if (!this.l0) return { rows: [], total: 0 };
    const w = l0WhereParts(filter).join(" AND ");
    try {
      const total = await this.l0.countRows(w || undefined);
      let q = this.l0.query();
      if (w) q = q.where(w);
      const rows = await q
        .orderBy({ columnName: "timestamp", ascending: false })
        .offset(filter.offset)
        .limit(filter.limit)
        .toArray();
      return { rows: rows.map((r) => this._toL0QueryRow(r as Row)), total };
    } catch { return { rows: [], total: 0 }; }
  }

  async queryL1Paginated(filter: L1PaginatedFilter): Promise<L1PaginatedResult> {
    if (!this.l1) return { rows: [], total: 0 };
    const w = l1WhereParts(filter).join(" AND ");
    try {
      const total = await this.l1.countRows(w || undefined);
      let q = this.l1.query();
      if (w) q = q.where(w);
      const rows = await q
        .orderBy({ columnName: "updated_time", ascending: false })
        .offset(filter.offset)
        .limit(filter.limit)
        .toArray();
      return { rows: rows.map((r) => this._toL1Row(r as Row)), total };
    } catch { return { rows: [], total: 0 }; }
  }

  async deleteL0BySession(sessionId: string, filter?: IsolationFilter): Promise<number> {
    if (!this.l0) return 0;
    // An empty session id would match legacy rows whose session_key/session_id
    // are both empty — refuse it just like the SQLite backend does.
    const sid = (sessionId ?? "").trim();
    if (!sid) throw new Error(`${TAG} deleteL0BySession requires a non-empty sessionId`);
    const parts = [`(session_key = ${lit(sid)} OR session_id = ${lit(sid)})`];
    const iso = isolationWhere(filter);
    if (iso) parts.push(iso);
    const w = parts.join(" AND ");
    try {
      const before = await this.l0.countRows(w);
      await this.l0.delete(w);
      return before - (await this.l0.countRows(w));
    } catch { return 0; }
  }

  async clearMemoryContent(filter: MemoryContentClearFilter): Promise<MemoryContentClearResult> {
    const teamId = (filter?.teamId ?? "").trim();
    const agentId = (filter?.agentId ?? "").trim();
    if (!teamId || !agentId) {
      throw new Error(`${TAG} clearMemoryContent requires non-empty teamId and agentId`);
    }
    const userId = filter.userId?.trim() || undefined;
    const w = `team_id = ${lit(teamId)} AND agent_id = ${lit(agentId)}${userId ? ` AND user_id = ${lit(userId)}` : ""}`;
    let l0Deleted = 0, l1Deleted = 0, profilesDeleted = 0;
    try {
      if (this.l0) {
        const before = await this.l0.countRows(w);
        await this.l0.delete(w);
        l0Deleted = before - (await this.l0.countRows(w));
      }
      if (this.l1) {
        const before = await this.l1.countRows(w);
        await this.l1.delete(w);
        l1Deleted = before - (await this.l1.countRows(w));
      }
      if (this.profiles) {
        const before = await this.profiles.countRows(w);
        await this.profiles.delete(w);
        profilesDeleted = before - (await this.profiles.countRows(w));
      }
    } catch (err) {
      this.logger?.warn?.(`${TAG} clearMemoryContent failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { l0Deleted, l1Deleted, profilesDeleted };
  }
}

// Type-only alias used in a few call sites for clarity.
export type LanceStore = LanceMemoryStore;
