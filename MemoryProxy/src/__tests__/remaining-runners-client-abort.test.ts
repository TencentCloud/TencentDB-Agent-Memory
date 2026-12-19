/**
 * Handler-level regression tests for issue #2200 — the three runners that
 * #2195 deliberately left out: `direct`, `codex` and `workbuddy`.
 *
 * Each still attached only `AbortSignal.timeout(forwardTimeoutMs)` to its
 * upstream fetch, so a client that disconnected left the upstream request
 * generating and billing tokens to completion and the response was discarded.
 *
 * These run the real runners on a real Hono app against a real local HTTP
 * upstream. No `initAuth` / `initSystemUsers` / `initLangfuse` / storage init
 * is called — leaving those module singletons uninitialised is what keeps the
 * suite hermetic.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Context } from "hono";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";

import { runDirectPipeline } from "../pipeline/runners/direct.js";
import { runCodexPipeline } from "../pipeline/runners/codex.js";
import { runWorkbuddyPipeline } from "../pipeline/runners/workbuddy.js";
import { log } from "../report/log.js";
import * as logger from "../logger.js";
import * as creditStage from "../pipeline/stages/credit.js";
import * as archiveStage from "../pipeline/stages/archive.js";
import * as sessionInitStage from "../pipeline/stages/session-init-orchestrate.js";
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
 * (`_enabled === false`), so asserting "no failure was reported" without a spy
 * would pass vacuously.
 */
const { reportFailure } = vi.hoisted(() => ({ reportFailure: vi.fn() }));
vi.mock("../langfuse.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../langfuse.js")>()),
  langfuseReportFailure: reportFailure,
}));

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

function makeConfig(upstreamUrl: string): ProxyConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  config.upstream.url = upstreamUrl;
  // Large enough that the forward timeout is never what aborts the request.
  config.server.forwardTimeoutMs = 60_000;
  config.rateLimit = { tpm: 0, qpm: 0 };
  return config;
}

function mount(
  path: string,
  handler: (c: Context, config: ProxyConfig) => Promise<Response>,
  upstream: UpstreamProbe,
  capture?: { resp?: Response },
): Hono {
  const config = makeConfig(upstream.url);
  const app = new Hono();
  app.post(path, async (c) => {
    const resp = await handler(c, config);
    if (capture) capture.resp = resp;
    return resp;
  });
  return app;
}

