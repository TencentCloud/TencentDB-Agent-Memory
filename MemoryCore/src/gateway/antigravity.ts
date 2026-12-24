import { setTimeout as sleep } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { MetadataError, type MetadataService } from "../metadata/service/metadata-service.js";
import { errorEnvelope, successEnvelope } from "./v2-router.js";

const leaseMs = 15_000;
const binding = z.object({
  session_id: z.string().regex(/^agy-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
  team_id: z.string().min(1), agent_id: z.string().min(1), user_id: z.string().min(1),
  task_id: z.string().min(1).optional(),
});
const probe = binding.partial({ session_id: true });
const event = z.object({
  step: z.number().int().nonnegative(), fragment: z.number().int().nonnegative(),
  role: z.enum(["user", "assistant", "tool_pair"]),
  tool_name: z.string().min(1).max(128).optional(), result: z.string().max(8192).optional(), content: z.string().min(1).max(8192),
});
export type CaptureMessage = z.infer<typeof event>;
type Operation = "probe" | "bind" | "append" | "check";

export class NativeRejected extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

function digest(fields: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export async function nativeCapture(operation: Operation, body: unknown,
  instanceId: string, requestId: string, metadata: MetadataService,
  append: (message: CaptureMessage, receipt: string) => Promise<string | Record<string, unknown>>) {
  const parsed = (operation === "probe" ? probe : binding).safeParse(body);
  if (!parsed.success) return errorEnvelope(400, "INVALID_BINDING", requestId);
  const { user_id, team_id, agent_id, session_id, task_id } = parsed.data;
  const { channel = "chat", events, event: single, event_id } = body as Record<string, unknown>;
  const batch = events !== undefined;
  let messages: CaptureMessage[] = [];
  if (operation === "append") {
    if (batch && (single !== undefined || event_id !== undefined)) return errorEnvelope(400, "INVALID_CAPTURE_BATCH", requestId);
    const input = z.array(event).min(1).max(100).safeParse(batch ? events : [single]);
    if (!input.success) return errorEnvelope(400, "INVALID_CAPTURE_EVENT", requestId);
    messages = input.data;
    if ((channel !== "chat" && channel !== "skill") || messages.some(m =>
      m.role === "tool_pair" && (channel !== "skill" || !m.tool_name || m.result === undefined))) {
      return errorEnvelope(400, "INVALID_CAPTURE_CHANNEL_OR_PAIR", requestId);
    }
    if (event_id !== undefined && event_id !== [session_id, messages[0].step, messages[0].fragment].join(":")) {
      return errorEnvelope(400, "INVALID_EVENT_ID", requestId);
    }
  }
  if (!await metadata.canCaptureNativeSession(user_id, team_id, agent_id, task_id)) {
    return errorEnvelope(403, "TARGET_NOT_WRITABLE", requestId);
  }
  const describe = () => successEnvelope({
    user_id, session_id, team_id, agent_id, task_id, protocol_version: 1,
    capabilities: ["binding/check", "context", "capture/append", "capture/batch", "assets/query", "skill/flush"],
  }, requestId);
  if (operation === "probe" && session_id === undefined) return describe();
  const state = metadata.nativeState;
  if (!state) return errorEnvelope(503, "NATIVE_STORAGE_UNAVAILABLE", requestId);
  const key = digest(["antigravity", instanceId, user_id, session_id]);
  const target = JSON.stringify([team_id, agent_id, task_id ?? null]);
  let existing = await state.readNativeState(key);
  if (existing === null) {
    if (operation === "check" || operation === "probe") return errorEnvelope(404, "BINDING_NOT_FOUND", requestId);
    existing = await state.insertNativeState(key, target) ? target : await state.readNativeState(key);
  }
  if (existing !== target) return errorEnvelope(409, "BINDING_CONFLICT", requestId);
  if (operation !== "append") return describe();

  const capture = async (msg: CaptureMessage) => {
    const eventId = [session_id, msg.step, msg.fragment].join(":");
    const receipt = digest([channel, key, msg.step, msg.fragment]);
    const fingerprint = digest(msg.role === "tool_pair" ? [msg.role, msg.tool_name, msg.content, msg.result] : [msg.role, msg.content]);
    const invalid = () => errorEnvelope(503, "INVALID_RECEIPT_STATE", requestId);
    const conflict = () => errorEnvelope(409, "EVENT_CONFLICT", requestId);
    const valid = (value: unknown) => channel === "chat" ? typeof value === "string" && value.length > 0 :
      value !== null && typeof value === "object" && !Array.isArray(value);
    function reply(result: string | Record<string, unknown>, duplicate: boolean) {
      const record_id = typeof result === "string" ? result : undefined;
      return successEnvelope({ receipt, event_id: eventId, channel, result, record_id, duplicate, replay: duplicate }, requestId);
    }

    const busy = (ms: number) => errorEnvelope(409, "IN_PROGRESS", requestId, {
      retryable: true, retry_after_ms: Math.min(1000, Math.max(1, ms)),
    });
    const owner = randomUUID();
    const claim = (expires_at = Date.now() + leaseMs) => JSON.stringify({ fingerprint, owner, status: "writing", expires_at });
    let storageKey = receipt;
    let held: string;
    let fresh = false;
    try {
      // Claim before any business write, across processes and replicas. Give
      // short concurrent writes time to finish, then let the client retry.
      const until = Date.now() + 500;
      for (;;) {
        const raw = await state.readNativeState(storageKey);
        held = claim();
        if (raw === null) {
          fresh = await state.insertNativeState(storageKey, held);
          if (fresh) break;
        } else {
          let saved;
          try { saved = JSON.parse(raw); } catch { return invalid(); }
          if (typeof saved?.fingerprint !== "string") return invalid();
          if (saved.fingerprint !== fingerprint) return conflict();
          if (saved.status === "in_progress" && storageKey === receipt) {
            // The previous version stored successful retries separately.
            storageKey = "retry:" + receipt;
            continue;
          }
          if (saved.status !== "writing") {
            if (!valid(saved.result) || (saved.status !== undefined && (saved.status !== "committed" ||
                (channel === "chat" && saved.record_id !== saved.result)))) return invalid();
            return reply(saved.result, true);
          }
          if (!Number.isFinite(saved.expires_at) || !saved.owner) return invalid();
          if (saved.expires_at <= Date.now()) {
            if (await state.replaceNativeState(storageKey, raw, held)) break;
          } else if (Date.now() >= until) return busy(saved.expires_at - Date.now());
        }
        if (Date.now() >= until) return busy(100);
        await sleep(25);
      }

      // Serialize renewals with commit/release. A stale writer can never
      // replace another owner's receipt, even if its request finishes late.
      let renewal = Promise.resolve();
      let lost = false;
      const timer = setInterval(() => {
        renewal = renewal.then(async () => {
          if (lost) return;
          const next = claim();
          if (await state.replaceNativeState(storageKey, held, next)) held = next;
          else lost = true;
        }).catch(() => { lost = true; });
      }, leaseMs / 3);
      let result;
      try {
        try { result = await append(msg, receipt); }
        finally { clearInterval(timer); await renewal; }
      } catch (error) {
        if (error instanceof NativeRejected && !lost) {
          // A failed store response or a previous writer may have committed.
          // Keep the fingerprint but allow the same event to retry immediately.
          const retryable = error.code === 503;
          if (await state.replaceNativeState(storageKey, held, fresh && !retryable ? null : claim(0)))
            return errorEnvelope(error.code, error.message, requestId, { retryable });
        }
        // An unexpected reply (e.g. Skill 50001 or missing L0 accepted_ids)
        // may follow a successful write. Leave the lease intact so a retry
        // cannot re-enter the writer until the last renewal expires.
        throw error;
      }
      if (!valid(result)) return invalid();
      if (lost || !await state.replaceNativeState(storageKey, held, JSON.stringify({ fingerprint, result })))
        return busy(100);
      return reply(result, false);
    } catch {
      return errorEnvelope(503, "CAPTURE_UNCONFIRMED", requestId, { retryable: true });
    }
  };
  if (!batch) return capture(messages[0]);
  // Keep each single-event envelope, including the first failure and its
  // request_id. Outer success alone does not acknowledge the whole batch.
  const results = [];
  for (const msg of messages) {
    const result = await capture(msg);
    results.push(result);
    if (result.code !== 0) break;
  }
  return successEnvelope({ results }, requestId);
}

// An asset or its owner can disappear between any two metadata reads.
// Keep unexpected storage errors visible to the gateway error handler.
function missingNativeAsset(error: unknown): null {
  if (error instanceof MetadataError &&
      ["asset_not_found", "asset_type_mismatch", "agent_not_found"].includes(error.code)) return null;
  throw error;
}

export async function nativeVisibleAsset(metadata: MetadataService, agentId: string, assetId: string) {
  try {
    const asset = await metadata.getVisibleFixedAsset(agentId, assetId);
    return asset?.asset_id === assetId ? asset : null;
  } catch (error) {
    return missingNativeAsset(error);
  }
}

// A binding grants access to an asset, never to an arbitrary client-supplied
// source partition. Use the same checks for MCP and automatic recall.
export async function nativeMemorySource(
  metadata: MetadataService, agentId: string, teamId: string, assetId: string,
  visible?: Awaited<ReturnType<MetadataService["getVisibleFixedAsset"]>>,
) {
  const asset = visible ?? await nativeVisibleAsset(metadata, agentId, assetId);
  if (!asset || asset.asset_type !== "chat_memory" || asset.team_id !== teamId) return null;
  try {
    const [target] = await metadata.resolveChatMemoryTargets([asset.asset_id]);
    if (!target || target.team_id !== teamId || target.asset_id !== assetId) return null;
    const owner = await metadata.getAgentById(target.agent_id);
    if (!owner || owner.status !== "active" || owner.team_id !== teamId ||
        owner.owner_user_id !== asset.owner_user_id) return null;
    return { teamId, userId: owner.owner_user_id, agentId: owner.agent_id };
  } catch (error) {
    return missingNativeAsset(error);
  }
}
