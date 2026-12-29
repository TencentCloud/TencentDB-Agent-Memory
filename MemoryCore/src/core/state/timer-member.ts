import type { TaskPayload } from "./types.js";

export interface PipelineTimerMemberContext {
  teamId?: string;
  agentId?: string;
}

export interface ParsedPipelineTimerMember extends PipelineTimerMemberContext {
  sessionId: string;
  timerType: string;
  taskType: TaskPayload["type"];
  priority: number;
}

const SCOPED_TIMER_PREFIX = "scope:";

/** Canonical tenant value used when a caller omits teamId/agentId. */
export const DEFAULT_PIPELINE_TENANT = "default";

/**
 * Normalize missing/empty tenant fields to the canonical default scope.
 *
 * Profile keys spell the default tenant `team:default|agent:default`, while
 * older state/timer call sites used `_` or omitted the fields. Every state
 * and timer path must agree on one spelling or a timer-triggered L2 misses
 * the cursor written by the worker and falls back to a full extraction.
 */
export function normalizePipelineTenant(
  teamId?: string,
  agentId?: string,
): { teamId: string; agentId: string } {
  return {
    teamId: teamId || DEFAULT_PIPELINE_TENANT,
    agentId: agentId || DEFAULT_PIPELINE_TENANT,
  };
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function classifyTimerType(timerType: string): Pick<ParsedPipelineTimerMember, "taskType" | "priority"> {
  if (timerType.startsWith("L1")) return { taskType: "L1", priority: 0 };
  if (timerType.startsWith("L2")) return { taskType: "L2", priority: 1 };
  if (timerType.startsWith("L3")) return { taskType: "L3", priority: 2 };
  return { taskType: "flush", priority: 0 };
}

export function buildPipelineTimerMember(
  sessionId: string,
  timerType: string,
  ctx?: PipelineTimerMemberContext,
): string {
  const { teamId, agentId } = normalizePipelineTenant(ctx?.teamId, ctx?.agentId);
  return `${SCOPED_TIMER_PREFIX}team:${encodeURIComponent(teamId)}|agent:${encodeURIComponent(agentId)}|session:${encodeURIComponent(sessionId)}:${timerType}`;
}

/**
 * Legacy unscoped timer member (`{sessionId}:{timerType}`). Only used to clean
 * up timers left in Redis by older versions; new timers always use the scoped
 * member built above.
 */
export function legacyPipelineTimerMember(sessionId: string, timerType: string): string {
  return `${sessionId}:${timerType}`;
}

export function parseProfileSessionTenant(sessionId: string): PipelineTimerMemberContext | undefined {
  const m = sessionId.match(/^profile:team:([^|]+)\|agent:([^|]+)(?:\|session:.+)?$/);
  if (!m) return undefined;
  return { teamId: m[1], agentId: m[2] };
}

export function parsePipelineTimerMember(member: string): ParsedPipelineTimerMember {
  if (member.startsWith(SCOPED_TIMER_PREFIX)) {
    const lastColon = member.lastIndexOf(":");
    if (lastColon > SCOPED_TIMER_PREFIX.length) {
      const timerType = member.slice(lastColon + 1);
      const scope = member.slice(SCOPED_TIMER_PREFIX.length, lastColon);
      const values: Record<string, string> = {};
      for (const part of scope.split("|")) {
        const idx = part.indexOf(":");
        if (idx > 0) values[part.slice(0, idx)] = part.slice(idx + 1);
      }
      const sessionId = values.session ? safeDecodeURIComponent(values.session) : "";
      if (sessionId) {
        const classified = classifyTimerType(timerType);
        const tenant = normalizePipelineTenant(
          values.team ? safeDecodeURIComponent(values.team) : undefined,
          values.agent ? safeDecodeURIComponent(values.agent) : undefined,
        );
        return {
          sessionId,
          timerType,
          ...classified,
          ...tenant,
        };
      }
    }
  }

  const lastColon = member.lastIndexOf(":");
  if (lastColon <= 0) {
    const tenant = normalizePipelineTenant();
    return { sessionId: member, timerType: "L1_idle", taskType: "L1", priority: 0, ...tenant };
  }

  const sessionId = member.slice(0, lastColon);
  const timerType = member.slice(lastColon + 1);
  const classified = classifyTimerType(timerType);
  const rawTenant = parseProfileSessionTenant(sessionId);
  const tenant = normalizePipelineTenant(rawTenant?.teamId, rawTenant?.agentId);
  return { sessionId, timerType, ...classified, ...tenant };
}
