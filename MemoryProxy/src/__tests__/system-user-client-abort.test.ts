/**
 * Handler-level regression tests for issue #2194 — the systemUser passthrough.
 *
 * This is the second upstream fetch on the chat routes and the one the
 * memory-core background-extraction client from the report actually uses, so
 * an abandoned extraction request must stop costing upstream tokens and must
 * not be reported as an upstream outage.
 *
 * `handleSystemUserPassthrough` takes its `match` as a parameter and never
 * consults the `systemUser.ts` registry, and a path without a spaceId
 * short-circuits the instance-upstream cache, so no init call and no module
 * mock is needed to reach it.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleSystemUserPassthrough } from "../systemUserPassthrough.js";
import { log } from "../report/log.js";
import { DEFAULT_CONFIG } from "../config.js";
import type { ProxyConfig } from "../types.js";
import type { SystemUserMatch } from "../systemUser.js";
import {
  CLIENT_GONE,
  settle,
  startUpstream,
  waitFor,
  type UpstreamProbe,
} from "./helpers/fake-upstream.js";

const PATH = "/v1/chat/completions";
const MATCH: SystemUserMatch = {
  name: "memory",
  userId: "sys-memory",
  displayName: "Memory Core extraction",
};
const BODY = { model: "test-model", messages: [{ role: "user", content: "hi" }] };

function makeConfig(upstreamUrl: string): ProxyConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  config.upstream.url = upstreamUrl;
  config.server.forwardTimeoutMs = 60_000;
  config.rateLimit = { tpm: 0, qpm: 0 };
  return config;
}

/**
 * `signal: "passed"` threads the caller's signal in (what the chat runners and
 * the utility entry do); `"fallback"` omits the argument so the handler reads
 * `c.req.raw.signal` itself.
 */
function mount(upstream: UpstreamProbe, signal: "passed" | "fallback" = "passed"): Hono {
  const config = makeConfig(upstream.url);
  const app = new Hono();
  app.post(PATH, (c) => {
    const clientSignal = c.req.raw.signal;
    return signal === "passed"
      ? handleSystemUserPassthrough(c, config, MATCH, BODY, clientSignal)
      : handleSystemUserPassthrough(c, config, MATCH, BODY);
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

const events = (spy: ReturnType<typeof vi.spyOn>): string[] =>
  spy.mock.calls.map((call) => String(call[0]));

describe("handleSystemUserPassthrough — client disconnect answers 499 (#2194)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  let info: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;
  let debug: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // `log` is a plain object literal, so spying replaces the method outright
    // and nothing reaches the (no-op) backend.
    info = vi.spyOn(log, "info");
    error = vi.spyOn(log, "error");
    debug = vi.spyOn(log, "debug");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length) await cleanups.pop()!();
  });

  it("answers 499 and logs client_aborted, not forward_failed, when the fetch is aborted", async () => {
    const upstream = await startUpstream({ headerDelayMs: 5_000 });
    cleanups.push(upstream.close);

    const controller = new AbortController();
    const pending = post(mount(upstream), controller.signal);
    pending.catch(() => { /* surfaced by the await below */ });

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    controller.abort(CLIENT_GONE);

    const resp = await pending;
    expect(resp.status).toBe(499);
    expect(events(info)).toContain("systemUser.client_aborted");
    // The whole point: an abandoned request is not an upstream outage.
    expect(events(error)).not.toContain("systemUser.forward_failed");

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

    // forward_done is logged once the fetch resolved and the upstream error
    // preview is past, i.e. the handler is about to read the body.
    await waitFor(
      () => events(debug).includes("systemUser.forward_done"),
      "the upstream response to be forwarded",
    );
    controller.abort(CLIENT_GONE);

    const resp = await pending;
    expect(resp.status).toBe(499);
    expect(events(info)).toContain("systemUser.client_aborted");
    expect(events(error)).not.toContain("systemUser.forward_failed");

    await settle();
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  }, 15_000);

  it("falls back to c.req.raw.signal when no client signal is passed in", async () => {
    const upstream = await startUpstream({ headerDelayMs: 5_000 });
    cleanups.push(upstream.close);

    const controller = new AbortController();
    const pending = post(mount(upstream, "fallback"), controller.signal);
    pending.catch(() => { /* surfaced by the await below */ });

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    controller.abort(CLIENT_GONE);

    const resp = await pending;
    expect(resp.status).toBe(499);
    expect(events(info)).toContain("systemUser.client_aborted");
    expect(events(error)).not.toContain("systemUser.forward_failed");
  }, 15_000);

  it("aborts the upstream when the real client socket is destroyed", async () => {
    // The fallback's production wiring: only @hono/node-server turns a socket
    // close into an abort on `c.req.raw.signal`, so this is the one shape that
    // proves the handler reads a signal that actually fires.
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const app = mount(upstream, "fallback");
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

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    req.destroy();

    await settle(800);
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  }, 20_000);

  it("still passes a normal response through untouched", async () => {
    const upstream = await startUpstream({ bodyMs: 0 });
    cleanups.push(upstream.close);

    const resp = await post(mount(upstream));
    expect(resp.status).toBe(200);
    expect(await resp.text()).toContain("done");
    expect(events(error)).not.toContain("systemUser.forward_failed");
  }, 15_000);
});
