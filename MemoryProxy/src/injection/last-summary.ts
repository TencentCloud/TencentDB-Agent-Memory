import { createHash } from "node:crypto";
import type { HookResult } from "./observer.js";
import type { AgentContextMetadata } from "./types.js";

interface Scope {
  userId?: string;
  spaceId?: string;
  sessionKey?: string;
  agentSource: string;
}

function scopeKey(scope: Scope, session: Record<string, unknown> | undefined): string | undefined {
  const { userId, spaceId, sessionKey, agentSource } = scope;
  if (!userId || userId === "anonymous" || !sessionKey || !agentSource ||
      session?.user_id !== userId || (session.space_id && session.space_id !== spaceId) ||
      !session.session_id || !session.team_id || !session.agent_id) return;
  // Include the binding, even when a reset reuses the client conversation key.
  return createHash("sha256").update(JSON.stringify([
    spaceId ?? "", userId, agentSource, sessionKey, session.session_id,
    session.team_id, session.agent_id, session.task_id ?? "", session.created_at,
  ])).digest("hex");
}

interface Summary {
  completedAt: number;
  durationMs: number;
  failed: boolean;
  hooks: { id: string; blocks: number; ms: number; failed: boolean }[];
}

const TTL_MS = 10 * 60_000;
const LIMIT = 1000;
const recent = new Map<string, Summary>();

// Entries are ordered by completion time. Never retain metadata, blocks or error messages.
export function recordSummary(meta: AgentContextMetadata, durationMs: number, results?: HookResult[]): void {
  if (meta.readOnly) return;
  const key = scopeKey(meta, meta.custom?.session as Record<string, unknown> | undefined);
  if (!key) return;
  const completedAt = Date.now();
  recent.delete(key);
  for (const [oldest, summary] of recent) {
    if (recent.size < LIMIT && completedAt - summary.completedAt < TTL_MS) break;
    recent.delete(oldest);
  }
  recent.set(key, {
    completedAt, durationMs, failed: results === undefined,
    hooks: (results ?? []).map(hook => ({
      id: /^[a-zA-Z0-9._-]{1,80}$/.test(hook.hookId) ? hook.hookId : "custom",
      blocks: hook.blockCount, ms: hook.durationMs, failed: hook.error !== undefined,
    })),
  });
}

export function lastSummary(scope: Scope, session: Record<string, unknown>): Summary | undefined {
  const key = scopeKey(scope, session);
  if (!key) return;
  const summary = recent.get(key);
  if (summary && Date.now() - summary.completedAt >= TTL_MS) {
    recent.delete(key);
    return;
  }
  return summary;
}
