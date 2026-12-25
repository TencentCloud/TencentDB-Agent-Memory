/**
 * Per-turn combined call limiter for agent-callable memory search tools
 * (`tdai_memory_search` + `tdai_conversation_search`).
 *
 * Implements "Plan D" (`before_tool_call` hook + `execute` early-return):
 * - `before_tool_call` has session/turn context (`sessionKey`, `runId`) and
 *   `toolCallId`, so it increments the per-session turn counter and records
 *   an allow/block decision keyed by `toolCallId`.
 * - `execute(toolCallId, params)` consumes that decision and early-returns
 *   an instructional message when the limit is exceeded, avoiding DB/embedding
 *   calls without throwing a hard tool error.
 *
 * Key invariants:
 * - Idempotent on `toolCallId`: duplicate `before_tool_call` firings from
 *   coexisting `register()` calls never double-count.
 * - Fail-open when `toolCallId` or `sessionKey` is missing (no cross-session
 *   FIFO queue that could misroute tickets across concurrent sessions).
 * - Fixed `startedAt` TTL so blocked retries cannot extend a stale lock.
 */

export const DEFAULT_MAX_SEARCH_CALLS_PER_TURN = 3;
export const DEFAULT_LIMITED_SEARCH_TOOLS = [
  "tdai_memory_search",
  "tdai_conversation_search",
] as const;
export const DEFAULT_LIMITER_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_LIMITER_MAX_ENTRIES = 10_000;

export interface TurnToolCallDecision {
  allowed: boolean;
  count: number;
  limit: number;
  sessionKey: string;
  toolName: string;
  ts: number;
}

export interface BeforeToolCallInput {
  toolName?: unknown;
  toolCallId?: unknown;
  sessionKey?: unknown;
  runId?: unknown;
}

