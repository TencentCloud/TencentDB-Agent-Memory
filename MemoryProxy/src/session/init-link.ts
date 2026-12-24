/**
 * Session-init web-link token store, URL/notice helpers, and response builder.
 *
 * Used by headless agents (dsh without `ask_user_question`, Hermes without
 * `clarify`) when `sessionInit.initLink.hubOrigin` is configured and no
 * automatic binding (recovery / user default / header preset) succeeded.
 *
 * Token lifecycle: pending -> processing (claim) -> consumed (complete).
 * One-shot: once consumed, subsequent GET/POST requests receive `consumed`
 * until the token expires or is evicted under memory pressure.
 *
 * Deployment note: tokens live in proxy process memory, so browser requests
 * must reach the same pod that minted the token (single pod or sticky-session
 * routing); a pod restart drops outstanding tokens.
 */

import { randomBytes } from "node:crypto";
import type { ProxyConfig } from "../types.js";
import { buildMemResponse, type BuildResponseOptions } from "../mem-command/response-builder.js";

const MAX_PENDING_TOKENS = 100;
const PROCESSING_LEASE_MS = 60_000;
const MAX_TTL_MINUTES = 60;

export const DEFAULT_TTL_MINUTES = 10;

export type InitLinkPurpose = "init" | "rebind";
export type InitLinkTokenStatus = "pending" | "processing" | "consumed";

export interface InitLinkToken {
  token: string;
  identityKey: string;
  compositeKey: string;
  sessionId: string;
  agentSource: string;
  userId: string;
  userKey: string;
  spaceId?: string;
  purpose: InitLinkPurpose;
  createdAt: number;
  expiresAt: number;
  status: InitLinkTokenStatus;
  claimId?: string;
  processingUntil?: number;
}

export interface CreateInitLinkTokenParams {
  compositeKey: string;
  sessionId: string;
  agentSource: string;
  userId: string;
  userKey: string;
  spaceId?: string;
  purpose: InitLinkPurpose;
  ttlMinutes?: number;
}

export type InitLinkFailureReason =
  | "not_found"
  | "expired"
  | "consumed"
  | "processing"
  | "claim_mismatch";

export type InitLinkValidateResult =
  | { ok: true; record: InitLinkToken }
  | { ok: false; reason: Exclude<InitLinkFailureReason, "claim_mismatch"> };

export type InitLinkClaimResult =
  | { ok: true; record: InitLinkToken; claimId: string }
  | { ok: false; reason: Exclude<InitLinkFailureReason, "claim_mismatch"> };

export type InitLinkMutationResult =
  | { ok: true; record: InitLinkToken }
  | { ok: false; reason: InitLinkFailureReason };

const tokenStore = new Map<string, InitLinkToken>();
const identityIndex = new Map<string, string>();

function buildIdentityKey(params: CreateInitLinkTokenParams): string {
  return JSON.stringify([
    params.spaceId ?? "",
    params.userId,
    params.agentSource,
    params.sessionId,
    params.purpose,
  ]);
}

function removeIdentityIndex(record: InitLinkToken): void {
  if (identityIndex.get(record.identityKey) === record.token) {
    identityIndex.delete(record.identityKey);
  }
}

function refreshProcessingLease(record: InitLinkToken, now: number): void {
  if (
    record.status === "processing" &&
    record.processingUntil !== undefined &&
    record.processingUntil <= now
  ) {
    record.status = "pending";
    delete record.claimId;
    delete record.processingUntil;
  }
}

function resolveTtlMinutes(raw?: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? Math.min(raw, MAX_TTL_MINUTES)
    : DEFAULT_TTL_MINUTES;
}

function sweepExpired(now: number): void {
  for (const [token, record] of tokenStore) {
    refreshProcessingLease(record, now);
    if (record.expiresAt <= now) {
      removeIdentityIndex(record);
      tokenStore.delete(token);
    }
  }
}

function evictOldestWithStatus(status: InitLinkTokenStatus): boolean {
  let oldest: InitLinkToken | undefined;
  for (const record of tokenStore.values()) {
    if (record.status !== status) continue;
    if (!oldest || record.createdAt < oldest.createdAt) oldest = record;
  }
  if (!oldest) return false;
  removeIdentityIndex(oldest);
  tokenStore.delete(oldest.token);
  return true;
}

