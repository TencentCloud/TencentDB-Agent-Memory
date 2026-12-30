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

function findLatestUserAnchor(messages: unknown[]): { index: number; content: string } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown>;
    if (msg?.role !== "user") continue;
    // 只取真实 user_query，避免把 harness 上下文写进 L0
    const content = extractUserQueryText(extractContentText(msg.content));
    if (content.trim()) return { index: i, content };
  }
  return null;
}

export function extractLatestUserMessage(messages: unknown[]): TdaiMessage | null {
  const anchor = findLatestUserAnchor(messages);
  return anchor ? { role: "user", content: anchor.content } : null;
}

/**
 * Fingerprint of the human turn that owns the latest user message in a Chat
 * Completions / Anthropic `messages` array. It hashes everything before the
 * anchor message plus the extracted query text, so:
 *   - a turn's tool-loop requests (which only append assistant / tool_result
 *     messages after the anchor) keep the same fingerprint;
 *   - a later turn with identical text ("ok", "继续") has a longer history
 *     before its anchor and gets a different fingerprint, even when the
 *     message starts with `<system-reminder>` and turn counters stay flat.
 * Callers must build it from the client's original messages, before prompt
 * injection adds proxy-owned messages.
 */
export function buildChatUserTurnKey(messages: unknown[]): string | undefined {
  const anchor = findLatestUserAnchor(messages);
  if (!anchor) return undefined;
  return buildUserTurnKey(messages.slice(0, anchor.index), anchor.content);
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
/** Soft threshold: expired entries are swept once the map reaches this size. */
const USER_DEDUPE_PRUNE_THRESHOLD_PARTITIONS = 1000;
const USER_DEDUPE_PARTITION_PRUNE_INTERVAL_MS = 60 * 1000;
let lastPartitionPruneAt = Number.NEGATIVE_INFINITY;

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

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableSerialize).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((key) => obj[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableSerialize(obj[key])}`).join(",")}}`;
}

/**
 * Hash a human turn from the history before its user message plus the query
 * text written to L0. Unlike turnSeq this cannot stay flat for wrapped
 * prompts, flip after L1 recall injection, or be 0 for Responses inputs whose
 * user items are untyped: a tool-loop continuation appends messages after the
 * anchor and keeps the same key, while a new turn always extends the history
 * before its anchor even when the text repeats.
 */
export function buildUserTurnKey(historyBeforeUser: unknown[], userContent: string, turnScope?: string): string {
  const hash = createHash("sha256")
    .update(stableSerialize(historyBeforeUser))
    .update("\u0000")
    .update(userContent);
  if (turnScope) hash.update("\u0000").update(turnScope);
  return hash.digest("hex");
}

/**
 * Whether an item can be part of an incremental Responses request around the
 * new user message: fixed context (developer / system instructions, reasoning
 * items) rather than prior dialog turns or tool-loop items.
 */
function isFixedResponsesContextItem(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const record = item as Record<string, unknown>;
  const role = typeof record.role === "string" ? record.role : "";
  if (role === "developer" || role === "system") return true;
  const type = typeof record.type === "string" ? record.type : "";
  return type === "reasoning" || type === "developer" || type === "system";
}

/**
 * Whether everything before the anchor is fixed context (developer / system /
 * reasoning) rather than earlier dialog turns. An incremental session keeps
 * this shape during its tool loop even though function_call /
 * function_call_output items are appended after the anchor.
 */
function isIncrementalResponsesHistory(input: unknown[], anchorIndex: number): boolean {
  for (let i = 0; i < anchorIndex; i++) {
    if (!isFixedResponsesContextItem(input[i])) return false;
  }
  return true;
}

/**
 * Upstream Responses ids mapped to the turn key of the request that produced
 * them. An incremental session's tool-loop request carries the response id of
 * the previous request as `previous_response_id` and appends function_call /
 * function_call_output items after the anchor, so it no longer looks
 * incremental-shaped. Looking the id up keeps the whole turn on the first
 * request's key instead of writing the user message a second time.
 */
const RESPONSES_TURN_KEY_TTL_MS = 10 * 60 * 1000;
/** Soft threshold: expired entries are swept once the map reaches this size. */
const RESPONSES_TURN_KEY_PRUNE_THRESHOLD_ENTRIES = 1000;
const RESPONSES_TURN_KEY_PRUNE_INTERVAL_MS = 60 * 1000;
let lastResponsesTurnKeyPruneAt = Number.NEGATIVE_INFINITY;
const responsesTurnKeys = new Map<string, { turnKey: string; seenAt: number }>();

