/**
 * stages/forward-with-retry.ts — 完整 fetch + retry 编排 stage。
 *
 * 提取自 openai-chat + anthropic runner 各 ~150 行 forwardWithRetry 函数。
 * 差异通过参数化保留:
 *   - protocol: 'openai' | 'anthropic' — rate-limit tag
 *   - retryBodyBuilder: openai 覆写 model, anthropic 不改
 *   - debugOutboundMd5: openai/anthropic 各有独立打印格式, 由 caller 传函数
 *
 * ⚠️ debug dump body 部分保留在 caller (openai 有, anthropic 没有), 因为它
 * 需要访问 upstream body/headers 各自复本, 且各自 dump 文件路径都是 debug env
 * gate 的; 不 stage 化。
 */

import type { ProxyConfig } from "../../types.js";
import type { ForwardTarget } from "../../guard-adapter.js";
import type { createPipeline } from "../../logger.js";
import { enforceRateLimit, isRateLimitExceededError } from "../../rate-limit/guard.js";
import { logPipelineUpstreamError } from "../../upstream-error-log.js";

/**
 * Thrown when the downstream client went away (disconnect / abort) and we
 * stopped the upstream request because of it.
 *
 * Distinct from `Error("Upstream request failed")` so callers can tell "the
 * client abandoned us — nothing to answer" apart from "upstream is broken —
 * answer 502". Callers must NOT retry or bill on this.
 */
export class ClientAbortedError extends Error {
  constructor(reason?: unknown) {
    super(
      typeof reason === "string" && reason ? reason : "Client disconnected",
      // Keep the original abort reason reachable. The signal can abort for more
      // than one reason — @hono/node-server uses a plain string, a caller may
      // hand us an `AbortSignal.timeout` — and `cause` is what keeps the two
      // distinguishable in the logs once the message is normalised.
      reason !== undefined ? { cause: reason } : undefined,
    );
    this.name = "ClientAbortedError";
  }
}

/** True when `signal` aborted because the downstream client disconnected. */
export function isClientAborted(err: unknown, clientSignal?: AbortSignal): boolean {
  if (err instanceof ClientAbortedError) return true;
  return !!clientSignal?.aborted;
}

/**
 * Classify a failed upstream attempt as "the client left" vs "upstream broke".
 *
 * An abort raised BY the stage itself is unambiguous. Anything else that merely
 * races a disconnect stays an upstream failure: the client is gone either way,
 * but swallowing a genuine upstream fault would hide it from failure telemetry.
 */
export function isPureClientAbort(err: unknown): boolean {
  return err instanceof ClientAbortedError;
}

export interface ForwardWithRetryInput {
  target: ForwardTarget;
  upstreamHeaders: Record<string, string>;
  upstreamBody: Record<string, unknown>;
  originalBody: Record<string, unknown>;
  originalHeaders: Record<string, string>;
  pipe: ReturnType<typeof createPipeline>;
  forwardTimeoutMs: number;
  sessionKeyForDebug?: string;
  rateLimitContext?: { config: ProxyConfig; instanceId?: string };
  protocol: "openai" | "anthropic";
  /**
   * Downstream client signal (`c.req.raw.signal`). When it aborts, the upstream
   * fetch is aborted too so an abandoned request stops burning upstream tokens.
   * Must be captured synchronously at handler entry — see the runner call sites.
   */
  clientSignal?: AbortSignal;
  /**
   * retry body 构建函数. openai 版本: `{...originalBody, model: retryTarget.model}`;
   * anthropic 版本: originalBody 原样返回。
   */
  buildRetryBody: (originalBody: Record<string, unknown>, retryModel: string) => Record<string, unknown>;
}

export interface ForwardWithRetryResult {
  resp: Response;
  retried: boolean;
  /** The body `resp` answers: `upstreamBody`, or the retry body after a retry. */
  sentBody: Record<string, unknown>;
}

/**
 * 完整 forward+retry 编排。抛 RateLimitExceededError 时上层需 catch (转 429)。
 * 抛 Error("Upstream request failed") 时 caller 需转 502。
 */
