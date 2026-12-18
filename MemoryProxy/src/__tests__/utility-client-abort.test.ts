/**
 * Handler-level regression tests for issue #2194 — the utility runner.
 *
 * `runUtilityPipeline` has its own upstream fetch, separate from the chat
 * runners' `stageForwardWithRetry`, and it used to bound that fetch with the
 * forward timeout alone: a client that disconnected left the auxiliary
 * endpoint generating and billing upstream tokens to completion. It now merges
 * the downstream client signal in, and both the fetch and the body read answer
 * 499 instead of 502.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Context } from "hono";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runUtilityPipeline } from "../pipeline/runners/utility.js";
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
 * `stageAuth` is a real auth-service round trip in production, and that round
 * trip is precisely the window the entry-point capture of `c.req.raw.signal`
 * exists to cover: @hono/node-server creates the request's AbortController
 * lazily on first materialising access, and its `outgoing.on("close")` hook can
 * only abort a controller that already exists. With auth uninitialised the
 * real stage returns instantly, so the delay is what lets a real-socket test
 * disconnect *during* auth.
 */
const authDelay = vi.hoisted(() => ({ ms: 0 }));
vi.mock("../pipeline/stages/auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pipeline/stages/auth.js")>();
  return {
    ...actual,
    stageAuth: async (c: Context, mode: Parameters<typeof actual.stageAuth>[1]) => {
      if (authDelay.ms > 0) await new Promise((resolve) => setTimeout(resolve, authDelay.ms));
      return actual.stageAuth(c, mode);
    },
  };
});

// A registered auxiliary endpoint with no spaceId: `matchWhitelistEndpoint`
// matches it, and the missing spaceId keeps the instance-upstream cache and the
// rate limiter off the network.
const PATH = "/v1/embeddings";
const BODY = { model: "test-model", input: "hello" };

function makeConfig(upstreamUrl: string): ProxyConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  config.upstream.url = upstreamUrl;
  // Large enough that the forward timeout is never what aborts the request.
  config.server.forwardTimeoutMs = 60_000;
  config.rateLimit = { tpm: 0, qpm: 0 };
  return config;
}

/** `capture` lets a real-socket test read the Response the handler produced. */
function mount(upstream: UpstreamProbe, capture?: { resp?: Response }): Hono {
  const config = makeConfig(upstream.url);
  const app = new Hono();
  app.post(PATH, async (c) => {
    const resp = await runUtilityPipeline(c, config);
    if (capture) capture.resp = resp;
    return resp;
  });
  return app;
}

function post(app: Hono, signal?: AbortSignal): Promise<Response> {
  return app.fetch(
    new Request(`http://proxy.test${PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(BODY),
      ...(signal ? { signal } : {}),
    }),
  ) as Promise<Response>;
}

describe("runUtilityPipeline — client disconnect aborts upstream (#2194)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    authDelay.ms = 0;
    while (cleanups.length) await cleanups.pop()!();
  });

  it("answers 499, not 502, when the fetch is aborted while headers are pending", async () => {
    const upstream = await startUpstream({ headerDelayMs: 5_000 });
    cleanups.push(upstream.close);

    const controller = new AbortController();
    const pending = post(mount(upstream), controller.signal);
    pending.catch(() => { /* surfaced by the await below */ });

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    controller.abort(CLIENT_GONE);

    const resp = await pending;
    expect(resp.status).toBe(499);
    expect(resp.status).not.toBe(502);

    await settle();
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  }, 15_000);

  it("answers 499 when the client disconnects during the response body read", async () => {
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const controller = new AbortController();
    const pending = post(mount(upstream), controller.signal);
    pending.catch(() => { /* surfaced by the await below */ });

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    controller.abort(CLIENT_GONE);

    const resp = await pending;
    expect(resp.status).toBe(499);

    await settle();
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  }, 15_000);

  it("never reaches the upstream when the client is already gone", async () => {
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const controller = new AbortController();
    controller.abort(CLIENT_GONE);

    const resp = await post(mount(upstream), controller.signal);
    expect(resp.status).toBe(499);
    // Nothing to bill: undici rejects an already-aborted fetch without
    // connecting.
    expect(upstream.hits()).toBe(0);
  }, 15_000);

  it("still passes a normal response through untouched", async () => {
    const upstream = await startUpstream({ bodyMs: 0 });
    cleanups.push(upstream.close);

    const resp = await post(mount(upstream));
    expect(resp.status).toBe(200);
    expect(upstream.hits()).toBe(1);
    expect(await resp.text()).toContain("done");
  }, 15_000);

  it("still aborts when the client disconnects during stageAuth's round trip", async () => {
    // The one case an in-process Request cannot cover: `runUtilityPipeline`
    // reads `c.req.raw.signal` before `await stageAuth`, and only the real
    // adapter can show what happens if that read moves below the await.
    authDelay.ms = 600;
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const capture: { resp?: Response } = {};
    const app = mount(upstream, capture);
    // serve() is typed as the http/http2 union; this is a plain http server.
    const server = serve({
      fetch: app.fetch,
      port: 0,
      hostname: "127.0.0.1",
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
        path: PATH,
        method: "POST",
        headers: { "content-type": "application/json" },
      },
      (res) => res.resume(),
    );
    req.on("error", () => { /* ECONNRESET once we destroy it */ });
    req.end(JSON.stringify(BODY));

    // The handler is parked in stageAuth here; nothing before the forward has
    // materialised the Request.
    await settle(150);
    req.destroy();

    await waitFor(() => capture.resp !== undefined, "the handler to finish", 5_000);
    expect(capture.resp!.status).toBe(499);
    // The signal was already aborted before the forward, so no upstream request
    // was ever issued.
    expect(upstream.hits()).toBe(0);
    expect(upstream.completed()).toBe(false);
  }, 20_000);
});
