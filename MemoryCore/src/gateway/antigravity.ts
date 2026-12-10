import { createHash } from "node:crypto";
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
  role: z.enum(["user", "assistant"]), content: z.string().min(1).max(8192),
});
export type CaptureMessage = z.infer<typeof event>;
type Operation = "bind" | "append" | "status";

function digest(fields: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export async function nativeCapture(operation: Operation, body: unknown, userKey: string, instanceId: string, requestId: string,
  metadata: MetadataService, append: (message: CaptureMessage) => Promise<string>) {
  const parsed = binding.safeParse(body);
  if (!parsed.success) return errorEnvelope(400, "INVALID_BINDING", requestId);
  const input = event.safeParse((body as { event?: unknown }).event);
  if (operation === "append" && !input.success) return errorEnvelope(400, "INVALID_CAPTURE_EVENT", requestId);
  const { user_id, team_id, agent_id, session_id, task_id } = parsed.data;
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
    if (operation === "status") return errorEnvelope(404, "BINDING_NOT_FOUND", requestId);
    existing = await state.insertNativeState(key, target) ? target : await state.readNativeState(key);
  }
  if (existing !== target) {
    return errorEnvelope(409, "BINDING_CONFLICT", requestId);
  }
  if (operation === "bind") return successEnvelope({ session_id, team_id, agent_id, task_id }, requestId);
  if (operation === "status") {
    const pos = event.pick({ step: true, fragment: true }).safeParse((body as { event?: unknown }).event);
    if (!pos.success) return errorEnvelope(400, "INVALID_EVENT_POSITION", requestId);
    const stored = await state.readNativeState(digest(["chat", key, pos.data.step, pos.data.fragment]));
    if (!stored) return successEnvelope({ status: "missing" }, requestId);
    const { status, record_id } = JSON.parse(stored);
    return successEnvelope({ status, record_id }, requestId);
  }
  if (!input.success) return errorEnvelope(400, "INVALID_CAPTURE_EVENT", requestId);
  const msg = input.data;
  const receipt = digest(["chat", key, msg.step, msg.fragment]);
  const fingerprint = digest([msg.role, msg.content]);
  const writing = JSON.stringify({ fingerprint, status: "writing" });
  if (!await state.insertNativeState(receipt, writing)) {
    const previous = JSON.parse((await state.readNativeState(receipt))!);
    if (fingerprint !== previous.fingerprint) return errorEnvelope(409, "EVENT_CONFLICT", requestId);
    if (previous.status !== "confirmed") return errorEnvelope(409, "CAPTURE_UNCONFIRMED", requestId);
    return successEnvelope({ receipt, record_id: previous.record_id, replay: true }, requestId);
  }

  // A timed-out write may already have committed. Preserve the claim across restarts.
  let record_id: string;
  try {
    record_id = await append(msg);
  } catch {
    await state.replaceNativeState(receipt, writing, JSON.stringify({ fingerprint, status: "uncertain" }));
    return errorEnvelope(503, "CAPTURE_UNCONFIRMED", requestId);
  }
  const confirmed = JSON.stringify({ fingerprint, status: "confirmed", record_id });
  if (!await state.replaceNativeState(receipt, writing, confirmed)) throw new Error("Cannot confirm native capture");
  return successEnvelope({ receipt, record_id, replay: false }, requestId);
}
