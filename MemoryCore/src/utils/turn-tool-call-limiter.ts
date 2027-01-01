/**
 * Per-turn combined call limiter for agent-callable memory search tools
 * (`tdai_memory_search` + `tdai_conversation_search`).
 *
 * Implements "Plan D" (`before_tool_call` hook + `execute` early-return):
 * - `before_tool_call` has session/turn context (`sessionKey`, `runId`) and
 *   `toolCallId`, so it increments the per-session turn counter and records
 *   an allow/block decision keyed by `(toolCallId, sessionKey)`.
 * - `execute(toolCallId, params)` consumes that decision and early-returns
 *   an instructional message when the limit is exceeded, avoiding DB/embedding
 *   calls without throwing a hard tool error.
 *
 * Key invariants:
 * - Idempotent on `(sessionKey, toolCallId)`: duplicate `before_tool_call`
 *   firings from coexisting `register()` calls never double-count.
 * - Idempotent blocking: blocked decisions are retained until TTL/clear so
 *   retries of the same blocked `toolCallId` stay blocked instead of failing open.
 * - Safe `before_prompt_build` resets: only resets when a reliable turn identity
 *   (`currentUserMessageId` or `runId`) is present and differs from the active turn;
 *   omits reset when no identity is available so mid-turn prompt rebuilds / model
 *   fallbacks cannot reset the per-turn budget.
 * - Fail-open when `toolCallId` or `sessionKey` is missing.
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
  /** Stable turn identity from `before_prompt_build` (e.g. `currentUserMessageId`). */
  turnId?: string;
  /** Run identity observed in `before_tool_call` (`event.runId ?? ctx.runId`). */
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
  /** Keyed by `toolCallId -> (sessionKey -> decision)` to prevent cross-session collisions. */
  private readonly decisions = new Map<string, Map<string, TurnToolCallDecision>>();
  private decisionCount = 0;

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
   * Called at `before_prompt_build`.
   *
   * Because `before_prompt_build` can fire multiple times within a single turn
   * (e.g. prompt rebuilds or model fallback attempts), this method only resets
   * the session's turn counter when a non-empty `turnId` (preferring
   * `event.currentUserMessageId`, falling back to `runId`) is present and
   * differs from the active turn's `turnId`. When no reliable identity is
   * provided, it leaves the counter intact and relies on `agent_end` and
   * `runId` transitions in `onBeforeToolCall`.
   */
  onTurnStart(sessionKey: unknown, turnId?: unknown): void {
    const sk = normalizeId(sessionKey);
    const tid = normalizeId(turnId);
    if (!sk || !tid) return;

    const existing = this.sessions.get(sk);
    if (existing && existing.turnId === tid) {
      return;
    }

    this.sessions.set(sk, { count: 0, turnId: tid, startedAt: this.nowFn() });
  }

  /**
   * Called at `agent_end`. Unconditionally clears the session's turn counter
   * while preserving any pending/blocked `toolCallId` decisions until TTL so
   * an in-flight or retried blocked call cannot fail-open.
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

    // Idempotency: coexisting before_tool_call hooks for the same (sessionKey, toolCallId)
    // must not double-count.
    const existingBySession = this.decisions.get(toolCallId);
    const existingDecision = existingBySession?.get(sessionKey);
    if (existingDecision) {
      return existingDecision;
    }

    const now = this.nowFn();
    if (this.sessions.size >= this.maxEntries || this.decisionCount >= this.maxEntries) {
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

    let bySession = this.decisions.get(toolCallId);
    if (!bySession) {
      bySession = new Map();
      this.decisions.set(toolCallId, bySession);
    }
    bySession.set(sessionKey, decision);
    this.decisionCount += 1;

    if (this.sessions.size > this.maxEntries || this.decisionCount > this.maxEntries) {
      this.sweep();
    }

    return decision;
  }

  /**
   * Called at tool `execute(toolCallId, params)`. Returns the recorded decision
   * for `toolCallId` (optionally scoped to `sessionKey`), or `undefined` (fail-open).
   *
   * Allowed decisions are deleted on consumption; blocked decisions are retained
   * until TTL/clear so duplicate/retried executions of the same blocked
   * `toolCallId` remain blocked.
   */
  consumeDecision(toolCallId: unknown, sessionKey?: unknown): TurnToolCallDecision | undefined {
    const id = normalizeId(toolCallId);
    if (!id) return undefined;

    const bySession = this.decisions.get(id);
    if (!bySession || bySession.size === 0) return undefined;

    const sk = normalizeId(sessionKey);
    let targetKey: string | undefined;
    let decision: TurnToolCallDecision | undefined;

    if (sk !== undefined) {
      decision = bySession.get(sk);
      targetKey = sk;
    } else {
      const first = bySession.entries().next();
      if (!first.done) {
        [targetKey, decision] = first.value;
      }
    }

    if (!decision || targetKey === undefined) return undefined;

    if (decision.allowed) {
      bySession.delete(targetKey);
      this.decisionCount = Math.max(0, this.decisionCount - 1);
      if (bySession.size === 0) {
        this.decisions.delete(id);
      }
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
    for (const [id, bySession] of this.decisions) {
      for (const [sk, decision] of bySession) {
        if (now - decision.ts > this.ttlMs) {
          bySession.delete(sk);
          this.decisionCount = Math.max(0, this.decisionCount - 1);
        }
      }
      if (bySession.size === 0) {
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
    if (this.decisionCount > this.maxEntries) {
      const flat: Array<{ id: string; sk: string; ts: number }> = [];
      for (const [id, bySession] of this.decisions) {
        for (const [sk, decision] of bySession) {
          flat.push({ id, sk, ts: decision.ts });
        }
      }
      flat.sort((a, b) => a.ts - b.ts);
      const excess = flat.length - this.maxEntries;
      for (let i = 0; i < excess; i++) {
        const { id, sk } = flat[i];
        const bySession = this.decisions.get(id);
        if (bySession?.delete(sk)) {
          this.decisionCount = Math.max(0, this.decisionCount - 1);
          if (bySession.size === 0) {
            this.decisions.delete(id);
          }
        }
      }
    }
  }

  clear(): void {
    this.sessions.clear();
    this.decisions.clear();
    this.decisionCount = 0;
  }

  getStats(): { sessions: number; pendingDecisions: number } {
    return {
      sessions: this.sessions.size,
      pendingDecisions: this.decisionCount,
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
