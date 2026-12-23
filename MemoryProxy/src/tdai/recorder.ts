import type { TdaiClient } from "./client.js";
import type { TdaiIdentity, TdaiMessage } from "./types.js";
import { createHash } from "node:crypto";
import { extractUserQueryText } from "../common/user-query-extractor.js";

/**
 * 从最后一条 user 消息中抽取「真正的用户提问」，写入 L0。
 *
 * 背景：CodeBuddy / Claude Code / DSH 等编码 agent 的 user 消息里除了真实问题，
 * 还塞了大量 harness 上下文（<additional_data>、current_time、<system_reminder>、
 * DSH 的 `Current runtime context.` 快照等）。如果把整条消息原样写进 L0，记忆
 * 会被这些噪声污染，而且每轮都不一样、检索价值极低。因此这里只保留真实提问。
 *
 * 抽取算法在 `common/user-query-extractor.ts` 内实现（tdai / mem-command /
 * codebuddy adapter 共用同一份，避免语义漂移）；本模块只负责"取最后一条
 * user message → 抽 query 文本 → 组装 TdaiMessage"这几步。
 */

// 保留 re-export，避免下游（含单测）import 路径变化引发一次性大改。
export { extractUserQueryText };

export function extractLatestUserMessage(messages: unknown[]): TdaiMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown>;
    if (msg?.role !== "user") continue;
    // 只取真实 user_query，避免把 harness 上下文写进 L0
    const content = extractUserQueryText(extractContentText(msg.content));
    if (content.trim()) return { role: "user", content };
  }
  return null;
}

/**
 * An agentic turn sends several upstream requests, one per tool call, and each
 * one derives the same "latest user message". Writing the user entry on every
 * request duplicates it in L0, so remember recently written user content per
 * (team, user, agent, session, task) partition and only write it once per
 * window. Sub-agents share a session, so a partition keeps several hashes
 * instead of a single one.
 */
const USER_DEDUPE_TTL_MS = 10 * 60 * 1000;
const USER_DEDUPE_MAX_HASHES = 8;
const USER_DEDUPE_MAX_PARTITIONS = 1000;

interface UserDedupePartition {
  hashes: { hash: string; seenAt: number }[];
}

const userDedupe = new Map<string, UserDedupePartition>();
/** Writes currently in flight, keyed by partition + turn + content hash. */
const userDedupeInFlight = new Map<string, Promise<boolean>>();

function userDedupePartitionKey(identity: TdaiIdentity): string {
  return [identity.teamId, identity.userId, identity.agentId, identity.sessionId, identity.taskId ?? ""].join("\u0000");
}

function userContentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function userDedupeEntryKey(turnSeq: number | undefined, contentHash: string): string {
  // The turn boundary keeps a repeated prompt such as "继续"/"ok" in a new
  // turn from being mistaken for a tool-loop duplicate of the previous turn.
  return `${turnSeq === undefined ? "" : String(turnSeq)}:${contentHash}`;
}

function hasRecentUserHash(partition: UserDedupePartition | undefined, hash: string, now: number): boolean {
  if (!partition) return false;
  return partition.hashes.some((slot) => slot.hash === hash && now - slot.seenAt < USER_DEDUPE_TTL_MS);
}

function rememberUserHash(partitionKey: string, hash: string, now: number): void {
  let partition = userDedupe.get(partitionKey);
  if (!partition) {
    if (userDedupe.size >= USER_DEDUPE_MAX_PARTITIONS) {
      for (const [key, candidate] of userDedupe) {
        if (candidate.hashes.every((slot) => now - slot.seenAt >= USER_DEDUPE_TTL_MS)) {
          userDedupe.delete(key);
        }
      }
      if (userDedupe.size >= USER_DEDUPE_MAX_PARTITIONS) {
        const oldestKey = userDedupe.keys().next().value;
        if (oldestKey !== undefined) userDedupe.delete(oldestKey);
      }
    }
    partition = { hashes: [] };
    userDedupe.set(partitionKey, partition);
  }
  partition.hashes = partition.hashes.filter((slot) => now - slot.seenAt < USER_DEDUPE_TTL_MS);
  const existing = partition.hashes.find((slot) => slot.hash === hash);
  if (existing) {
    existing.seenAt = now;
    return;
  }
  if (partition.hashes.length >= USER_DEDUPE_MAX_HASHES) {
    partition.hashes.shift();
  }
  partition.hashes.push({ hash, seenAt: now });
}