function evictIfNeeded(now: number): void {
  sweepExpired(now);
  while (tokenStore.size >= MAX_PENDING_TOKENS) {
    // Reclaim consumed entries first so active pending tokens survive pressure.
    if (evictOldestWithStatus("consumed")) continue;
    if (evictOldestWithStatus("pending")) continue;
    throw new Error("init-link token store is full");
  }
}

export function createOrReusePendingToken(
  params: CreateInitLinkTokenParams,
): { record: InitLinkToken; created: boolean } {
  const now = Date.now();
  const identityKey = buildIdentityKey(params);
  const existingToken = identityIndex.get(identityKey);
  if (existingToken) {
    const existing = tokenStore.get(existingToken);
    if (existing) {
      refreshProcessingLease(existing, now);
      if (
        existing.expiresAt > now &&
        (existing.status === "pending" || existing.status === "processing")
      ) {
        // Keep userKey fresh across turns in case the caller rotated its key.
        if (existing.status === "pending") {
          existing.userKey = params.userKey;
        }
        return { record: existing, created: false };
      }
      removeIdentityIndex(existing);
    } else {
      identityIndex.delete(identityKey);
    }
  }

  evictIfNeeded(now);
  const ttlMinutes = resolveTtlMinutes(params.ttlMinutes);
  const record: InitLinkToken = {
    token: randomBytes(32).toString("hex"),
    identityKey,
    compositeKey: params.compositeKey,
    sessionId: params.sessionId,
    agentSource: params.agentSource,
    userId: params.userId,
    userKey: params.userKey,
    spaceId: params.spaceId,
    purpose: params.purpose,
    createdAt: now,
    expiresAt: now + ttlMinutes * 60_000,
    status: "pending",
  };
  tokenStore.set(record.token, record);
  identityIndex.set(identityKey, record.token);
  return { record, created: true };
}

export function validateInitLinkToken(token: string): InitLinkValidateResult {
  if (!token) return { ok: false, reason: "not_found" };
  const record = tokenStore.get(token);
  if (!record) return { ok: false, reason: "not_found" };
  const now = Date.now();
  refreshProcessingLease(record, now);
  if (record.status === "consumed") {
    return { ok: false, reason: "consumed" };
  }
  if (record.expiresAt <= now) {
    removeIdentityIndex(record);
    return { ok: false, reason: "expired" };
  }
  if (record.status === "processing") {
    return { ok: false, reason: "processing" };
  }
  return { ok: true, record };
}

export function claimInitLinkToken(token: string): InitLinkClaimResult {
  const validated = validateInitLinkToken(token);
  if (!validated.ok) return validated;
  const claimId = randomBytes(16).toString("hex");
  validated.record.status = "processing";
  validated.record.claimId = claimId;
  validated.record.processingUntil = Date.now() + PROCESSING_LEASE_MS;
  return { ok: true, record: validated.record, claimId };
}

function finishClaim(
  token: string,
  claimId: string,
  nextStatus: "consumed" | "pending",
): InitLinkMutationResult {
  const record = tokenStore.get(token);
  if (!record) return { ok: false, reason: "not_found" };
  if (record.status === "consumed") return { ok: false, reason: "consumed" };
  if (record.status !== "processing" || record.claimId !== claimId) {
    return { ok: false, reason: "claim_mismatch" };
  }
  record.status = nextStatus;
  delete record.claimId;
  delete record.processingUntil;
  if (nextStatus === "consumed") removeIdentityIndex(record);
  return { ok: true, record };
}

export function completeInitLinkToken(
  token: string,
  claimId: string,
): InitLinkMutationResult {
  return finishClaim(token, claimId, "consumed");
}

export function releaseInitLinkToken(
  token: string,
  claimId: string,
): InitLinkMutationResult {
  return finishClaim(token, claimId, "pending");
}

/**
 * Remove outstanding tokens for a session (for example, an older init/rebind
 * link after binding succeeds). Pass `keepToken` to preserve the just-consumed
 * record so repeat visits accurately receive `consumed` instead of `not_found`.
 */
