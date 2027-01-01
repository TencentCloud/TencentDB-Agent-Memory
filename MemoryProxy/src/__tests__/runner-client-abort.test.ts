/**
 * Handler-level regression tests for issue #2194 — the two chat runners.
 *
 * The stage-level suite (`forward-with-retry-client-abort.test.ts`) stops at
 * `stageForwardWithRetry`. The code that actually turns a disconnect into a
 * 499 instead of a 502 + failure trace lives in the runners, and nothing used
 * to exercise it: deleting any of those catch blocks left CI green.
 *
 * These run the real runners on a real Hono app against a real local HTTP
 * upstream. No `initAuth` / `initSystemUsers` / `initLangfuse` / storage init
 * is called — leaving those module singletons uninitialised is what keeps the
 * suite hermetic (auth degrades to a pass-through, system-user registry is
 * empty, rate limiting short-circuits on the empty spaceId).
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Context } from "hono";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";

import { runOpenaiChatPipeline } from "../pipeline/runners/openai-chat.js";
import { runAnthropicPipeline } from "../pipeline/runners/anthropic.js";
import { DEFAULT_CONFIG } from "../config.js";
import type { ProxyConfig } from "../types.js";
import {
  CLIENT_GONE,
  settle,
  startUpstream,
  waitFor,
  type UpstreamProbe,
} from "./helpers/fake-upstream.js";

/**
 * `langfuseReportFailure` returns immediately while langfuse is uninitialised
 * (langfuse.ts `_enabled === false`), so asserting "no failure was reported"
 * without a spy would pass vacuously.
 */
const { reportFailure } = vi.hoisted(() => ({ reportFailure: vi.fn() }));
vi.mock("../langfuse.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../langfuse.js")>()),
  langfuseReportFailure: reportFailure,
}));

interface Route {
  name: string;
  path: string;
  body: Record<string, unknown>;
  /** `config.upstream.url` that makes `joinUrl` land on the fake upstream. */
  upstreamUrl: (base: string) => string;
  handler: (c: Context, config: ProxyConfig) => Promise<Response>;
}

const ROUTES: Route[] = [
  {
    name: "openai-chat",
    path: "/v1/chat/completions",
    body: { model: "test-model", messages: [{ role: "user", content: "hi" }] },
    // joinUrl returns the base verbatim when it already ends in /chat/completions.
    upstreamUrl: (base) => `${base}/chat/completions`,
    handler: runOpenaiChatPipeline,
  },
  {
    name: "anthropic",
    path: "/v1/messages",
    // Kept to model/max_tokens/messages: ccRequestRouting classifies other
    // shapes (e.g. an empty `tools` array) as a sidequery and skips stages.
    body: { model: "test-model", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
    upstreamUrl: (base) => base,
    handler: runAnthropicPipeline,
  },
];

function makeConfig(upstreamUrl: string): ProxyConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  config.upstream.url = upstreamUrl;
  // Large enough that the forward timeout is never what aborts the request.
  config.server.forwardTimeoutMs = 60_000;
  config.rateLimit = { tpm: 0, qpm: 0 };
  return config;
}

function mount(route: Route, upstream: UpstreamProbe): Hono {
  const config = makeConfig(route.upstreamUrl(upstream.url));
  const app = new Hono();
  app.post(route.path, (c) => route.handler(c, config));
  return app;
}