function pruneExpiredResponsesTurnKeys(now: number): void {
  // Entries are inserted in seenAt order (re-registering moves an entry to the
  // end), so sweep from the oldest and stop at the first live entry.
  for (const [key, entry] of responsesTurnKeys) {
    if (now - entry.seenAt < RESPONSES_TURN_KEY_TTL_MS) break;
    responsesTurnKeys.delete(key);
  }
}

function pruneExpiredResponsesTurnKeysIfNeeded(now: number): void {
  if (responsesTurnKeys.size < RESPONSES_TURN_KEY_PRUNE_THRESHOLD_ENTRIES) return;
  if (now - lastResponsesTurnKeyPruneAt < RESPONSES_TURN_KEY_PRUNE_INTERVAL_MS) return;
  lastResponsesTurnKeyPruneAt = now;
  pruneExpiredResponsesTurnKeys(now);
}

export function rememberResponsesTurnKey(
  responseId: unknown,
  turnKey: string | undefined,
  now = Date.now(),
): void {
  if (typeof responseId !== "string" || !turnKey) return;
  const id = responseId.trim();
  if (!id) return;
  pruneExpiredResponsesTurnKeysIfNeeded(now);
  // Delete before set so a refreshed entry moves to the end and the map stays
  // ordered by seenAt for the sweep above.
  responsesTurnKeys.delete(id);
  responsesTurnKeys.set(id, { turnKey, seenAt: now });
}

function lookupResponsesTurnKey(responseId: string, now = Date.now()): string | undefined {
  const entry = responsesTurnKeys.get(responseId);
  if (!entry) return undefined;
  if (now - entry.seenAt >= RESPONSES_TURN_KEY_TTL_MS) {
    responsesTurnKeys.delete(responseId);
    return undefined;
  }
  return entry.turnKey;
}

// Every Responses tool call / result item a tool loop can append after the
// anchor. Codex in particular uses `custom_tool_call` / `custom_tool_call_output`
// (apply_patch) and `local_shell_call` / `local_shell_call_output`, not just
// `function_call` / `function_call_output`; built-in tools (web search, file
// search, code interpreter, computer use, image generation, MCP) follow the
// same call/output naming.
const RESPONSES_TOOL_LOOP_ITEM_TYPES = new Set([
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
  "local_shell_call",
  "local_shell_call_output",
  "computer_call",
  "computer_call_output",
  "web_search_call",
  "file_search_call",
  "code_interpreter_call",
  "image_generation_call",
  "mcp_call",
  "mcp_list_tools",
  "mcp_approval_request",
  "mcp_approval_response",
]);

/**
 * Whether an incremental Responses request carries tool-loop items (a tool
 * call and/or its output) after the anchor. Only those requests continue the
 * turn that produced `previous_response_id`: a new turn can also append
 * non-tool items (e.g. an `item_reference` to an earlier message) and must get
 * its own key.
 */