export function invalidateInitLinkTokensForSession(
  compositeKey: string,
  keepToken?: string,
): number {
  let removed = 0;
  for (const [token, record] of tokenStore) {
    if (record.compositeKey !== compositeKey) continue;
    if (keepToken && token === keepToken) continue;
    removeIdentityIndex(record);
    tokenStore.delete(token);
    removed++;
  }
  return removed;
}

export function buildInitLinkUrl(
  hubOrigin: string,
  proxyOrigin: string,
  token: string,
): string {
  const base = hubOrigin.replace(/\/$/, "");
  return `${base}/#/session-init?proxy=${encodeURIComponent(proxyOrigin)}&token=${encodeURIComponent(token)}`;
}

export function buildInitLinkNotice(
  url: string,
  purpose: InitLinkPurpose,
  ttlMinutes: number = DEFAULT_TTL_MINUTES,
  noticePrefix?: string,
): string {
  const ttl = resolveTtlMinutes(ttlMinutes);
  const prefix = noticePrefix ? `ℹ️ ${noticePrefix}\n\n` : "";
  if (purpose === "rebind") {
    return (
      `${prefix}⚠️ mem:session-reset：headless 模式无法弹出资产选择表单。` +
      `请打开以下链接重新选择团队资产（${ttl} 分钟内有效）：\n${url}`
    );
  }
  return (
    `${prefix}🔧 [TencentDB Agent Memory] 检测到新会话尚未绑定团队资产。` +
    `请打开以下链接完成会话初始化（选择 team/agent/task，${ttl} 分钟内有效）：\n${url}`
  );
}

export interface TryBuildInitLinkResponseInput {
  config: ProxyConfig;
  compositeKey: string;
  sessionId: string;
  agentSource: string;
  userId: string | null | undefined;
  userKey: string | null | undefined;
  spaceId?: string;
  purpose: InitLinkPurpose;
  /** Raw request URL used to derive proxyOrigin fallback when `initLink.proxyOrigin` is unset. */
  requestUrl?: string;
  protocol: BuildResponseOptions["protocol"];
  stream: boolean;
  thinking?: boolean;
  noticePrefix?: string;
}

/**
 * Mint (or reuse) an init-link token and wrap the link notice in a
 * protocol-compatible assistant response. Returns `null` when initLink is
 * disabled, identity fields are missing, or token minting fails — never throws.
 */
export function tryBuildInitLinkResponse(
  input: TryBuildInitLinkResponseInput,
): Response | null {
  const linkConfig = input.config.sessionInit?.initLink;
  if (!linkConfig?.hubOrigin || !input.userId || !input.userKey) return null;

  try {
    const proxyOrigin = (
      linkConfig.proxyOrigin ||
      (input.requestUrl ? new URL(input.requestUrl).origin : "")
    ).replace(/\/$/, "");
    if (!proxyOrigin) return null;

    const { record } = createOrReusePendingToken({
      compositeKey: input.compositeKey,
      sessionId: input.sessionId,
      agentSource: input.agentSource,
      userId: input.userId,
      userKey: input.userKey,
      spaceId: input.spaceId,
      purpose: input.purpose,
      ttlMinutes: linkConfig.ttlMinutes,
    });
    const link = buildInitLinkUrl(linkConfig.hubOrigin, proxyOrigin, record.token);
    const notice = buildInitLinkNotice(
      link,
      input.purpose,
      linkConfig.ttlMinutes,
      input.noticePrefix,
    );
    const reqPrefix = input.purpose === "rebind" ? "mem-reset-rebind" : "session-init-link";
    return buildMemResponse(notice, {
      protocol: input.protocol,
      stream: input.stream,
      requestId: `${reqPrefix}-${Date.now()}`,
      thinking: input.thinking,
    });
  } catch (err) {
    console.warn(
      `[init-link] ${input.purpose} token mint failed for session=${input.compositeKey}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

export function __resetInitLinkStoreForTests(): void {
  tokenStore.clear();
  identityIndex.clear();
}

export function __initLinkStoreSizeForTests(): number {
  return tokenStore.size;
}