export interface TurnToolCallLimiterOptions {
  maxCallsPerTurn?: number;
  limitedTools?: Iterable<string>;
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface SessionTurnState {
  count: number;
  runId?: string;
  /** Fixed timestamp when this turn's counter started (never extended on blocked retries). */
  startedAt: number;
}

function normalizeId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export class TurnToolCallLimiter {
  readonly maxCallsPerTurn: number;
  private readonly limitedTools: Set<string>;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly nowFn: () => number;

  private readonly sessions = new Map<string, SessionTurnState>();
  private readonly decisions = new Map<string, TurnToolCallDecision>();

  constructor(opts: TurnToolCallLimiterOptions = {}) {
    this.maxCallsPerTurn = opts.maxCallsPerTurn ?? DEFAULT_MAX_SEARCH_CALLS_PER_TURN;
    this.limitedTools = new Set(opts.limitedTools ?? DEFAULT_LIMITED_SEARCH_TOOLS);
    this.ttlMs = opts.ttlMs ?? DEFAULT_LIMITER_TTL_MS;
    this.maxEntries = opts.maxEntries ?? DEFAULT_LIMITER_MAX_ENTRIES;
    this.nowFn = opts.now ?? (() => Date.now());
  }

  isLimitedTool(toolName: unknown): boolean {
    const name = normalizeId(toolName);
    return name !== undefined && this.limitedTools.has(name);
  }

  /**
   * Called at `before_prompt_build`. Resets the session's turn counter unless
   * a non-empty `runId` matches the turn already in progress (mid-turn retry
   * or auto-compaction).
   */
  onTurnStart(sessionKey: unknown, runId?: unknown): void {
    const sk = normalizeId(sessionKey);
    if (!sk) return;

    const rid = normalizeId(runId);
    const existing = this.sessions.get(sk);
    if (existing && rid !== undefined && existing.runId === rid) {
      return;
    }

    if (rid !== undefined) {
      this.sessions.set(sk, { count: 0, runId: rid, startedAt: this.nowFn() });
    } else {
      this.sessions.delete(sk);
    }
  }

  /**
   * Called at `agent_end`. Unconditionally clears the session's turn counter
   * while preserving any pending `toolCallId` decisions so an in-flight
   * blocked call cannot fail-open.
   */
  onTurnEnd(sessionKey: unknown): void {
    const sk = normalizeId(sessionKey);
    if (!sk) return;
    this.sessions.delete(sk);
  }

  /**
   * Called at `before_tool_call`. Records and returns the allow/block decision
   * for a limited search tool call, or `undefined` when not applicable / fail-open.
   */
  onBeforeToolCall(input: BeforeToolCallInput): TurnToolCallDecision | undefined {
    const toolName = normalizeId(input.toolName);
    if (!toolName || !this.limitedTools.has(toolName)) return undefined;

    const toolCallId = normalizeId(input.toolCallId);
    const sessionKey = normalizeId(input.sessionKey);
    if (!toolCallId || !sessionKey) return undefined;

    // Idempotency: coexisting before_tool_call hooks for the same toolCallId must not double-count.
    const existingDecision = this.decisions.get(toolCallId);
    if (existingDecision) {
      return existingDecision;
    }

    const now = this.nowFn();
    if (this.sessions.size >= this.maxEntries || this.decisions.size >= this.maxEntries) {
      this.sweep();
    }

    const runId = normalizeId(input.runId);
    let entry = this.sessions.get(sessionKey);

    if (entry) {
      const expired = now - entry.startedAt > this.ttlMs;
      const runChanged = entry.runId !== undefined && runId !== undefined && entry.runId !== runId;
      if (expired || runChanged) {
        entry = undefined;
      }
    }

    if (!entry) {
      entry = { count: 0, runId, startedAt: now };
      this.sessions.set(sessionKey, entry);
    } else if (entry.runId === undefined && runId !== undefined) {
      entry.runId = runId;
    }

    entry.count += 1;
    const decision: TurnToolCallDecision = {
      allowed: entry.count <= this.maxCallsPerTurn,
      count: entry.count,
      limit: this.maxCallsPerTurn,
      sessionKey,
      toolName,
      ts: now,
    };
    this.decisions.set(toolCallId, decision);

    if (this.sessions.size > this.maxEntries || this.decisions.size > this.maxEntries) {
      this.sweep();
    }

    return decision;
  }

  /**
   * Called at tool `execute(toolCallId, params)`. Consumes and returns the
   * recorded decision for `toolCallId`, or `undefined` (fail-open).
   */
  consumeDecision(toolCallId: unknown): TurnToolCallDecision | undefined {
    const id = normalizeId(toolCallId);
    if (!id) return undefined;
    const decision = this.decisions.get(id);
    if (decision) {
      this.decisions.delete(id);
    }
    return decision;
  }

  /** Evict expired entries and enforce hard capacity caps. */
  sweep(): void {
    const now = this.nowFn();
    for (const [key, entry] of this.sessions) {
      if (now - entry.startedAt > this.ttlMs) {
        this.sessions.delete(key);
      }
    }
    for (const [id, decision] of this.decisions) {
      if (now - decision.ts > this.ttlMs) {
        this.decisions.delete(id);
      }
    }

    if (this.sessions.size > this.maxEntries) {
      const oldest = [...this.sessions.entries()].sort((a, b) => a[1].startedAt - b[1].startedAt);
      const excess = oldest.length - this.maxEntries;
      for (let i = 0; i < excess; i++) {
        this.sessions.delete(oldest[i][0]);
      }
    }
    if (this.decisions.size > this.maxEntries) {
      const oldest = [...this.decisions.entries()].sort((a, b) => a[1].ts - b[1].ts);
      const excess = oldest.length - this.maxEntries;
      for (let i = 0; i < excess; i++) {
        this.decisions.delete(oldest[i][0]);
      }
    }
  }

  clear(): void {
    this.sessions.clear();
    this.decisions.clear();
  }

  getStats(): { sessions: number; pendingDecisions: number } {
    return {
      sessions: this.sessions.size,
      pendingDecisions: this.decisions.size,
    };
  }
}

export function buildSearchLimitReachedText(maxCallsPerTurn: number): string {
  return (
    `Per-turn search limit reached (maximum ${maxCallsPerTurn} combined calls across ` +
    `tdai_memory_search and tdai_conversation_search per turn). ` +
    `Stop searching and reply to the user directly based on the information already gathered.`
  );
}
