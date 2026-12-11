import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import { errorEnvelope, successEnvelope } from "./v2-router.js";

const binding = z.object({
  session_id: z.string().regex(/^agy-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
  team_id: z.string().min(1), agent_id: z.string().min(1), user_id: z.string().min(1),
  task_id: z.string().min(1).optional(),
});
const event = z.object({
  step: z.number().int().nonnegative(), fragment: z.number().int().nonnegative(),
  role: z.enum(["user", "assistant", "tool_pair"]),
  tool_name: z.string().min(1).max(128).optional(), result: z.string().max(8192).optional(), content: z.string().min(1).max(8192),
});
export type CaptureMessage = z.infer<typeof event>;
type Operation = "bind" | "append" | "status" | "check";
export const CAPTURE_LEASE_MS = 60_000;

function digest(fields: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export async function nativeCapture(operation: Operation, body: unknown, userKey: string, instanceId: string, requestId: string,
  metadata: MetadataService, append: (message: CaptureMessage) => Promise<string | Record<string, unknown>>, now = Date.now) {
  const parsed = binding.safeParse(body);
  if (!parsed.success) return errorEnvelope(400, "INVALID_BINDING", requestId);
  const input = event.safeParse((body as { event?: unknown }).event);
  if (operation === "append" && !input.success) return errorEnvelope(400, "INVALID_CAPTURE_EVENT", requestId);
  const channel = (body as {channel?: unknown}).channel ?? "chat";
  if (operation === "append" && input.success) {
    const pair = input.data.role === "tool_pair";
    if ((channel !== "chat" && channel !== "skill") || (pair && (channel !== "skill" || !input.data.tool_name || input.data.result === undefined))) {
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
  const state = metadata.nativeState;
  const key = digest(["antigravity", instanceId, user_id, session_id]);
  const target = JSON.stringify([team_id, agent_id, task_id ?? null]);
  let existing = await state.readNativeState(key);
  if (existing === null) {
    if (operation === "status" || operation === "check") return errorEnvelope(404, "BINDING_NOT_FOUND", requestId);
    existing = await state.insertNativeState(key, target) ? target : await state.readNativeState(key);
  }
  if (existing !== target) {
    return errorEnvelope(409, "BINDING_CONFLICT", requestId);
  }
  if (operation === "bind" || operation === "check") return successEnvelope({
    session_id, team_id, agent_id, task_id, protocol_version: 1,
    capabilities: ["context", "capture/append", "assets/query", "skill/flush"],
  }, requestId);
  if (operation === "status") {
    const pos = event.pick({ step: true, fragment: true }).safeParse((body as { event?: unknown }).event);
    if (!pos.success) return errorEnvelope(400, "INVALID_EVENT_POSITION", requestId);
    const stored = await state.readNativeState(digest(["chat", key, pos.data.step, pos.data.fragment]));
    if (!stored) return successEnvelope({ status: "missing" }, requestId);
    const row = JSON.parse(stored);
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
      const previous = JSON.parse(raw);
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
      if (previous.status !== "in_progress" || !Number.isFinite(previous.expires_at)) {
        return errorEnvelope(503, "INVALID_RECEIPT_STATE", requestId);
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
  if (!await state.replaceNativeState(receipt, claim, committed)) {
    return errorEnvelope(409, "LEASE_LOST", requestId, { retryable: true });
  }
  return successEnvelope({ receipt, event_id: eventId, channel, result, record_id, duplicate: false, replay: false }, requestId);
}
