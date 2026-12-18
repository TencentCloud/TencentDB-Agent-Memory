/**
 * System-user passthrough handler.
 *
 * When an inbound apiKey matches an entry in the `systemUsers` registry the
 * proxy MUST NOT do any of its *functional* work:
 *
 *  - no auth/verify round-trip to core
 *  - no session-init / conversation binding
 *  - no injection pipeline (skill / memory / wiki context blocks)
 *  - no routing decisions
 *  - no body rewrites BEYOND model-alias resolution (see below); no thinking
 *    sanitisation, message stripping, tool rewriting, etc.
 *
 * Observability, however, IS preserved — internal service traffic must still
 * be visible in dashboards:
 *  - Opik trace + LLM span (raw request / response, no flattening)
 *  - Langfuse generation under a deterministic turn trace
 *  - ClickHouse / JSONL usage row (attributed to systemUser.userId)
 *  - MemoryPlus credit report (spaceId = memory instance from path)
 *
 * ── Body forwarding ───────────────────────────────────────────────────────
 * Two paths:
 *  1. Main handlers (`/v1/messages`, `/v1/chat/completions`) call this with
 *     an already-parsed `rewrittenBody`. The main handler owns model-alias
 *     resolution (client-facing `modelName` → real upstream `model_id`) and
 *     the `isModelInPricing` gate; both fire for internal AND external
 *     callers alike, so upstream always sees canonical `model_id`s and
 *     billing/observability keys align. In this path body forwarding is
 *     `JSON.stringify(rewrittenBody)` — a one-time round-trip through the
 *     JSON codec is the price of alignment.
 *  2. Auxiliary handlers (`count_tokens`, `embeddings`, ...) call this
 *     without `rewrittenBody`. That path stays byte-verbatim: we read the
 *     raw ArrayBuffer and forward it untouched. Aux endpoints do not go
 *     through the alias-gate today.
 *
 * The one header we rewrite in both paths is `Authorization`: the caller's
 * proxy-auth key is swapped for `config.upstream.apiKey` so TokenHub accepts
 * the request (see `buildPassthroughHeaders`). Trace payloads use whatever
 * we can JSON-parse from the raw body/response as-is; we do NOT flatten or
 * normalise message structure because that would be its own form of
 * "meddling".
 */

import type { Context } from "hono";
import { logStandaloneUpstreamError } from "./upstream-error-log.js";
import { writeLog } from "./logger.js";
import { log } from "./report/log.js";
import { readIncomingRequestId, safeTraceIds, withRequestId } from "./request-id.js";
import { joinUrl } from "./guard-adapter.js";
import { extractSpaceIdFromPath, tryReportCreditFromPath } from "./credit-reporter.js";
import { extractSseUsage } from "./pipeline/runners/openai-chat.js";
import {
  opikCreateTrace,
  opikCreateLlmSpan,
  opikUpdateTrace,
  uuidv7,
} from "./opik.js";
import {
  langfuseReportGeneration,
  langfuseReportFailure,
  langfuseTurnTraceId,
} from "./langfuse.js";
import type { ProxyConfig } from "./types.js";
import type { SystemUserMatch } from "./systemUser.js";
import {
  getInstanceUpstreamConfigs,
  resolveExtraction,
} from "./instance-upstream-cache.js";
import {
  enforceRateLimit,
  isRateLimitExceededError,
  recordInputTokenUsage,
} from "./rate-limit/guard.js";

/** Hop-by-hop headers we must strip before forwarding to upstream. */
const SKIP_REQUEST_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
]);

/** Response headers that would confuse the client if forwarded verbatim. */
const SKIP_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "transfer-encoding",
  "content-length",
  "connection",
]);

/**
 * Build upstream headers by cloning inbound headers minus hop-by-hop entries.
 *
 * The caller's inbound key (`Authorization` / `x-api-key`) is a proxy-layer
 * auth credential — the sk-mem-xxx that `verifyUserKey` resolves against the
 * auth service. It is NOT a credential TokenHub (`config.upstream.url`) would
 * accept. So, exactly like the standard handler paths do, we replace it with
 * `config.upstream.apiKey` before forwarding. `x-api-key` is dropped to avoid
 * shipping two conflicting auth headers upstream.
 */