function post(app: Hono, path: string, body: unknown, signal: AbortSignal): Promise<Response> {
  return app.fetch(
    new Request(`http://proxy.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    }),
  ) as Promise<Response>;
}

const cleanups: Array<() => Promise<void>> = [];
let stderr: MockInstance<typeof process.stderr.write>;
let logError: MockInstance<typeof log.error>;
let logInfo: MockInstance<typeof log.info>;
let logWarn: MockInstance<typeof log.warn>;

/**
 * The 499 branches return a bare `Response(null, {status: 499})`, so the status
 * alone cannot tell them apart. Each logs a distinct `CLIENT_ABORT` detail and
 * `pipeLog` writes every pipeline line to stderr — that is what makes the
 * coverage claim real rather than assumed.
 */
const logged = (): string => stderr.mock.calls.map((call) => String(call[0])).join("");
const events = (
  spy: MockInstance<typeof log.error> | MockInstance<typeof log.info> | MockInstance<typeof log.warn>,
): string[] => spy.mock.calls.map((call) => String(call[0]));

beforeEach(() => {
  reportFailure.mockClear();
  stderr = vi.spyOn(process.stderr, "write");
  logError = vi.spyOn(log, "error");
  logInfo = vi.spyOn(log, "info");
  logWarn = vi.spyOn(log, "warn");
});

afterEach(async () => {
  authDelay.ms = 0;
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

/** Serve `app` on a real socket through @hono/node-server and return its port. */
async function serveApp(app: Hono): Promise<number> {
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
  return (server.address() as AddressInfo).port;
}

/** Send a complete request over a real socket. */
async function serveAndPost(
  app: Hono,
  path: string,
  body: unknown,
): Promise<http.ClientRequest> {
  const port = await serveApp(app);
  const req = http.request(
    {
      host: "127.0.0.1",
      port,
      path,
      method: "POST",
      headers: { "content-type": "application/json" },
    },
    (res) => res.resume(),
  );
  req.on("error", () => { /* ECONNRESET once we destroy it */ });
  req.end(JSON.stringify(body));
  return req;
}

/**
 * Announce a 4 KiB body and send only 10 bytes, so the handler is parked
 * reading the *request* body when the socket is destroyed. This is the shape
 * that makes `c.req.json()` / `c.req.arrayBuffer()` reject with
 * `Error: aborted`.
 */
async function serveAndPostPartial(
  app: Hono,
  path: string,
): Promise<http.ClientRequest> {
  const port = await serveApp(app);
  const req = http.request(
    {
      host: "127.0.0.1",
      port,
      path,
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "4096" },
    },
    (res) => res.resume(),
  );
  req.on("error", () => { /* ECONNRESET once we destroy it */ });
  req.write("x".repeat(10));
  return req;
}

// ── codex / workbuddy ───────────────────────────────────────────────────────
// Both forward through their own `forwardToUpstream`, both read the non-SSE
// body with an unguarded `upstreamResp.text()`, and both report a langfuse
// failure on the path an abandoned request used to take.

interface ChatRoute {
  name: string;
  path: string;
  body: Record<string, unknown>;
  handler: (c: Context, config: ProxyConfig) => Promise<Response>;
}

const CHAT_ROUTES: ChatRoute[] = [
  {
    name: "codex",
    path: "/v1/responses",
    body: { model: "test-model", input: [{ role: "user", content: "hi" }] },
    handler: runCodexPipeline,
  },
  {
    name: "workbuddy",
    path: "/v1/responses",
    body: { model: "test-model", input: [{ role: "user", content: "hi" }] },
    handler: runWorkbuddyPipeline,
  },
];

describe.each(CHAT_ROUTES)("$name — client disconnect answers 499 (#2200)", (route) => {
  it("answers 499, not 502, when the client disconnects during the upstream body read", async () => {
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const controller = new AbortController();
    const pending = post(mount(route.path, route.handler, upstream), route.path, route.body, controller.signal);
    pending.catch(() => { /* surfaced by the await below */ });

    // Drive the abort off the response head rather than a timer: an abort that
    // lands a few ms early falls into the stage-level branch instead.
    await waitFor(() => logged().includes("← FORWARD status=200"), "the upstream response head");
    controller.abort(CLIENT_GONE);

    const resp = await pending;
    expect(resp.status).toBe(499);
    expect(resp.status).not.toBe(502);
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
    const pending = post(mount(route.path, route.handler, upstream), route.path, route.body, controller.signal);
    pending.catch(() => { /* surfaced by the await below */ });

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    controller.abort(CLIENT_GONE);

    const resp = await pending;
    expect(resp.status).toBe(499);
    expect(reportFailure).not.toHaveBeenCalled();
    expect(logged()).toContain("upstream request aborted");

    await settle();
    expect(upstream.hits()).toBe(1);
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  }, 15_000);

  it("aborts the upstream when the real client socket is destroyed", async () => {
    // The in-process tests hand the handler a Request whose signal we own, so
    // they cannot prove the adapter actually aborts `c.req.raw.signal` on a
    // socket close — the chain the whole fix depends on.
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const req = await serveAndPost(mount(route.path, route.handler, upstream), route.path, route.body);

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    req.destroy();

    await settle(800);
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  }, 20_000);

  it("does not report the stream tap as an error when the client disconnects mid-stream", async () => {
    // The runner tees the upstream body and hands the second branch to a
    // detached consumer that never cancels it, so cancelling the client branch
    // alone does not stop upstream — the request signal is what does. The tap
    // then rejects by design and must not be reported as a stream error, and
    // must not write a usage row for a response nobody read.
    const upstream = await startUpstream({ contentType: "text/event-stream" });
    cleanups.push(upstream.close);

    const controller = new AbortController();
    const resp = await post(
      mount(route.path, route.handler, upstream),
      route.path,
      route.body,
      controller.signal,
    );
    expect(resp.status).toBe(200);

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    controller.abort(CLIENT_GONE);

    await settle(500);
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
    expect(logged()).not.toContain("CODEX_TAP");
    expect(logged()).not.toContain("WORKBUDDY_STREAM_ERR");
    expect(logged()).toContain("CLIENT_ABORT");
    expect(reportFailure).not.toHaveBeenCalled();
  }, 20_000);

  it("answers 499 when the client disconnects mid-upload, before any upstream request", async () => {
    // `stageParseBody` swallows every `c.req.json()` failure into
    // `invalid_json`, so a client that left mid-upload used to be answered with
    // a 400 "Invalid JSON body".
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const capture: { resp?: Response } = {};
    const req = await serveAndPostPartial(
      mount(route.path, route.handler, upstream, capture),
      route.path,
    );

    await settle(200);
    req.destroy();

    await waitFor(() => capture.resp !== undefined, "the handler to finish", 5_000);
    expect(capture.resp!.status).toBe(499);
    expect(upstream.hits()).toBe(0);
  }, 20_000);

  it("still aborts when the client disconnects during stageAuth's round trip", async () => {
    // The one case an in-process Request cannot cover: the runner reads
    // `c.req.raw.signal` before `await stageAuth`, and only the real adapter can
    // show what happens if that read moves below the await.
    authDelay.ms = 600;
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const capture: { resp?: Response } = {};
    const req = await serveAndPost(
      mount(route.path, route.handler, upstream, capture),
      route.path,
      route.body,
    );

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

// ── direct ──────────────────────────────────────────────────────────────────
// Two independent fetch sites: an unobserved passthrough branch that forwards
// the client's streaming request body, and an observed branch.

describe("direct — client disconnect answers 499 (#2200)", () => {
  const OBSERVED_PATH = "/direct/v1/messages";
  const OBSERVED_BODY = { model: "test-model", max_tokens: 16, messages: [{ role: "user", content: "hi" }] };
  const PASSTHROUGH_PATH = "/direct/v1/other";
  const PASSTHROUGH_BODY = { anything: true };

  it("slow observed upload preserves the fetch timeout budget", async () => {
    const upstream = await startUpstream({ bodyMs: 1 });
    cleanups.push(upstream.close);
    const config = makeConfig(upstream.url);
    config.server.forwardTimeoutMs = 250;
    let started = false;
    const app = new Hono();
    app.post(OBSERVED_PATH, (c) => {
      started = true;
      return runDirectPipeline(c, config);
    });
    const port = await serveApp(app);
    const body = JSON.stringify(OBSERVED_BODY);
    const req = http.request({
      host: "127.0.0.1", port, path: OBSERVED_PATH, method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    });
    cleanups.push(async () => { req.destroy(); });
    const response = new Promise<number>((resolve, reject) => {
      req.on("error", reject);
      req.on("response", (res) => {
        res.on("error", reject);
        res.on("end", () => resolve(res.statusCode!));
        res.resume();
      });
    });
    response.catch(() => { /* surfaced by the await below */ });
    req.write(body.slice(0, 1));
    await waitFor(() => started, "the Direct handler to start");
    // Exceed the forwarding budget while still reading the inbound request.
    await settle(400);
    expect(upstream.hits()).toBe(0);
    req.end(body.slice(1));
    expect(await response).toBe(200);
    expect(upstream.hits()).toBe(1);
  });

  it("partial streaming passthrough disconnect tears down upstream without retry", async () => {
    let hits = 0;
    let received = false;
    let aborted = false;
    const server = http.createServer((req, res) => {
      hits++;
      req.on("data", () => { received = true; });
      res.on("close", () => { aborted = !res.writableFinished; });
      // No response: fetch must remain pending until the upload disconnects.
    });
    cleanups.push(() => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const config = makeConfig(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const capture: { resp?: Response } = {};
    const app = new Hono();
    app.post(PASSTHROUGH_PATH, async (c) => {
      capture.resp = await runDirectPipeline(c, config);
      return capture.resp;
    });
    const req = await serveAndPostPartial(app, PASSTHROUGH_PATH);
    cleanups.push(async () => { req.destroy(); });
    await waitFor(() => received, "partial upload bytes at upstream");
    req.destroy();
    await waitFor(() => capture.resp !== undefined && aborted, "handler and upstream teardown");
    expect(capture.resp!.status).toBe(499);
    expect(hits).toBe(1);
    expect(events(logError)).not.toContain("【P0】direct.forward_failed");
  });

  it.each([OBSERVED_PATH, PASSTHROUGH_PATH])(
    "real timeout still answers 502 without disconnect on %s",
    async (path) => {
      const upstream = await startUpstream({ headerDelayMs: 5_000 });
      cleanups.push(upstream.close);
      const config = makeConfig(upstream.url);
      config.server.forwardTimeoutMs = 250;
      const app = new Hono();
      app.post(path, (c) => runDirectPipeline(c, config));
      const controller = new AbortController();
      const resp = await post(app, path, OBSERVED_BODY, controller.signal);
      expect(resp.status).toBe(502);
      expect(controller.signal.aborted).toBe(false);
      await waitFor(() => upstream.aborted(), "timeout teardown");
      expect(upstream.hits()).toBe(1);
      expect(events(logInfo)).not.toContain("direct.client_aborted");
    },
  );

  it("answers 499 in the observed branch when the client disconnects during the body read", async () => {
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const controller = new AbortController();
    const pending = post(mount(OBSERVED_PATH, runDirectPipeline, upstream), OBSERVED_PATH, OBSERVED_BODY, controller.signal);
    pending.catch(() => { /* surfaced by the await below */ });

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    controller.abort(CLIENT_GONE);

    const resp = await pending;
    expect(resp.status).toBe(499);
    // An abandoned request is not a 【P0】 upstream outage.
    expect(events(logError)).not.toContain("【P0】direct.forward_failed");
    expect(events(logInfo)).toContain("direct.client_aborted");

    await settle();
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  }, 15_000);

  it("answers 499 in the observed branch when the fetch is aborted before headers", async () => {
    // The body-read case above exercises the guarded `arrayBuffer()`; this one
    // exercises the observed branch's fetch catch, which nothing else reaches.
    const upstream = await startUpstream({ headerDelayMs: 5_000 });
    cleanups.push(upstream.close);

    const controller = new AbortController();
    const pending = post(mount(OBSERVED_PATH, runDirectPipeline, upstream), OBSERVED_PATH, OBSERVED_BODY, controller.signal);
    pending.catch(() => { /* surfaced by the await below */ });

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    controller.abort(CLIENT_GONE);

    const resp = await pending;
    expect(resp.status).toBe(499);
    expect(events(logError)).not.toContain("【P0】direct.forward_failed");
    expect(events(logInfo)).toContain("direct.client_aborted");

    await settle();
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  }, 15_000);

  it("answers 499 in the unobserved passthrough branch when the fetch is aborted", async () => {
    const upstream = await startUpstream({ headerDelayMs: 5_000 });
    cleanups.push(upstream.close);

    const controller = new AbortController();
    const pending = post(mount(PASSTHROUGH_PATH, runDirectPipeline, upstream), PASSTHROUGH_PATH, PASSTHROUGH_BODY, controller.signal);
    pending.catch(() => { /* surfaced by the await below */ });

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    controller.abort(CLIENT_GONE);

    const resp = await pending;
    expect(resp.status).toBe(499);
    expect(events(logError)).not.toContain("【P0】direct.forward_failed");
    expect(events(logInfo)).toContain("direct.client_aborted");

    await settle();
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  }, 15_000);

  it("does not report the stream tap as an error when the client disconnects mid-stream", async () => {
    // Same tee hazard as the chat runners: the tap branch is handed to a
    // detached consumer that never cancels it.
    const upstream = await startUpstream({ contentType: "text/event-stream" });
    cleanups.push(upstream.close);

    const controller = new AbortController();
    const resp = await post(
      mount(OBSERVED_PATH, runDirectPipeline, upstream),
      OBSERVED_PATH,
      { ...OBSERVED_BODY, stream: true },
      controller.signal,
    );
    expect(resp.status).toBe(200);

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    controller.abort(CLIENT_GONE);

    await settle(500);
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
    expect(events(logWarn)).not.toContain("direct.stream_read_failed");
    expect(events(logInfo)).toContain("direct.stream_consume_aborted");
  }, 20_000);

  it("answers 499 when the client disconnects mid-upload, before any upstream request", async () => {
    // `await c.req.arrayBuffer()` rejects with `Error: aborted` when the client
    // leaves mid-upload; unguarded, that escapes the handler as a 500.
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const capture: { resp?: Response } = {};
    const req = await serveAndPostPartial(
      mount(OBSERVED_PATH, runDirectPipeline, upstream, capture),
      OBSERVED_PATH,
    );

    await settle(200);
    req.destroy();

    await waitFor(() => capture.resp !== undefined, "the handler to finish", 5_000);
    expect(capture.resp!.status).toBe(499);
    expect(upstream.hits()).toBe(0);
  }, 20_000);

  it("aborts the upstream when the real client socket is destroyed", async () => {
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const req = await serveAndPost(mount(OBSERVED_PATH, runDirectPipeline, upstream), OBSERVED_PATH, OBSERVED_BODY);

    await waitFor(() => upstream.hits() > 0, "the upstream request");
    req.destroy();

    await settle(800);
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  }, 20_000);
});

describe("disconnect during error preview or before SSE EOF (#2200)", () => {
  const routes = [
    ...CHAT_ROUTES,
    { name: "direct Anthropic", path: "/direct/v1/messages", handler: runDirectPipeline },
    { name: "direct OpenAI", path: "/direct/v1/chat/completions", handler: runDirectPipeline },
  ];
  const body = { model: "test-model", stream: true, messages: [], input: [] };

  it.each([...routes, { name: "passthrough", path: "/direct/v1/other", handler: runDirectPipeline }])(
    "$name stops before returning a disturbed error body", async (route) => {
      const upstream = await startUpstream({ status: 503, contentType: "text/event-stream" });
      cleanups.push(upstream.close);
      // Wait for the preview to start reading the clone, not just for upstream headers.
      const clone = vi.spyOn(Response.prototype, "clone");
      const capture: { resp?: Response } = {};
      const req = await serveAndPost(mount(route.path, route.handler, upstream, capture), route.path, body);
      await waitFor(() => clone.mock.calls.length > 0, "error preview");
      req.destroy();
      await waitFor(() => capture.resp !== undefined && upstream.aborted(), "disconnect handling");
      expect(capture.resp!.status).toBe(499);
      expect(upstream.hits()).toBe(1);
      expect(reportFailure).not.toHaveBeenCalled();
    },
  );

  it.each(routes)("$name records usage once if the client closes after the terminal event", async (route) => {
    const usage = { input_tokens: 2, output_tokens: 1 };
    const prefix = route.name === "direct Anthropic"
      ? `data: ${JSON.stringify({ type: "message_delta", usage })}\n\ndata: {"type":"message_stop"}\n\n`
      : route.name === "direct OpenAI"
        ? `data: ${JSON.stringify({ usage, choices: [] })}\n\ndata: [DONE]\n\n`
        : `data: ${JSON.stringify({ type: "response.completed", response: { usage } })}\n\n`;
    const upstream = await startUpstream({ contentType: "text/event-stream", prefix });
    cleanups.push(upstream.close);
    const write = vi.spyOn(logger, "writeLog").mockImplementation(() => {});
    const app = mount(route.path, route.handler, upstream);
    const port = await serveApp(app);
    let received = "";
    const req = http.request({
      host: "127.0.0.1", port, path: route.path, method: "POST",
      headers: { "content-type": "application/json" },
    }, (res) => res.on("data", (chunk) => { received += chunk; }));
    req.on("error", () => { /* reset on disconnect */ });
    cleanups.push(async () => { req.destroy(); });
    req.end(JSON.stringify(body));
    await waitFor(() => received.includes(prefix.trim()), "terminal event at client");
    req.destroy();
    await waitFor(() => upstream.aborted(), "upstream close before EOF");
    const usageRows = () => write.mock.calls.filter((call) => call[1].event === "usage");
    await waitFor(() => usageRows().length > 0, "usage reporting");
    expect(usageRows()).toHaveLength(1);
    expect(upstream.completed()).toBe(false);
  });
});

// #2207: an aborted signal does not establish the cause of a failed tap read.
describe("SSE tap error provenance (#2207)", () => {
  const routes = [
    ...CHAT_ROUTES,
    { name: "direct Anthropic", path: "/direct/v1/messages", handler: runDirectPipeline },
    { name: "direct OpenAI", path: "/direct/v1/chat/completions", handler: runDirectPipeline },
  ];
  function controlledSse() {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(c) { source = c; } });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(body, {
      headers: { "content-type": "text/event-stream" },
    }));
    return source;
  }
  const cases = [
    { name: "independent I/O plus disconnect", kind: "io", abort: "hono", fault: true },
    { name: "independent SyntaxError plus disconnect", kind: "syntax", abort: "hono", fault: true },
    { name: "distinct same-name AbortErrors", kind: "abort", abort: "default", fault: true },
    { name: "independent AbortError plus falsy null reason", kind: "abort", abort: "null", fault: true },
    { name: "exact Hono string cancellation", kind: "reason", abort: "hono", fault: false },
    { name: "exact default DOMException cancellation", kind: "reason", abort: "default", fault: false },
    { name: "normal EOF", kind: "eof", abort: "none", fault: false },
    { name: "I/O while connected", kind: "io", abort: "none", fault: true },
    { name: "SyntaxError while connected", kind: "syntax", abort: "none", fault: true },
  ];
  describe.each(routes)("$name", (route) => {
    it.each([false, true])("content before terminal=%s preserves accounting boundaries", async (terminal) => {
      const direct = route.name.startsWith("direct");
      const write = vi.spyOn(logger, "writeLog").mockImplementation(() => {});
      const credit = vi.spyOn(creditStage, "stageCredit").mockResolvedValue({ attempted: false, ok: false });
      const archive = vi.spyOn(archiveStage, "stageArchive").mockResolvedValue();
      // Empty user_id keeps capability lookup local while enabling archive context.
      vi.spyOn(sessionInitStage, "stageSessionInitOrchestrate").mockResolvedValue({
        proceed: true, response: null, wentThroughStateMachine: false,
        initResult: { intercepted: false, sessionInfo: { session_id: "session-test", user_id: "", team_id: "test", agent_id: "agent" } },
      });
      const source = controlledSse();
      const config = makeConfig("http://upstream.test");
      config.sessionInit.enabled = true;
      const app = new Hono();
      app.post(route.path, (c) => route.handler(c, config));
      const client = new AbortController();
      const response = await app.fetch(new Request(`http://proxy.test${route.path}`, {
        method: "POST", headers: { "content-type": "application/json", "session-id": "session-test" },
        body: JSON.stringify({ model: "test-model", stream: true, messages: [], input: [] }),
        signal: client.signal,
      }));
      const usage = { input_tokens: 2, output_tokens: 1 };
      const frames = route.name === "direct Anthropic"
        ? [{ type: "content_block_delta", delta: { type: "text_delta", text: "hello" } },
          { type: "message_delta", usage }, ...(terminal ? [{ type: "message_stop" }] : [])]
        : route.name === "direct OpenAI"
          ? [{ choices: [{ delta: { content: "hello" } }], usage }, ...(terminal ? ["[DONE]"] : [])]
          : [{ type: "response.output_text.delta", delta: "hello" },
            ...(terminal ? [{ type: "response.completed", response: { output: [], status: "completed", usage } }]
              : route.name === "workbuddy" ? [{ type: "response.output_item.done", usage }] : [])];
      const prefix = frames.map((frame) => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`).join("");
      const reader = response.body!.getReader();
      source.enqueue(new TextEncoder().encode(prefix));
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(prefix);
      const fault = new Error("independent fault after hello");
      source.error(fault);
      client.abort(CLIENT_GONE);
      await expect(reader.read()).rejects.toBe(fault);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (direct) {
        expect.soft(logWarn).toHaveBeenCalledWith("direct.stream_read_failed",
          expect.objectContaining({ error: String(fault) }));
        expect.soft(events(logInfo)).not.toContain("direct.stream_consume_aborted");
      } else {
        expect.soft(logged()).toContain(route.name === "codex" ? "CODEX_TAP" : "WORKBUDDY_STREAM_ERR");
        expect.soft(logged()).toContain(fault.message);
        expect.soft(logged()).not.toContain("CLIENT_ABORT");
      }
      expect.soft(write.mock.calls.filter((call) => call[1].event === "usage")).toHaveLength(terminal ? 1 : 0);
      expect.soft(credit).toHaveBeenCalledTimes(!direct && terminal ? 1 : 0);
      expect.soft(archive).toHaveBeenCalledTimes(!direct && terminal ? 1 : 0);
    });

    it("real HTTP null cancellation after content", async () => {
      const prefix = 'data: {"type":"response.output_text.delta","delta":"hello"}\n\n';
      const upstream = await startUpstream({ contentType: "text/event-stream", prefix });
      cleanups.push(upstream.close);
      const client = new AbortController();
      const response = await post(mount(route.path, route.handler, upstream), route.path,
        { model: "test-model", stream: true, messages: [], input: [] }, client.signal);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(prefix);
      client.abort(null);
      // The real upstream may have queued trickle bytes before cancellation.
      await expect((async () => {
        while (!(await reader.read()).done) { /* drain until rejection */ }
      })()).rejects.toBeInstanceOf(Error);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const direct = route.name.startsWith("direct");
      expect.soft(direct ? events(logInfo).join("\n") : logged())
        .toContain(direct ? "direct.stream_consume_aborted" : "CLIENT_ABORT");
      expect.soft(events(logWarn)).not.toContain("direct.stream_read_failed");
      expect.soft(logged()).not.toMatch(/CODEX_TAP|WORKBUDDY_STREAM_ERR/);
    });

    it.each(cases)("$name", async (scenario) => {
      const source = controlledSse();
      const app = new Hono();
      const config = makeConfig("http://upstream.test");
      app.post(route.path, (c) => route.handler(c, config));
      const client = new AbortController();
      const response = await post(app, route.path,
        { model: "test-model", stream: true, messages: [], input: [] }, client.signal);
      expect(response.status).toBe(200);
      const independent = scenario.kind === "syntax" ? new SyntaxError("independent SSE syntax fault")
        : scenario.kind === "abort" ? new DOMException("This operation was aborted", "AbortError")
          : new TypeError("independent SSE I/O fault");
      // No await: catch must see the read failure AND the disconnected client.
      if (scenario.kind === "eof") {
        source.close();
      } else if (scenario.kind === "reason") {
        if (scenario.abort === "hono") client.abort(CLIENT_GONE);
        else client.abort();
        source.error(client.signal.reason);
      } else {
        source.error(independent);
        if (scenario.abort === "hono") client.abort(CLIENT_GONE);
        else if (scenario.abort === "default") client.abort();
        else if (scenario.abort === "null") client.abort(null);
      }
      if (scenario.kind === "eof") {
        expect((await response.arrayBuffer()).byteLength).toBe(0);
      } else {
        await expect(response.arrayBuffer()).rejects.toBe(
          scenario.kind === "reason" ? client.signal.reason : independent,
        );
      }
      // Drain ready tap continuations after the client read settles. No timer
      // or wait for a potentially missing expected diagnostic on the red path.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(client.signal.aborted).toBe(scenario.abort !== "none");
      if (scenario.abort === "null") expect(client.signal.reason).toBeNull();
      if (scenario.kind === "abort" && scenario.abort === "default") {
        expect(client.signal.reason).toBeInstanceOf(DOMException);
        expect(client.signal.reason.name).toBe(independent.name);
        expect(client.signal.reason).not.toBe(independent);
      }
      const direct = route.name.startsWith("direct");
      const errorTag = direct ? "direct.stream_read_failed"
        : route.name === "codex" ? "CODEX_TAP" : "WORKBUDDY_STREAM_ERR";
      const abortTag = direct ? "direct.stream_consume_aborted" : "CLIENT_ABORT";
      expect.soft((direct ? events(logWarn).join("\n") : logged()).includes(errorTag)).toBe(scenario.fault);
      expect.soft((direct ? events(logInfo).join("\n") : logged()).includes(abortTag)).toBe(scenario.kind === "reason");
      if (scenario.fault) {
        if (direct) {
          expect.soft(logWarn).toHaveBeenCalledWith(errorTag, expect.objectContaining({
            protocol: route.name === "direct Anthropic" ? "anthropic" : "openai", error: String(independent),
          }));
        } else {
          expect.soft(logged()).toContain(independent.message);
          if (route.name === "codex") expect.soft(logError).toHaveBeenCalledWith("【P0】pipeline.error",
            expect.objectContaining({ stage: "CODEX_TAP" }), independent);
        }
      }
      expect.soft(logged()).not.toContain("CODEX_TAP_UNHANDLED");
      expect.soft(events(logWarn)).not.toContain("direct.stream_consume_failed");
      expect.soft(reportFailure).not.toHaveBeenCalled();
    });
  });
});