/** Test hook: forget every dedupe window. */
export function resetUserDedupeForTest(): void {
  userDedupe.clear();
  userDedupeInFlight.clear();
}

export interface RecordTdaiTurnOptions {
  /**
   * Set to false for single-request turns whose user message may legitimately
   * repeat within the window, such as a /mem command.
   */
  dedupeUser?: boolean;
  /**
   * Session turn sequence (stable across a turn's tool-loop requests, changes
   * on the next human turn). Keeps identical user text in a new turn distinct.
   */
  turnSeq?: number;
}

export async function recordTdaiTurn(
  client: TdaiClient,
  identity: TdaiIdentity | null,
  userMessage: TdaiMessage | null,
  assistantContent: string | null | undefined,
  options: RecordTdaiTurnOptions = {},
): Promise<void> {
  if (!identity || !userMessage) return;
  // A missing or non-positive turnSeq means the caller could not identify the
  // turn boundary (for example prompts whose first human turn is counted as 0).
  // Deduping there would suppress legitimate repeated prompts across turns, so
  // skip user dedupe and always write the user entry.
  const hasTurnBoundary = typeof options.turnSeq === "number" && Number.isFinite(options.turnSeq) && options.turnSeq > 0;
  const dedupe = options.dedupeUser !== false && hasTurnBoundary;
  const partitionKey = dedupe ? userDedupePartitionKey(identity) : "";
  const entryKey = dedupe
    ? userDedupeEntryKey(options.turnSeq, userContentHash(userMessage.content))
    : "";
  const fullKey = dedupe ? `${partitionKey}\u0000${entryKey}` : "";

  let alreadyWritten = dedupe && hasRecentUserHash(userDedupe.get(partitionKey), entryKey, Date.now());
  let pendingWrite: Promise<boolean> | undefined;
  let resolvePending: ((ok: boolean) => void) | undefined;

  if (dedupe && !alreadyWritten) {
    // A concurrent request for the same turn waits for the owner's write
    // instead of passing the check and writing a second user entry.
    while (true) {
      const existing = userDedupeInFlight.get(fullKey);
      if (!existing) break;
      const ok = await existing.catch(() => false);
      if (ok || hasRecentUserHash(userDedupe.get(partitionKey), entryKey, Date.now())) {
        alreadyWritten = true;
        break;
      }
    }
    if (!alreadyWritten) {
      pendingWrite = new Promise<boolean>((resolve) => { resolvePending = resolve; });
      userDedupeInFlight.set(fullKey, pendingWrite);
    }
  }

  const messages: TdaiMessage[] = [];
  if (!alreadyWritten) messages.push(userMessage);
  if (assistantContent?.trim()) {
    messages.push({ role: "assistant", content: assistantContent });
  }
  // A duplicate user entry with no assistant content would write nothing.
  if (messages.length === 0) return;

  try {
    await client.addConversation(identity, messages);
  } catch (err) {
    if (pendingWrite) {
      if (userDedupeInFlight.get(fullKey) === pendingWrite) userDedupeInFlight.delete(fullKey);
      resolvePending?.(false);
    }
    throw err;
  }
  // Register only after the write succeeded: a failed write must be retried
  // with its user entry, not suppressed as already written.
  if (dedupe) rememberUserHash(partitionKey, entryKey, Date.now());
  if (pendingWrite) {
    if (userDedupeInFlight.get(fullKey) === pendingWrite) userDedupeInFlight.delete(fullKey);
    resolvePending?.(true);
  }
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (!part || typeof part !== "object" || Array.isArray(part)) return "";
      const p = part as Record<string, unknown>;
      if (p.type !== "text" && p.type !== "input_text") return "";
      return typeof p.text === "string" ? p.text : "";
    }).filter(Boolean).join("\n");
  }
  return "";
}
