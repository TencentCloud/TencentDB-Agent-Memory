/**
 * Regression tests for issue #2201 — upstream 4xx error bodies larger than the
 * error-preview limit (8 KiB) used to hang the request forever.
 *
 * `errorBodyPreview()` reads the preview from `response.clone()`, which tees
 * the body into two branches. Cancelling one branch of a tee only settles once
 * the other branch is cancelled as well, and the other branch is the response
 * the caller still has to read — so `await reader.cancel(...)` never resolved
 * and every 4xx over the limit parked the handler.
 *
 * The hang is only observable against a real HTTP upstream: a mocked `fetch`
 * does not produce a tee'd undici body with backpressure.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG } from "../config.js";
import type { ProxyConfig } from "../types.js";
import { runOpenaiChatPipeline } from "../pipeline/runners/openai-chat.js";
import { logPipelineUpstreamError, logStandaloneUpstreamError } from "../upstream-error-log.js";
import { createPipeline } from "../logger.js";
import { log } from "../report/log.js";

const PREVIEW_LIMIT_BYTES = 8192;
// Real-time budget: the old code never settles here (the cancel promise stays
// pending forever), while the fixed path finishes in single-digit milliseconds.
const SETTLE_MS = 1000;

interface ErrorUpstream {
  url: string;
  close: () => Promise<void>;
}

/**
 * Starts a local upstream that answers every request with `status` and the
 * given body. When `holdOpenMs` is set, the body is written but the response
 * is only ended after that delay (to model an upstream that keeps the error
 * body open).
 */
async function startErrorUpstream(opts: {
  status: number;
  body: string;
  holdOpenMs?: number;
}): Promise<ErrorUpstream> {
  const server = http.createServer((_req, res) => {
    res.writeHead(opts.status, { "content-type": "application/json" });
    res.write(opts.body);
    if (opts.holdOpenMs && opts.holdOpenMs > 0) {
      setTimeout(() => res.end(), opts.holdOpenMs);
    } else {
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms),
    ),
  ]);
}

function makeConfig(upstreamUrl: string): ProxyConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  config.upstream.url = upstreamUrl;
  config.server.forwardTimeoutMs = 60_000;
  config.rateLimit = { tpm: 0, qpm: 0 };
  return config;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("upstream error preview (#2201)", () => {
  it("logPipelineUpstreamError settles for an error body over the preview limit and keeps the body readable", async () => {
    const payload = "E".repeat(PREVIEW_LIMIT_BYTES * 2);
    const upstream = await startErrorUpstream({ status: 400, body: payload });
    cleanups.push(upstream.close);

    const resp = await fetch(upstream.url);
    expect(resp.status).toBe(400);

    const pipe = createPipeline(makeConfig(upstream.url), "req-2201-pipe", "test-model");
    const errorSpy = vi.spyOn(pipe, "error");

    await within(logPipelineUpstreamError(pipe, resp), SETTLE_MS, "logPipelineUpstreamError");

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const detail = String(errorSpy.mock.calls[0][1]);
    expect(detail).toContain("status=400");
    expect(detail).toContain("EEEE");
    expect(detail).toContain("[truncated]");

    // The preview reads from a clone: the caller's copy must still be complete.
    await expect(resp.text()).resolves.toBe(payload);
  });

  it("logStandaloneUpstreamError settles for an error body over the preview limit and keeps the body readable", async () => {
    const payload = "S".repeat(PREVIEW_LIMIT_BYTES * 2);
    const upstream = await startErrorUpstream({ status: 422, body: payload });
    cleanups.push(upstream.close);

    const resp = await fetch(upstream.url);
    const errorSpy = vi.spyOn(log, "error").mockImplementation(() => {});

    await within(
      logStandaloneUpstreamError({
        response: resp,
        requestId: "req-2201-standalone",
        upstreamUrl: upstream.url,
      }),
      SETTLE_MS,
      "logStandaloneUpstreamError",
    );

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = errorSpy.mock.calls[0][1] as Record<string, unknown>;
    expect(logged.status).toBe(422);
    expect(String(logged.body)).toContain("SSSS");
    expect(String(logged.body)).toContain("[truncated]");
    errorSpy.mockRestore();

    await expect(resp.text()).resolves.toBe(payload);
  });

  it("still bounds an error body that stays open (preview timeout)", async () => {
    const upstream = await startErrorUpstream({
      status: 400,
      body: '{"error":"still streaming"',
      holdOpenMs: 10_000,
    });
    cleanups.push(upstream.close);

    const resp = await fetch(upstream.url);
    const pipe = createPipeline(makeConfig(upstream.url), "req-2201-open", "test-model");
    const errorSpy = vi.spyOn(pipe, "error");

    await within(logPipelineUpstreamError(pipe, resp), SETTLE_MS + 2500, "open-body preview");

    expect(String(errorSpy.mock.calls[0][1])).toContain("[preview timed out]");
  });

  it("still logs a small error body without truncation", async () => {
    const payload = '{"error":"small"}';
    const upstream = await startErrorUpstream({ status: 400, body: payload });
    cleanups.push(upstream.close);

    const resp = await fetch(upstream.url);
    const pipe = createPipeline(makeConfig(upstream.url), "req-2201-small", "test-model");
    const errorSpy = vi.spyOn(pipe, "error");

    await within(logPipelineUpstreamError(pipe, resp), SETTLE_MS, "small-body preview");

    const detail = String(errorSpy.mock.calls[0][1]);
    expect(detail).toContain(payload);
    expect(detail).not.toContain("[truncated]");
    expect(detail).not.toContain("[preview timed out]");
    await expect(resp.text()).resolves.toBe(payload);
  });

  it.each([
    ["non-stream", false],
    ["stream", true],
  ])("runOpenaiChatPipeline answers an upstream 4xx over the preview limit (%s)", async (_label, stream) => {
    const payload = JSON.stringify({ error: { message: "V".repeat(PREVIEW_LIMIT_BYTES * 2) } });
    const upstream = await startErrorUpstream({ status: 400, body: payload });
    cleanups.push(upstream.close);

    const config = makeConfig(`${upstream.url}/chat/completions`);
    const app = new Hono();
    app.post("/v1/chat/completions", (c) => runOpenaiChatPipeline(c, config));

    const resp = await within(
      app.fetch(
        new Request("http://proxy.test/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "test-model",
            stream,
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      ) as Promise<Response>,
      SETTLE_MS,
      `runOpenaiChatPipeline (stream=${stream})`,
    );

    expect(resp.status).toBe(400);
    const text = await within(resp.text(), SETTLE_MS, "client response body");
    expect(text).toBe(payload);
  });
});