function hasResponsesToolLoopItems(input: unknown[], anchorIndex: number): boolean {
  for (let i = anchorIndex + 1; i < input.length; i++) {
    const item = input[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const type = (item as Record<string, unknown>).type;
    if (typeof type === "string" && RESPONSES_TOOL_LOOP_ITEM_TYPES.has(type)) return true;
  }
  return false;
}

/**
 * Fingerprint of the human turn that owns the latest user message in a
 * Responses API `input[]`. An incremental session (`previous_response_id`)
 * sends only the new items, so repeated text ("继续", "ok") would otherwise
 * reuse the previous turn's key; fold the previous response id into the key
 * for the first request of such a turn. A tool-loop continuation of the same
 * turn (function_call / function_call_output items appended after the anchor)
 * reuses the key registered for its `previous_response_id` (see
 * rememberResponsesTurnKey). Full-history requests keep using the history
 * alone so a turn's tool-loop requests stay stable even when they carry a new
 * previous_response_id and the history before the anchor does not grow.
 */
export function buildResponsesUserTurnKey(
  input: unknown[],
  anchor: { index: number; text: string },
  previousResponseId?: unknown,
): string {
  const historyBeforeUser = input.slice(0, anchor.index);
  const previous = typeof previousResponseId === "string" ? previousResponseId.trim() : "";
  if (previous && isIncrementalResponsesHistory(input, anchor.index)) {
    if (hasResponsesToolLoopItems(input, anchor.index)) {
      const registered = lookupResponsesTurnKey(previous);
      if (registered) return registered;
      return buildUserTurnKey(historyBeforeUser, anchor.text);
    }
    return buildUserTurnKey(historyBeforeUser, anchor.text, `previous_response_id:${previous}`);
  }
  return buildUserTurnKey(historyBeforeUser, anchor.text);
}

function pruneExpiredSlots(partition: UserDedupePartition, now: number): void {
  partition.hashes = partition.hashes.filter((slot) => now - slot.seenAt < USER_DEDUPE_TTL_MS);
}

function pruneExpiredPartitions(now: number): void {
  for (const [key, partition] of userDedupe) {
    pruneExpiredSlots(partition, now);
    if (partition.hashes.length === 0) userDedupe.delete(key);
  }
}

function pruneExpiredPartitionsIfNeeded(now: number): void {
  if (userDedupe.size < USER_DEDUPE_PRUNE_THRESHOLD_PARTITIONS) return;
  if (now - lastPartitionPruneAt < USER_DEDUPE_PARTITION_PRUNE_INTERVAL_MS) return;
  lastPartitionPruneAt = now;
  pruneExpiredPartitions(now);
}

/** Refresh the slot on a hit, including requests that write only assistant text. */
function touchRecentUserHash(partitionKey: string, hash: string, now: number): boolean {
  const partition = userDedupe.get(partitionKey);
  if (!partition) return false;
  const index = partition.hashes.findIndex(
    (slot) => slot.hash === hash && now - slot.seenAt < USER_DEDUPE_TTL_MS,
  );
  if (index === -1) return false;
  const [slot] = partition.hashes.splice(index, 1);
  slot.seenAt = now;
  partition.hashes.push(slot);
  return true;
}

function rememberUserHash(partitionKey: string, hash: string, now: number): void {
  let partition = userDedupe.get(partitionKey);
  if (!partition) {
    pruneExpiredPartitionsIfNeeded(now);
    partition = { hashes: [] };
    userDedupe.set(partitionKey, partition);
  }
  // Only expired entries are removed here. An unexpired slot may belong to a
  // tool loop that is still in progress, so capacity pressure must never
  // evict it; the TTL is what retires stale turns.
  pruneExpiredSlots(partition, now);
  const existingIndex = partition.hashes.findIndex((slot) => slot.hash === hash);
  if (existingIndex !== -1) {
    const [slot] = partition.hashes.splice(existingIndex, 1);
    slot.seenAt = now;
    partition.hashes.push(slot);
    return;
  }
  partition.hashes.push({ hash, seenAt: now });
}

/** Test hook: forget every dedupe window. */
export function resetUserDedupeForTest(): void {
  userDedupe.clear();
  userDedupeInFlight.clear();
  responsesTurnKeys.clear();
  lastPartitionPruneAt = Number.NEGATIVE_INFINITY;
  lastResponsesTurnKeyPruneAt = Number.NEGATIVE_INFINITY;
}

export interface RecordTdaiTurnOptions {
  /**
   * Set to false for single-request turns whose user message may legitimately
   * repeat within the window, such as a /mem command.
   */
  dedupeUser?: boolean;
  /**
   * Fingerprint of the human turn being recorded (see buildChatUserTurnKey /
   * buildUserTurnKey). Stable across a turn's tool-loop requests and distinct
   * for repeated text in a later turn. When omitted, dedupe falls back to the
   * user content hash alone.
   */
  turnKey?: string;
}

export async function recordTdaiTurn(
  client: TdaiClient,
  identity: TdaiIdentity | null,
  userMessage: TdaiMessage | null,
  assistantContent: string | null | undefined,
  options: RecordTdaiTurnOptions = {},
): Promise<void> {
  if (!identity || !userMessage) return;
  // Same-turn dedupe stays on even when the caller has no turnSeq (0 / missing
  // for Responses inputs): the turn fingerprint itself separates new turns.
  const dedupe = options.dedupeUser !== false;
  const contentHash = dedupe ? userContentHash(userMessage.content) : "";
  const partitionKey = dedupe ? userDedupePartitionKey(identity) : "";
  // The turn boundary keeps a repeated prompt such as "继续"/"ok" in a new
  // turn from being mistaken for a tool-loop duplicate of the previous turn.
  const entryKey = dedupe ? `${options.turnKey ?? contentHash}:${contentHash}` : "";
  const fullKey = dedupe ? `${partitionKey}\u0000${entryKey}` : "";

  let alreadyWritten = dedupe && touchRecentUserHash(partitionKey, entryKey, Date.now());
  let pendingWrite: Promise<boolean> | undefined;
  let resolvePending: ((ok: boolean) => void) | undefined;

  if (dedupe && !alreadyWritten) {
    // A concurrent request for the same turn waits for the owner's write
    // instead of passing the check and writing a second user entry.
    while (true) {
      const existing = userDedupeInFlight.get(fullKey);
      if (!existing) break;
      const ok = await existing.catch(() => false);
      if (ok || touchRecentUserHash(partitionKey, entryKey, Date.now())) {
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
