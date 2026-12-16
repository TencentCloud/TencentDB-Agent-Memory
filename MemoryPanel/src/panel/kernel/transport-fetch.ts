/**
 * 记忆内核 v3 元数据 HTTP fetch（Panel 专用）。
 */
import { randomUUID } from 'node:crypto';
import type { Logger } from '../infra/logger.js';
import type { MetaEnvelope } from './envelope.js';
import { mapHttpStatusFromEnvelopeCode } from './envelope.js';
import { META_HEADER_REQUEST_ID, META_HEADER_SERVICE_ID, META_HEADER_USER_KEY } from './headers.js';

export { mapHttpStatusFromEnvelopeCode };

const SENSITIVE_KEYS = new Set([
  'password',
  'initial_password',
  'default_user_key',
  'user_key',
  'key_value',
  'granted_by_key',
  'owner_user_key',
  'creator_user_key',
  'authorization',
  'api_key',
  'token',
  'secret',
  'bearer',
]);
const MAX_LOG_FIELD_CHARS = 300;
const MAX_LOG_JSON_CHARS = 1200;

function maskSecret(value: string): string {
  if (!value) return '';
  if (value.length <= 8) return `${value}…`;
  return `${value.slice(0, 8)}…`;
}

function truncateString(value: string): string {
  if (value.length <= MAX_LOG_FIELD_CHARS) return value;
  return `${value.slice(0, MAX_LOG_FIELD_CHARS)}…[truncated ${value.length - MAX_LOG_FIELD_CHARS} chars]`;
}

function sanitizeMetaBody(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[max_depth]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return truncateString(value);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeMetaBody(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      out[key] = typeof raw === 'string' && raw.length > 0 ? maskSecret(raw) : '[redacted]';
      continue;
    }
    out[key] = sanitizeMetaBody(raw, depth + 1);
  }
  return out;
}

function serializeForLog(value: unknown): string {
  try {
    const json = JSON.stringify(sanitizeMetaBody(value));
    if (json.length <= MAX_LOG_JSON_CHARS) return json;
    return `${json.slice(0, MAX_LOG_JSON_CHARS)}…[truncated ${json.length - MAX_LOG_JSON_CHARS} chars]`;
  } catch {
    return '[unserializable]';
  }
}

/** 内核 HTTP 调用失败（网络/超时/无效信封）。 */
export class KernelFetchError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'KernelFetchError';
  }

  get httpStatus(): number {
    return mapHttpStatusFromEnvelopeCode(this.code);
  }
}

export interface MetaFetchConfig {
  policy?: import('./types.js').KernelRequestPolicy;
  endpoint: string;
  apiKey: string;
  serviceId: string;
  userKey?: string;
  timeoutMs?: number;
  logger?: Logger;
  /** 透传为 x-request-id；缺省则生成 UUID。 */
  requestId?: string;
  /**
   * 额外请求头（如 task-source 的令牌注入）。
   *
   * 注意：这些头**不参与日志**（logRemoteMeta 只序列化 body），
   * 因此绝不把敏感值放这里后又手工拼进日志字段。
   */
  extraHeaders?: Record<string, string>;
}

interface RawEnvelope<T> {
  code: number;
  message?: string;
  request_id?: string;
  data?: T;
}

function logRemoteMeta(
  logger: Logger | undefined,
  phase: 'request' | 'response' | 'error',
  requestId: string,
  fields: Record<string, unknown>,
): void {
  if (!logger) return;
  const msg = `[${requestId}] api.remote.${phase}`;
  if (phase === 'error') {
    logger.warn(msg, fields);
    return;
  }
  logger.info(msg, fields);
}

/**
 * 请求记忆内核路径，返回完整信封。
 * - mode=envelope：业务 code≠0 不抛错（透明代理用）
 * - mode=data：code≠0 抛 KernelFetchError
 * - method：默认 POST；GET 用于 /v3/analytics/config、spaces 等只读端点（不携带 body）
 */