function buildPassthroughHeaders(c: Context, config: ProxyConfig): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [k, v] of c.req.raw.headers.entries()) {
    if (!SKIP_REQUEST_HEADERS.has(k.toLowerCase())) {
      headers[k] = v;
    }
  }
  if (config.upstream.apiKey) {
    for (const k of Object.keys(headers)) {
      const lower = k.toLowerCase();
      if (lower === "authorization" || lower === "x-api-key") delete headers[k];
    }
    headers["authorization"] = `Bearer ${config.upstream.apiKey}`;
  }
  return headers;
}

/** Copy upstream response headers minus length/encoding fields. */
function filterResponseHeaders(source: Headers): Headers {
  const out = new Headers();
  source.forEach((value, key) => {
    if (!SKIP_RESPONSE_HEADERS.has(key.toLowerCase())) {
      out.set(key, value);
    }
  });
  return out;
}

/**
 * Try to JSON-parse a text blob without throwing. Returns `null` on failure;
 * callers should treat that as "record the raw string instead".
 */
function tryParseJson(text: string): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/** Extract the request model id from a parsed body, tolerant of shape. */
function readModelId(bodyObj: Record<string, unknown> | null): string {
  if (!bodyObj) return "unknown";
  if (typeof bodyObj.model === "string" && bodyObj.model) return bodyObj.model;
  return "unknown";
}

/**
 * Extract usage from a non-stream response body.
 *
 * Handles the shapes we see on this proxy:
 *  - Anthropic Messages: `{ usage: { input_tokens, output_tokens, ... } }`
 *  - Anthropic count_tokens: `{ input_tokens: N }` (no wrapper)
 *  - OpenAI chat / embeddings: `{ ..., usage: { prompt_tokens, ... } }`
 */
function extractNonStreamUsage(
  respObj: Record<string, unknown> | null,
  path: string,
): Record<string, unknown> | null {
  if (!respObj) return null;
  if (path.includes("/count_tokens") && typeof respObj.input_tokens === "number") {
    return respObj;
  }
  if (respObj.usage && typeof respObj.usage === "object") {
    return respObj.usage as Record<string, unknown>;
  }
  return null;
}

/**
 * Common trace/usage recorder for both stream and non-stream paths.
 *
 * Attribution is deliberately identical across branches:
 *   - keyId       = systemUser.userId  (dashboards see WHICH internal service)
 *   - spaceId     = memory instance id from the request path
 *   - sessionKey  = spaceId (internal users multiplex one instance;
 *                   no per-conversation isolation is needed)
 *
 * `traceInput` / `traceOutput` are handed to opik/langfuse raw — parsed JSON
 * when possible, otherwise the string body. No message flattening.
 */
