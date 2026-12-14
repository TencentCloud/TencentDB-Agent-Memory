import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { MetadataError, type MetadataService } from "../metadata/service/metadata-service.js";
import { errorEnvelope, successEnvelope } from "./v2-router.js";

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
type Operation = "probe" | "bind" | "append" | "status" | "check";
export const CAPTURE_LEASE_MS = 60_000;

// A replay horizon must be an explicit deployment choice. Never expire a
// binding, an active lease, or a receipt written before retention was enabled.
function receiptExpiry(now: number): number | undefined {
  const days = Number(process.env.TDAI_NATIVE_RECEIPT_RETENTION_DAYS);
  const expiry = now + days * 86_400_000;
  return Number.isSafeInteger(days) && days > 0 && Number.isFinite(new Date(expiry).getTime()) ? expiry : undefined;
}

function digest(fields: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

// Neither diagnostics nor retries may report a damaged receipt as confirmed.
function readReceipt(raw: string, channel: unknown) {
  let row;
  try { row = JSON.parse(raw); } catch { return null; }
  if (typeof row?.fingerprint !== "string") return null;
  if (row.status === "confirmed" || row.status === "committed") {
    if (channel === "chat") {
      if (typeof row.record_id !== "string" || !row.record_id) return null;
      // Older Chat Memory receipts only stored record_id, including the first leased format.
      row.result ??= row.record_id;
    } else if (!row.result || typeof row.result !== "object" || Array.isArray(row.result)) return null;
  } else if (row.status === "in_progress") {
    if (!Number.isFinite(row.expires_at)) return null;
  } else if (row.status !== "writing" && row.status !== "uncertain") return null;
  return row;
}

export async function nativeCapture(operation: Operation, body: unknown, userKey: string, instanceId: string, requestId: string,
  metadata: MetadataService, append: (message: CaptureMessage) => Promise<string | Record<string, unknown>>, now = Date.now) {
  const parsed = (operation === "probe" ? probe : binding).safeParse(body);
  if (!parsed.success) return errorEnvelope(400, "INVALID_BINDING", requestId);
  const input = event.safeParse((body as { event?: unknown }).event);
  if (operation === "append" && !input.success) return errorEnvelope(400, "INVALID_CAPTURE_EVENT", requestId);
  const { channel = "chat" } = body as { channel?: unknown };
  if ((operation === "append" || operation === "status") && channel !== "chat" && channel !== "skill") {
    return errorEnvelope(400, "INVALID_CAPTURE_CHANNEL_OR_PAIR", requestId);
  }
  if (operation === "append" && input.success) {
    const pair = input.data.role === "tool_pair";
    if (pair && (channel !== "skill" || !input.data.tool_name || input.data.result === undefined)) {
      return errorEnvelope(400, "INVALID_CAPTURE_CHANNEL_OR_PAIR", requestId);
    }
  }
  const { user_id, team_id, agent_id, session_id, task_id } = parsed.data;
  const eventId = input.success ? [session_id, input.data.step, input.data.fragment].join(":") : undefined;
  const suppliedId = (body as { event_id?: unknown }).event_id;
  if (operation === "append" && suppliedId !== undefined && suppliedId !== eventId) {
    return errorEnvelope(400, "INVALID_EVENT_ID", requestId);
  }
  const caller = userKey && await metadata.verifyAuth(userKey);
  if (!caller || caller.user_id !== user_id || caller.status !== "active") return errorEnvelope(401, "INVALID_USER", requestId);
  if (!await metadata.canCaptureNativeSession(user_id, team_id, agent_id, task_id)) {
    return errorEnvelope(403, "TARGET_NOT_WRITABLE", requestId);
  }
  const describe = () => successEnvelope({
    session_id, team_id, agent_id, task_id, protocol_version: 1,
    capabilities: ["binding/check", "context", "capture/append", "assets/query", "skill/flush"],
  }, requestId);
  // Stateless checks and MCP reads still verify both the caller and target.
  // A supplied session must match an existing binding, even for diagnostics.
  if (operation === "probe" && session_id === undefined) return describe();
  const state = metadata.nativeState;
  const key = digest(["antigravity", instanceId, user_id, session_id]);
  const target = JSON.stringify([team_id, agent_id, task_id ?? null]);
  let existing = await state.readNativeState(key);
  if (existing === null) {
    if (operation === "status" || operation === "check" || operation === "probe") return errorEnvelope(404, "BINDING_NOT_FOUND", requestId);
    existing = await state.insertNativeState(key, target) ? target : await state.readNativeState(key);
  }
  if (existing !== target) {
    return errorEnvelope(409, "BINDING_CONFLICT", requestId);
  }
  if (operation === "bind" || operation === "check" || operation === "probe") return describe();
  if (operation === "status") {
    const pos = event.pick({ step: true, fragment: true }).safeParse((body as { event?: unknown }).event);
    if (!pos.success) return errorEnvelope(400, "INVALID_EVENT_POSITION", requestId);
    const stored = await state.readNativeState(digest([channel, key, pos.data.step, pos.data.fragment]));
    if (stored === null) return successEnvelope({ status: "missing" }, requestId);
    const row = readReceipt(stored, channel);
    if (!row) return errorEnvelope(503, "INVALID_RECEIPT_STATE", requestId);
    // Keep the original diagnostic endpoint compatible with existing clients.
    const status = row.status === "committed" ? "confirmed" : row.status;
    const record_id = row.record_id;
    return successEnvelope({ status, record_id }, requestId);
  }
  if (!input.success) return errorEnvelope(400, "INVALID_CAPTURE_EVENT", requestId);
  const msg = input.data;
  const receipt = digest([channel, key, msg.step, msg.fragment]);
  const fingerprint = digest(msg.role === "tool_pair" ? [msg.role, msg.tool_name, msg.content, msg.result] : [msg.role, msg.content]);
  const claim = JSON.stringify({ fingerprint, status: "in_progress", owner: randomUUID(), expires_at: now() + CAPTURE_LEASE_MS });
  const busy = (expires: number) => errorEnvelope(409, "IN_PROGRESS", requestId, {
    retryable: true, retry_after_ms: Math.max(1, expires - now()),
  });
  if (!await state.insertNativeState(receipt, claim)) {
    for (;;) {
      const raw = await state.readNativeState(receipt);
      if (raw === null) return errorEnvelope(503, "RECEIPT_UNAVAILABLE", requestId);
      const previous = readReceipt(raw, channel);
      if (!previous) return errorEnvelope(503, "INVALID_RECEIPT_STATE", requestId);
      if (fingerprint !== previous.fingerprint) return errorEnvelope(409, "EVENT_CONFLICT", requestId);
      if (previous.status === "confirmed" || previous.status === "committed") {
        if (previous.status === "confirmed") {
          await state.replaceNativeState(receipt, raw, JSON.stringify({ ...previous, status: "committed" }));
        }
        return successEnvelope({ receipt, event_id: eventId, channel, result: previous.result, record_id: previous.record_id, duplicate: true, replay: true }, requestId);
      }
      if (previous.status === "writing" || previous.status === "uncertain") {
        // Give outstanding pre-upgrade requests a full lease before allowing takeover.
        const expires = now() + CAPTURE_LEASE_MS;
        if (await state.replaceNativeState(receipt, raw, JSON.stringify({ fingerprint, status: "in_progress", expires_at: expires }))) {
          return busy(expires);
        }
        continue;
      }
      if (previous.expires_at > now()) return busy(previous.expires_at);
      if (await state.replaceNativeState(receipt, raw, claim)) break;
    }
  }
  let result: string | Record<string, unknown>;
  try {
    result = await append(msg);
  } catch {
    return errorEnvelope(503, "CAPTURE_UNCONFIRMED", requestId, { retryable: true });
  }
  const record_id = typeof result === "string" ? result : undefined;
  const committed = JSON.stringify({ fingerprint, status: "committed", record_id, result });
  if (!await state.replaceNativeState(receipt, claim, committed, receiptExpiry(now()))) {
    return errorEnvelope(409, "LEASE_LOST", requestId, { retryable: true });
  }
  return successEnvelope({ receipt, event_id: eventId, channel, result, record_id, duplicate: false, replay: false }, requestId);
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