export async function executeMetaFetch<T>(
  cfg: MetaFetchConfig,
  path: string,
  body: unknown,
  mode: 'data' | 'envelope',
  method: 'POST' | 'GET' = 'POST',
): Promise<T> {
  const base = cfg.endpoint.replace(/\/+$/, '');
  const timeoutMs = cfg.timeoutMs ?? 15_000;
  const log = cfg.logger;
  const startedAt = Date.now();
  const reqId = cfg.requestId ?? randomUUID();
  const policy = cfg.policy;
  // These calls can contain complete conversation text, tool output, credentials or files.
  const privateBody = policy?.privateBody || path === '/v3/meta/auth/verify' ||
    path === '/v3/skill/get' || path === '/v3/skill/files/read';
  logRemoteMeta(log, 'request', reqId, {
    path,
    serviceId: cfg.serviceId,
    request_id: reqId,
    requestBody: privateBody ? '[redacted]' : serializeForLog(body ?? {}),
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      [META_HEADER_SERVICE_ID]: cfg.serviceId,
      [META_HEADER_REQUEST_ID]: reqId,
    };
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    if (cfg.userKey) headers[META_HEADER_USER_KEY] = cfg.userKey;
    if (cfg.extraHeaders) Object.assign(headers, cfg.extraHeaders);
    const resp = await fetch(`${base}${path}`, {
      method,
      headers,
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      signal: ctrl.signal,
    });
    const env = (await resp.json().catch(() => null)) as RawEnvelope<unknown> | null;
    // Older gateways can send an HTML 404 for an unregistered route.
    if (policy?.missingRoute && resp.status === 404 && env?.message !== policy.missingRoute.except) {
      throw new KernelFetchError(404, policy.missingRoute.code);
    }
    if (policy?.requireHttpSuccess && !resp.ok && env?.code === 0) {
      throw new KernelFetchError(502, 'INVALID_UPSTREAM_RESPONSE');
    }
    if (!env || typeof env.code !== 'number') {
      const err = new KernelFetchError(502, `invalid envelope from ${path} (http ${resp.status})`);
      logRemoteMeta(log, 'error', reqId, {
        path,
        request_id: reqId,
        durationMs: Date.now() - startedAt,
        httpStatus: resp.status,
        error: err.message,
      });
      throw err;
    }
    const envelope: MetaEnvelope<unknown> = {
      code: env.code,
      message: env.message ?? (env.code === 0 ? 'ok' : `error ${env.code}`),
      request_id: env.request_id ?? reqId,
      data: (env.data ?? {}) as unknown,
    };
    if (mode === 'envelope') {
      if (env.code !== 0) {
        logRemoteMeta(log, 'error', envelope.request_id, {
          path,
          request_id: envelope.request_id,
          durationMs: Date.now() - startedAt,
          envelopeCode: env.code,
          envelopeMessage: privateBody ? '[redacted]' : envelope.message,
        });
      } else {
        logRemoteMeta(log, 'response', envelope.request_id, {
          path,
          durationMs: Date.now() - startedAt,
          request_id: envelope.request_id,
          responseBody: privateBody ? '[redacted]' : serializeForLog(env.data ?? {}),
        });
      }
      return envelope as T;
    }
    if (env.code !== 0) {
      const err = new KernelFetchError(env.code, envelope.message);
      logRemoteMeta(log, 'error', envelope.request_id, {
        path,
        request_id: envelope.request_id,
        durationMs: Date.now() - startedAt,
        envelopeCode: env.code,
        envelopeMessage: privateBody ? '[redacted]' : envelope.message,
        error: privateBody ? '[redacted]' : err.message,
      });
      throw err;
    }
    logRemoteMeta(log, 'response', envelope.request_id, {
      path,
      durationMs: Date.now() - startedAt,
      request_id: envelope.request_id,
      responseBody: privateBody ? '[redacted]' : serializeForLog(env.data ?? {}),
    });
    return (env.data ?? {}) as T;
  } catch (err) {
    if (err instanceof KernelFetchError) throw err;
    const isTimeout = (err as { name?: string }).name === 'AbortError';
    const message = isTimeout
      ? `remote metadata timeout at ${path}`
      : `remote metadata call failed at ${path}: ${(err as Error).message}`;
    const code = isTimeout ? 504 : 502;
    logRemoteMeta(log, 'error', reqId, {
      path,
      durationMs: Date.now() - startedAt,
      request_id: reqId,
      envelopeCode: code,
      error: privateBody ? '[redacted]' : message,
    });
    throw new KernelFetchError(code, message);
  } finally {
    clearTimeout(timer);
  }
}