async function recordTracesAndUsage(params: {
  config: ProxyConfig;
  match: SystemUserMatch;
  path: string;
  upstreamUrl: string;
  modelId: string;
  startTime: string;
  endTime: string;
  stream: boolean;
  traceId: string;
  requestPayload: unknown; // parsed body OR raw string
  responsePayload: unknown; // parsed body OR raw string
  usage: Record<string, unknown> | null;
  upstreamRequestId?: string;
  status: number;
  /**
   * true = 该请求走的是 custom extraction upstream(用户自定义 base_url + api_key)。
   * proxy 官方 tpm 桶不记这类 token —— 用户的 quota 用户自己管。
   * caller 侧的判据:extractionApiKeyOverride 非空 ⇔ resolveExtraction 命中有效 row。
   */
  isCustomExtraction?: boolean;
}): Promise<void> {
  const {
    config, match, path, upstreamUrl, modelId, startTime, endTime, stream,
    traceId, requestPayload, responsePayload, usage, upstreamRequestId, status,
    isCustomExtraction,
  } = params;

  const spaceId = extractSpaceIdFromPath(path) ?? "";
  const attributionKey = match.userId; // keyId column in ClickHouse
  const sessionKey = spaceId || match.userId;
  const usageForTrace = usage ?? {};
  const traceTags = [
    "systemUser",
    `systemUser:${match.name}`,
    stream ? "stream" : "non-stream",
  ];

  // ── ClickHouse / JSONL usage ─────────────────────────────────────────────
  if (usage && Object.keys(usage).length > 0) {
    const isAnthropicMain = /\/v1\/messages$/.test(path);
    const isOpenAiMain = /\/v1\/chat\/completions$/.test(path);
    // custom extraction upstream 不记 token 桶(与 enforceRateLimit 对称)
    if ((isAnthropicMain || isOpenAiMain) && !isCustomExtraction) {
      await recordInputTokenUsage({
        config,
        instanceId: spaceId || undefined,
        modelId,
        usage,
        protocol: isAnthropicMain ? "anthropic" : "openai",
      });
    }
    try {
      writeLog(config, {
        timestamp: endTime,
        event: "usage",
        modelId,
        keyId: attributionKey,
        sessionKey,
        upstreamUrl,
        stream,
        usage,
        requestReceivedAt: startTime,
        spaceId: spaceId || undefined,
        upstreamRequestId,
      });
    } catch (err: unknown) {
      log.warn("systemUser.usage_log_failed", {
        ...safeTraceIds({ traceId, upstreamRequestId }),
        systemUser: match.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ── Credit report (MemoryPlus billing for internal service usage) ────────
  try {
    const outcome = await tryReportCreditFromPath(
      config.creditReport,
      path,
      usage,
      config.creditPricing,
      modelId,
      upstreamUrl,
      "usage",
      new Date(startTime),
      { traceId, upstreamRequestId, sessionKey },
    );
    if (outcome.attempted && !outcome.ok) {
      log.warn("systemUser.credit_report_failed", {
        ...safeTraceIds({ traceId, upstreamRequestId }),
        systemUser: match.name,
        error: outcome.errorMessage ?? "unknown",
      });
    }
  } catch (err: unknown) {
    log.warn("systemUser.credit_report_error", {
      ...safeTraceIds({ traceId, upstreamRequestId }),
      systemUser: match.name,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // ── Opik: create trace + LLM span (raw payloads, no flattening) ─────────
  //
  // We wrap `requestPayload` in `{ messages: ... }` when it happens to be a
  // parsed object with a `messages` array (matches the shape the main
  // handler produces for OpenAI/Anthropic requests), otherwise we just
  // stringify — opik accepts `input` as an arbitrary object.
  const opikInput = normaliseForOpikInput(requestPayload);
  const forkTraceId = opikCreateTrace(config, {
    traceId,
    projectName: attributionKey,
    name: `${modelId} / ${match.name}`,
    startTime,
    input: opikInput,
    tags: traceTags,
    forkProjectName: "request_log",
    forkMetadata: {
      keyId: attributionKey,
      modelId,
      stream,
      upstreamUrl,
      systemUser: match.name,
    },
  });

  const opikOutput = normaliseForOpikOutput(responsePayload);
  try {
    opikUpdateTrace(config, {
      traceId,
      projectName: attributionKey,
      endTime,
      output: opikOutput,
      usage: usageForTrace,
    });
    if (forkTraceId && !config.opik.stripRequestLogContent) {
      opikUpdateTrace(config, {
        traceId: forkTraceId,
        projectName: "request_log",
        endTime,
        output: opikOutput,
        usage: usageForTrace,
      });
    }
    opikCreateLlmSpan(config, {
      traceId,
      projectName: attributionKey,
      name: modelId,
      startTime,
      endTime,
      inputMessages: opikSpanInputMessages(requestPayload),
      outputMessage: opikSpanOutputMessage(responsePayload),
      model: modelId,
      usage: usageForTrace,
      tags: traceTags,
      forkProjectName: "request_log",
      forkTraceId,
      forkMetadata: {
        keyId: attributionKey,
        modelId,
        stream,
        upstreamUrl,
        systemUser: match.name,
      },
    });
  } catch (err: unknown) {
    log.warn("systemUser.opik_report_failed", {
      ...safeTraceIds({ traceId, upstreamRequestId }),
      systemUser: match.name,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // ── Langfuse: generation under a deterministic turn trace ────────────────
  //
  // We use turnSeq=0 because internal users don't have a session-init or
  // per-turn counter — one request = one trace = one generation. `sessionId`
  // is the memory instance id, so Langfuse groups all requests for the same
  // memory under one session view.
  const lfTraceId = langfuseTurnTraceId(sessionKey, 0);
  try {
    if (status >= 200 && status < 400) {
      langfuseReportGeneration({
        traceId: lfTraceId,
        name: modelId,
        model: modelId,
        startTime,
        endTime,
        input: requestPayload ?? null,
        output: responsePayload ?? null,
        usage: usage ?? undefined,
        traceName: `${modelId} / ${match.name}`,
        userId: attributionKey,
        sessionId: sessionKey,
        // 统一走 instanceId（mergeInstanceId 负责落进 trace/observation metadata）。
        // 内部变量仍叫 spaceId（与 CH/credit 命名一致），只有 Langfuse 这层改名。
        instanceId: spaceId || undefined,
        tags: traceTags,
        traceInput: requestPayload ?? undefined,
        traceOutput: responsePayload ?? undefined,
        traceMetadata: {
          stream,
          upstreamUrl,
          systemUser: match.name,
        },
        observationMetadata: {
          stream,
          upstreamRequestId,
          status,
        },
      });
    } else {
      langfuseReportFailure({
        lf: {
          traceId: lfTraceId,
          turnSeq: 0,
          traceName: `${modelId} / ${match.name}`,
          userId: attributionKey,
          sessionId: sessionKey,
          instanceId: spaceId || undefined,
          tags: traceTags,
          routeTags: [],
          userQuery: "",
        },
        model: modelId,
        startTime,
        endTime,
        input: requestPayload ?? null,
        status,
        statusMessage: `upstream returned ${status}`,
        observationMetadata: { stream, upstreamRequestId, systemUser: match.name },
      });
    }
  } catch (err: unknown) {
    log.warn("systemUser.langfuse_report_failed", {
      ...safeTraceIds({ traceId, upstreamRequestId }),
      systemUser: match.name,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Best-effort shaping of the raw request body into Opik's trace `input` slot.
 * Object → `{ messages }` if the body has a `messages` array, else the whole
 * object. String / null → `{ raw: text }` so the field is always an object.
 */
function normaliseForOpikInput(payload: unknown): Record<string, unknown> {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.messages)) {
      return { messages: obj.messages, ...(obj.system ? { system: obj.system } : {}) };
    }
    return obj;
  }
  return { raw: typeof payload === "string" ? payload : JSON.stringify(payload ?? null) };
}

/** Wrap the response for Opik trace `output`. Object stays, string becomes `{raw}`. */
function normaliseForOpikOutput(payload: unknown): Record<string, unknown> {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return payload as Record<string, unknown>;
  }
  return { raw: typeof payload === "string" ? payload : JSON.stringify(payload ?? null) };
}

/**
 * Opik LLM span `inputMessages` expects an array of `{role, content}` objects
 * OR any array — it's ultimately stored as JSON. We return the request's
 * `messages` array untouched if present, otherwise wrap the whole body in
 * a single synthetic user message so the panel isn't empty.
 */
function opikSpanInputMessages(payload: unknown): unknown[] {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.messages)) return obj.messages;
  }
  return [{ role: "user", content: typeof payload === "string" ? payload : JSON.stringify(payload ?? null) }];
}

/** Opik LLM span `outputMessage` — one `{role, content}` object or null. */
function opikSpanOutputMessage(payload: unknown): Record<string, unknown> | null {
  if (payload == null) return null;
  if (typeof payload === "object" && !Array.isArray(payload)) {
    return { role: "assistant", content: JSON.stringify(payload) };
  }
  return { role: "assistant", content: typeof payload === "string" ? payload : JSON.stringify(payload) };
}

/**
 * Handle a matched system-user request. Never throws — returns a Response
 * even on upstream failure.
 *
 * @param rewrittenBody
 *   When provided, the main handler has already parsed the body and applied
 *   the model-alias resolution (`body.model = resolveModelId(...)`); we
 *   serialise it and forward that. When omitted (aux path), we read the raw
 *   request bytes and forward them verbatim.
 */
export async function handleSystemUserPassthrough(
  c: Context,
  config: ProxyConfig,
  match: SystemUserMatch,
  rewrittenBody?: Record<string, unknown>,
  clientSignalInput?: AbortSignal,
): Promise<Response> {
  const startTime = new Date().toISOString();
  // 客户端/网关 x-request-id 作为 trace 主键，缺失才走 uuidv7。see request-id.ts。
  const traceId = readIncomingRequestId(c.req) ?? uuidv7();
  const path = c.req.path;
  // Downstream client signal. Callers that already awaited a network round trip
  // (utility: stageAuth) pass the signal they captured at their own entry, so a
  // disconnect during auth is not missed. System-user traffic is the memory-core
  // background extraction client, which abandons on its own timeout budget, so
  // this path needs the same abort propagation (issue #2194).
  const clientSignal = clientSignalInput ?? c.req.raw.signal;
  let upstreamUrl = joinUrl(config.upstream.url, path);
  const spaceId = extractSpaceIdFromPath(path) ?? "";

  // ── Instance upstream config: extraction model override ──────────────
  // System users = internal service (memory/skill extraction). Check if the
  // instance has a custom extraction model configured. If so, override the
  // upstream URL and API key.
  //
  // v2 model groups(§7.4):resolveExtraction 三态优雅回退:
  //   - 未配置 / enabled=false / base_url 空 → null → 走全局 upstream + alias(不 block)
  //   - 有效配置 → 替换 upstream + 跳过 alias + 不上报 credit(用户的模型归用户)
  let extractionApiKeyOverride: string | undefined;
  let extractionModelIdOverride: string | undefined;
  {
    const instanceConfigs = await getInstanceUpstreamConfigs(config.coreSkill, spaceId, config.instanceUpstream);
    const extractRow = resolveExtraction(instanceConfigs);
    if (extractRow) {
      upstreamUrl = joinUrl(extractRow.base_url, path);
      extractionApiKeyOverride = extractRow.api_key;
      if (extractRow.model_id) {
        extractionModelIdOverride = extractRow.model_id;
      }
    }
  }

  // Two body-forwarding paths (see file header). We normalise both to
  // `ArrayBuffer` so `fetch({body})` accepts them without a type-union
  // dance downstream.
  let rawBody: ArrayBuffer;
  let bodyObj: Record<string, unknown> | null;
  let bodyTextForTrace: string;
  if (rewrittenBody) {
    // Apply extraction model_id override before serializing.
    if (extractionModelIdOverride && typeof rewrittenBody.model === "string") {
      rewrittenBody.model = extractionModelIdOverride;
    }
    // Main-handler path: reuse the already-parsed + alias-resolved body so
    // upstream sees the canonical `model_id`, exactly like external callers.
    bodyTextForTrace = JSON.stringify(rewrittenBody);
    const encoded = new TextEncoder().encode(bodyTextForTrace);
    // Copy into a fresh ArrayBuffer — TextEncoder returns a Uint8Array whose
    // underlying buffer may be a SharedArrayBuffer in some runtimes.
    rawBody = encoded.buffer.slice(
      encoded.byteOffset,
      encoded.byteOffset + encoded.byteLength,
    ) as ArrayBuffer;
    bodyObj = rewrittenBody;
  } else {
    // Aux path: byte-verbatim forwarding.
    rawBody = await c.req.arrayBuffer();
    bodyTextForTrace = new TextDecoder().decode(rawBody);
    bodyObj = tryParseJson(bodyTextForTrace);
  }
  const modelId = readModelId(bodyObj);
  const requestPayload: unknown = bodyObj ?? bodyTextForTrace;

  log.info("systemUser.passthrough", {
    systemUser: match.name,
    userId: match.userId,
    memoryId: spaceId || "(none)",
    path,
    upstreamUrl,
    modelId,
  });

  const headers = buildPassthroughHeaders(c, config);
  // Override API key if extraction model is configured for this instance.
  if (extractionApiKeyOverride) {
    headers["authorization"] = `Bearer ${extractionApiKeyOverride}`;
    delete headers["x-api-key"];
  }
  const forwardTimeoutMs = config.server.forwardTimeoutMs ?? 3_600_000;

  let upstreamResp: Response;
  // custom extraction upstream(用户自定义 extraction base_url + api_key)不走 proxy
  // 官方限流桶 —— 用户的 quota 自己管。extractionApiKeyOverride 非空 ⇔ resolveExtraction
  // 命中了有效 row (§7.4:未配置 / disabled / base_url 空 都返 null;此处一定是 override)。
  const isCustomExtraction = extractionApiKeyOverride !== undefined;
  try {
    const isAnthropicMain = /\/v1\/messages$/.test(path);
    const isOpenAiMain = /\/v1\/chat\/completions$/.test(path);
    if (bodyObj && (isAnthropicMain || isOpenAiMain) && !isCustomExtraction) {
      await enforceRateLimit({
        config,
        instanceId: spaceId || undefined,
        modelId,
        protocol: isAnthropicMain ? "anthropic" : "openai",
      });
    }
    const fetchOpts: RequestInit = {
      method: "POST",
      headers,
      body: rawBody,
    };
    // Bound the upstream attempt by both the forward timeout and the client's
    // liveness, so an abandoned extraction request stops costing upstream
    // tokens (issue #2194). Merging rather than assigning keeps the timeout
    // behaviour intact.
    const signals: AbortSignal[] = [];
    if (forwardTimeoutMs > 0) signals.push(AbortSignal.timeout(forwardTimeoutMs));
    signals.push(clientSignal);
    fetchOpts.signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    upstreamResp = await fetch(upstreamUrl, fetchOpts);
  } catch (err: unknown) {
    if (isRateLimitExceededError(err)) {
      return err.response;
    }
    // The client abandoned the request — upstream was aborted on purpose, and
    // there is nobody left to answer. Not an upstream outage: don't log it as
    // one or record a failure trace for it.
    if (clientSignal.aborted) {
      log.info("systemUser.client_aborted", {
        requestId: traceId,
        traceId,
        systemUser: match.name,
        upstreamUrl,
        path,
      });
      return new Response(null, { status: 499 });
    }
    const endTime = new Date().toISOString();
    const isTimeout = err instanceof DOMException && err.name === "TimeoutError";
    const message = isTimeout
      ? `timeout after ${forwardTimeoutMs}ms`
      : err instanceof Error
        ? err.message
        : String(err);
    log.error(
      "systemUser.forward_failed",
      {
        requestId: traceId,
        traceId,
        // fetch 失败时上游没响应过，自然空串；保持字段存在便于看板 group-by。
        upstreamRequestId: "",
        clientRequestId: c.req.header("x-request-id"),
        systemUser: match.name,
        upstreamUrl,
        path,
      },
      err instanceof Error ? err : new Error(String(err)),
    );

    // Best-effort failure trace so dashboards see the outage.
    recordTracesAndUsage({
      config, match, path, upstreamUrl, modelId, startTime, endTime,
      stream: false, traceId,
      requestPayload,
      responsePayload: { error: message },
      usage: null,
      status: 502,
      isCustomExtraction,
    }).catch(() => { /* best-effort */ });

    c.header("x-request-id", traceId);
    return c.json(withRequestId({ error: "Upstream request failed", detail: message }, traceId), 502);
  }

  const upstreamRequestId = upstreamResp.headers.get("x-request-id") ?? undefined;
  const contentType = upstreamResp.headers.get("content-type") ?? "";
  const isStream = contentType.includes("event-stream");
  const status = upstreamResp.status;
  log.debug("systemUser.forward_done", {
    requestId: traceId,
    clientRequestId: c.req.header("x-request-id"),
    upstreamRequestId: upstreamRequestId ?? "",
    upstreamUrl,
    status,
  });
  await logStandaloneUpstreamError({
    response: upstreamResp,
    requestId: traceId,
    clientRequestId: c.req.header("x-request-id"),
    upstreamUrl,
    event: "systemUser.upstream_error",
  });

  if (isStream && upstreamResp.body) {
    // Tee the stream: one branch to the client immediately, one consumed in
    // background for trace + usage. On tee failure fall back to a pure
    // passthrough with no observability rather than break the client.
    let clientStream: ReadableStream<Uint8Array>;
    let tapStream: ReadableStream<Uint8Array> | null = null;
    try {
      const [a, b] = upstreamResp.body.tee();
      clientStream = a;
      tapStream = b;
    } catch (err: unknown) {
      log.warn("systemUser.stream_tee_failed", {
        ...safeTraceIds({ traceId, upstreamRequestId }),
        systemUser: match.name,
        error: err instanceof Error ? err.message : String(err),
      });
      clientStream = upstreamResp.body;
    }

    if (tapStream) {
      consumeStream(tapStream, path)
        .then(({ usage, rawText }) => {
          const endTime = new Date().toISOString();
          return recordTracesAndUsage({
            config, match, path, upstreamUrl, modelId,
            startTime, endTime, stream: true, traceId,
            requestPayload,
            // For streams we hand the raw SSE text through — opik/langfuse
            // will store it as a string blob under `{raw: ...}`.
            responsePayload: rawText,
            usage,
            upstreamRequestId,
            status,
            isCustomExtraction,
          });
        })
        .catch((err: unknown) => {
          // The upstream fetch now carries the client signal, so a disconnect
          // mid-stream cancels the tee'd tap by design. That is not a
          // stream-consumption failure — reporting it as one would bury real
          // parse/IO faults under ordinary client aborts.
          if (clientSignal.aborted) {
            log.info("systemUser.stream_consume_aborted", {
              ...safeTraceIds({ traceId, upstreamRequestId }),
              systemUser: match.name,
              error: err instanceof Error ? err.message : String(err),
            });
            return;
          }
          log.warn("systemUser.stream_consume_failed", {
            ...safeTraceIds({ traceId, upstreamRequestId }),
            systemUser: match.name,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }

    return new Response(clientStream, {
      status,
      headers: filterResponseHeaders(upstreamResp.headers),
    });
  }

  // Non-stream: read full body, extract usage + trace, return bytes unchanged.
  // Guarded like the fetch above: once the client is gone the fetch aborts and
  // this read rejects, so an abandoned extraction stops costing upstream tokens
  // instead of running to completion (issue #2194).
  let respBuf: ArrayBuffer;
  try {
    respBuf = await upstreamResp.arrayBuffer();
  } catch (err: unknown) {
    if (clientSignal.aborted) {
      log.info("systemUser.client_aborted", {
        requestId: traceId,
        traceId,
        systemUser: match.name,
        upstreamUrl,
        path,
        stage: "body_read",
      });
      return new Response(null, { status: 499 });
    }
    throw err;
  }
  const respText = new TextDecoder().decode(respBuf);
  const respObj = tryParseJson(respText);
  const responsePayload: unknown = respObj ?? respText;
  const usage = upstreamResp.ok ? extractNonStreamUsage(respObj, path) : null;
  const endTime = new Date().toISOString();

  await recordTracesAndUsage({
    config, match, path, upstreamUrl, modelId,
    startTime, endTime, stream: false, traceId,
    requestPayload, responsePayload, usage,
    upstreamRequestId, status,
    isCustomExtraction,
  });

  return new Response(respBuf, {
    status,
    headers: filterResponseHeaders(upstreamResp.headers),
  });
}

/**
 * Consume a stream and return both the raw text (for trace payload) and
 * extracted usage (Anthropic message_start/delta OR OpenAI final usage).
 *
 * Text is capped at 512 KiB — enough to see the shape of a response in
 * dashboards without unbounded memory growth. Usage extraction always
 * uses the full stream regardless of the cap.
 */
async function consumeStream(
  stream: ReadableStream<Uint8Array>,
  path: string,
): Promise<{ usage: Record<string, unknown> | null; rawText: string }> {
  const RAW_CAP = 512 * 1024;
  const isAnthropic = /\/v1\/messages(?:$|[/?])/.test(path);
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buf = "";
  let rawText = "";
  const anthropicUsage: Record<string, unknown> = {};

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      if (rawText.length < RAW_CAP) {
        rawText += chunk.slice(0, RAW_CAP - rawText.length);
      }

      if (isAnthropic) {
        buf += chunk;
        const parts = buf.split("\n\n");
        buf = parts.pop() ?? "";
        for (const part of parts) mergeAnthropicUsageFromEvent(part, anthropicUsage);
      } else {
        // For OpenAI we can afford to keep everything in buf — extractSseUsage
        // scans all `data:` lines and returns the last usage-bearing event.
        buf += chunk;
      }
    }
    if (isAnthropic && buf.trim()) {
      mergeAnthropicUsageFromEvent(buf, anthropicUsage);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }

  const usage = isAnthropic
    ? (Object.keys(anthropicUsage).length > 0 ? anthropicUsage : null)
    : extractSseUsage(buf);

  return { usage, rawText };
}

/** Merge Anthropic SSE `message_start` / `message_delta` usage into `sink`. */
function mergeAnthropicUsageFromEvent(part: string, sink: Record<string, unknown>): void {
  let dataStr = "";
  for (const line of part.split("\n")) {
    if (line.startsWith("data: ")) dataStr = line.slice(6);
    else if (line.startsWith("data:")) dataStr = line.slice(5);
  }
  if (!dataStr || dataStr === "[DONE]") return;
  try {
    const evt = JSON.parse(dataStr) as Record<string, unknown>;
    if (evt.type === "message_start") {
      const message = evt.message as Record<string, unknown> | undefined;
      if (message?.usage && typeof message.usage === "object") {
        Object.assign(sink, message.usage as Record<string, unknown>);
      }
    } else if (evt.type === "message_delta") {
      if (evt.usage && typeof evt.usage === "object") {
        Object.assign(sink, evt.usage as Record<string, unknown>);
      }
    }
  } catch {
    // ignore malformed SSE events — usage is best-effort
  }
}