export async function stageForwardWithRetry(
  input: ForwardWithRetryInput,
): Promise<ForwardWithRetryResult> {
  let upstreamResp: Response | undefined;
  let forwardFailed = false;
  let forwardDeadline = 0;

  const clientSignal = input.clientSignal;

  // A client that is already gone must not cost us an upstream request at all.
  if (clientSignal?.aborted) {
    throw new ClientAbortedError(clientSignal.reason);
  }

  /**
   * Attach the signal that bounds this attempt: the remaining forward-timeout
   * budget and, when present, the downstream client signal.
   *
   * Previously the timeout signal was attached only when
   * `forwardTimeoutMs > 0`, and it overwrote whatever was already on `init`.
   * Merging keeps the timeout behaviour intact while letting a client
   * disconnect abort the upstream request.
   */
  const setTimeoutSignal = (init: RequestInit) => {
    const signals: AbortSignal[] = [];
    if (input.forwardTimeoutMs > 0) {
      const remainingMs = Math.ceil(forwardDeadline - performance.now());
      if (remainingMs <= 0) {
        throw new DOMException("Upstream forward timeout budget exhausted", "TimeoutError");
      }
      signals.push(AbortSignal.timeout(remainingMs));
    }
    if (clientSignal) signals.push(clientSignal);
    if (signals.length === 1) {
      init.signal = signals[0];
    } else if (signals.length > 1) {
      init.signal = AbortSignal.any(signals);
    }
  };

  if (input.rateLimitContext) {
    await enforceRateLimit({
      config: input.rateLimitContext.config,
      instanceId: input.rateLimitContext.instanceId,
      modelId: input.target.model,
      protocol: input.protocol,
    });
  }
  forwardDeadline = performance.now() + input.forwardTimeoutMs;

  const primaryFetchOpts: RequestInit = {
    method: "POST",
    headers: input.upstreamHeaders,
    body: JSON.stringify(input.upstreamBody),
  };
  setTimeoutSignal(primaryFetchOpts);

  try {
    upstreamResp = await fetch(input.target.url, primaryFetchOpts);
  } catch (err: unknown) {
    // @hono/node-server aborts with a plain string reason, so `fetch` rejects
    // with that raw string rather than an Error — branch on the signal itself,
    // never on `err instanceof DOMException`.
    if (clientSignal?.aborted) {
      throw new ClientAbortedError(clientSignal.reason);
    }
    if (err instanceof DOMException && err.name === "TimeoutError") {
      input.pipe.error("FORWARD", `Timeout after ${input.forwardTimeoutMs / 1000}s`);
    } else {
      input.pipe.error("FORWARD", err);
    }
    forwardFailed = true;
  }

  if (upstreamResp) {
    input.pipe.forwardDone(upstreamResp.status, upstreamResp.headers.get("x-request-id") ?? undefined);
    await logPipelineUpstreamError(input.pipe, upstreamResp);
  }

  const hasRetryBudget =
    input.forwardTimeoutMs <= 0 || performance.now() < forwardDeadline;
  const shouldRetry = input.target.retryTarget && hasRetryBudget &&
    (forwardFailed || (upstreamResp && upstreamResp.status >= 400 && upstreamResp.status < 500));

  // Never retry for a client that already left: a second upstream attempt would
  // burn tokens nobody will read and charge the rate-limit bucket for it.
  if (clientSignal?.aborted) {
    throw new ClientAbortedError(clientSignal.reason);
  }

  if (shouldRetry && input.target.retryTarget) {
    const retryTarget = input.target.retryTarget;
    const reason = forwardFailed ? "timeout/error" : `${upstreamResp!.status}`;
    input.pipe.info("RETRY", `Routed model failed (${reason}), ${
      input.protocol === "anthropic"
        ? `retrying with ${retryTarget.model}`
        : `retryUrl=${retryTarget.url} model=${retryTarget.model}`
    }`);

    const retryBody = input.buildRetryBody(input.originalBody, retryTarget.model);
    const retryHeaders: Record<string, string> = { ...input.originalHeaders };
    retryHeaders["content-type"] = "application/json";
    if (input.sessionKeyForDebug) {
      retryHeaders["x-vertex-ai-session-id"] = input.sessionKeyForDebug;
    }

    try {
      if (input.rateLimitContext) {
        await enforceRateLimit({
          config: input.rateLimitContext.config,
          instanceId: input.rateLimitContext.instanceId,
          modelId: retryTarget.model,
          protocol: input.protocol,
        });
      }
      const retryFetchOpts: RequestInit = {
        method: "POST",
        headers: retryHeaders,
        body: JSON.stringify(retryBody),
      };
      setTimeoutSignal(retryFetchOpts);
      upstreamResp = await fetch(retryTarget.url, retryFetchOpts);
      input.pipe.forwardDone(
        upstreamResp.status,
        upstreamResp.headers.get("x-request-id") ?? undefined,
      );
      await logPipelineUpstreamError(input.pipe, upstreamResp, "RETRY_UPSTREAM_ERROR");
      if (upstreamResp.ok) {
        input.pipe.info("RETRY_SUCCESS", `Retry returned ${upstreamResp.status}`);
      } else {
        input.pipe.error("RETRY_FAILED", `Retry returned ${upstreamResp.status}`);
      }
      return { resp: upstreamResp, retried: true, sentBody: retryBody };
    } catch (retryErr: unknown) {
      if (isRateLimitExceededError(retryErr)) throw retryErr;
      if (clientSignal?.aborted) {
        throw new ClientAbortedError(clientSignal.reason);
      }
      if (retryErr instanceof DOMException && retryErr.name === "TimeoutError") {
        input.pipe.error("RETRY_FORWARD", `Timeout after ${input.forwardTimeoutMs / 1000}s`);
      } else {
        input.pipe.error("RETRY_FORWARD", retryErr);
      }
      throw new Error("Upstream request failed");
    }
  }

  if (forwardFailed && !shouldRetry) {
    throw new Error("Upstream request failed");
  }

  if (!upstreamResp) {
    throw new Error("No upstream response available");
  }

  return { resp: upstreamResp, retried: false, sentBody: input.upstreamBody };
}