function post(
  app: Hono,
  route: Route,
  signal: AbortSignal,
  body: Record<string, unknown> = route.body,
): Promise<Response> {
  return app.fetch(
    new Request(`http://proxy.test${route.path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    }),
  ) as Promise<Response>;
}

describe.each(ROUTES)("$name — client disconnect answers 499 (#2194)", (route) => {
  const cleanups: Array<() => Promise<void>> = [];
  let stderr: MockInstance<typeof process.stderr.write>;

  /**
   * All three 499 branches return the same bare `Response(null, {status: 499})`,
   * so the status alone cannot tell them apart. Each branch logs a distinct
   * `CLIENT_ABORT` detail, and `pipeLog` writes every pipeline line to stderr —
   * that is what makes the coverage claim real rather than assumed.
   */
  const logged = (): string => stderr.mock.calls.map((call) => String(call[0])).join("");

  beforeEach(() => {
    reportFailure.mockClear();
    stderr = vi.spyOn(process.stderr, "write");
  });

  afterEach(async () => {
    stderr.mockRestore();
    while (cleanups.length) await cleanups.pop()!();
  });

  it("answers 499, not 502, when the client disconnects during the upstream body read", async () => {
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const controller = new AbortController();
    const pending = post(mount(route, upstream), route, controller.signal);
    pending.catch(() => { /* surfaced by the await below */ });

    // Drive the abort off the response head rather than a timer: how long the
    // stages before the forward take is not something to hard-code, and an
    // abort that lands a few ms early falls into the stage-level branch below
    // instead of the body read this test is about.
    await waitFor(() => logged().includes("← FORWARD status=200"), "the upstream response head");
    controller.abort(CLIENT_GONE);

    const resp = await pending;
    expect(resp.status).toBe(499);
    expect(resp.status).not.toBe(502);
    // An abandoned request is not an upstream outage: no failure trace.
    expect(reportFailure).not.toHaveBeenCalled();
    expect(logged()).toContain("during upstream body read");

    await settle();
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  }, 15_000);

  it("answers 499 when the client disconnects before the upstream sends headers", async () => {
    const upstream = await startUpstream({ headerDelayMs: 5_000 });
    cleanups.push(upstream.close);

    const controller = new AbortController();
    const pending = post(mount(route, upstream), route, controller.signal);
    pending.catch(() => { /* surfaced by the await below */ });

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    controller.abort(CLIENT_GONE);

    const resp = await pending;
    expect(resp.status).toBe(499);
    expect(reportFailure).not.toHaveBeenCalled();
    expect(logged()).toContain("upstream request aborted");

    await settle();
    // The request was issued — the client was still alive at handler entry.
    expect(upstream.hits()).toBe(1);
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  }, 15_000);

  it("answers 499 when the client disconnects during the 4xx error-body read", async () => {
    // 4xx + a body that never ends. `stageForwardWithRetry` awaits
    // `logPipelineUpstreamError`, whose `errorBodyPreview` holds the stage for
    // up to ERROR_BODY_READ_TIMEOUT_MS (2s) before the runner ever sees the
    // response — an abort inside that window is caught by the stage's own
    // post-forward check instead. Waiting for the preview to log is what makes
    // this land in the runner's error-body read deterministically.
    const upstream = await startUpstream({ status: 400, bodyMs: 60_000 });
    cleanups.push(upstream.close);

    const controller = new AbortController();
    const pending = post(mount(route, upstream), route, controller.signal, {
      ...route.body,
      stream: true,
    });
    pending.catch(() => { /* surfaced by the await below */ });

    await waitFor(() => logged().includes("UPSTREAM_ERROR"), "the upstream error-body preview");
    controller.abort(CLIENT_GONE);

    const resp = await pending;
    expect(resp.status).toBe(499);
    expect(reportFailure).not.toHaveBeenCalled();
    // Without this the test would silently pass while covering the stage-level
    // branch above.
    expect(logged()).toContain("during upstream error-body read");
    expect(logged()).not.toContain("upstream request aborted");

    await settle();
    expect(upstream.aborted()).toBe(true);
  }, 20_000);

  /**
   * Serve `app` on a real socket through @hono/node-server and return a client
   * request already sent. The in-process tests hand the handler a Request whose
   * signal we own, so they cannot prove the adapter actually aborts
   * `c.req.raw.signal` on a socket close — the chain the whole fix depends on.
   */
  async function serveAndPost(
    app: Hono,
    body: Record<string, unknown>,
  ): Promise<http.ClientRequest> {
    // serve() is typed as the http/http2 union; this is a plain http server.
    const server = serve({
      fetch: app.fetch,
      port: 0,
      hostname: "127.0.0.1",
      // Otherwise serve() redefines globalThis.Request/Response for the process.
      overrideGlobalObjects: false,
    }) as http.Server;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;

    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: route.path,
        method: "POST",
        headers: { "content-type": "application/json" },
      },
      (res) => res.resume(),
    );
    req.on("error", () => { /* ECONNRESET once we destroy it */ });
    req.end(JSON.stringify(body));
    return req;
  }

  it("aborts the upstream when the real client socket is destroyed", async () => {
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const req = await serveAndPost(mount(route, upstream), route.body);

    // Destroy only once the upstream has the request, so the disconnect is
    // guaranteed to land mid-response.
    await waitFor(() => upstream.hits() > 0, "the upstream request");
    req.destroy();

    await settle(800);
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
    // The 499 status is not observable here — the client is gone. The
    // in-process tests above assert it.
  }, 20_000);

  it("aborts the upstream stream when the real client socket is destroyed mid-stream", async () => {
    // The anthropic runner tees the upstream body and hands the second branch
    // to a detached consumer that never cancels it, so cancelling the client
    // branch alone would not stop upstream — the request signal is what does.
    const upstream = await startUpstream({ contentType: "text/event-stream" });
    cleanups.push(upstream.close);

    const req = await serveAndPost(mount(route, upstream), { ...route.body, stream: true });

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    req.destroy();

    await settle(800);
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  }, 20_000);
});
