/**
 * Regression tests for the stall in `errorBodyPreview` (upstream-error-log.ts).
 *
 * An upstream 4xx body larger than `ERROR_BODY_PREVIEW_BYTES` (8192) used to
 * hang the handler indefinitely. The preview read to the limit and then
 * **awaited** `reader.cancel()` on its `response.clone()` branch — but
 * cancelling one branch of an undici response body's tee only settles once the
 * sibling branch has been drained, and the caller has not read the response
 * yet at that point. Awaiting it deadlocked for the rest of the request.
 *
 * The body is still fully readable afterwards, which is what the callers
 * depend on: the preview must never take the response with it.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";

import { logPipelineUpstreamError, logStandaloneUpstreamError } from "../upstream-error-log.js";
import { runOpenaiChatPipeline } from "../pipeline/runners/openai-chat.js";
import { createPipeline } from "../logger.js";
import { DEFAULT_CONFIG } from "../config.js";

/** Upstream that answers `status` with a `bodyBytes`-long body that then ends. */
async function startUpstream(status: number, bodyBytes: number) {
  const server = http.createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.write("x".repeat(bodyBytes));
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/chat/completions`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const HUNG = Symbol("HUNG");

/** Resolves to `HUNG` instead of hanging the suite when `p` never settles. */
function within<T>(p: Promise<T>, ms = 5_000): Promise<T | typeof HUNG> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<typeof HUNG>((resolve) => {
      timer = setTimeout(() => resolve(HUNG), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const BODY_16K = 16 * 1024;
const BODY_SMALL = 100;

describe("errorBodyPreview — upstream error body over the preview limit", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it("returns promptly and leaves the response readable", async () => {
    const upstream = await startUpstream(400, BODY_16K);
    cleanups.push(upstream.close);

    const resp = await fetch(upstream.url, { method: "POST", body: "{}" });
    expect(resp.status).toBe(400);

    const pipe = createPipeline(structuredClone(DEFAULT_CONFIG), "test-trace", "test-model");
    expect(await within(logPipelineUpstreamError(pipe, resp))).not.toBe(HUNG);

    // The branch cancel must not have taken the body with it.
    expect(await within(resp.text())).toBe("x".repeat(BODY_16K));
  }, 15_000);

  it("returns promptly on the standalone (systemUser) path too", async () => {
    const upstream = await startUpstream(400, BODY_16K);
    cleanups.push(upstream.close);

    const resp = await fetch(upstream.url, { method: "POST", body: "{}" });
    const out = await within(
      logStandaloneUpstreamError({
        response: resp,
        requestId: "test-request",
        upstreamUrl: upstream.url,
      }),
    );
    expect(out).not.toBe(HUNG);
  }, 15_000);

  it("still returns promptly for a body under the limit", async () => {
    // Control: the limit is what decides, not the 4xx status.
    const upstream = await startUpstream(400, BODY_SMALL);
    cleanups.push(upstream.close);

    const resp = await fetch(upstream.url, { method: "POST", body: "{}" });
    const pipe = createPipeline(structuredClone(DEFAULT_CONFIG), "test-trace", "test-model");
    expect(await within(logPipelineUpstreamError(pipe, resp))).not.toBe(HUNG);
    expect(await within(resp.text())).toBe("x".repeat(BODY_SMALL));
  }, 15_000);

  it.each([
    { stream: false, label: "non-stream" },
    { stream: true, label: "stream" },
  ])("does not stall the $label handler on a large upstream 4xx body", async ({ stream }) => {
    const upstream = await startUpstream(400, BODY_16K);
    cleanups.push(upstream.close);

    const config = structuredClone(DEFAULT_CONFIG);
    config.upstream.url = upstream.url;
    config.server.forwardTimeoutMs = 60_000;
    config.rateLimit = { tpm: 0, qpm: 0 };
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
      5_000,
    );

    expect(resp).not.toBe(HUNG);
    const response = resp as Response;
    expect(response.status).toBe(400);
    // The preview must never take the response with it: the 4xx body still
    // reaches the client.
    expect(await within(response.text())).toBe("x".repeat(BODY_16K));
  }, 20_000);
});
