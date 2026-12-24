/**
 * Regression tests for issue #2194: a downstream client disconnect must abort
 * the upstream LLM request instead of letting it run to completion.
 *
 * Runs against the real `stageForwardWithRetry` against a real local HTTP
 * upstream — the whole point of the bug is observable only on a live socket
 * (the proxy has to notice the disconnect and tear the upstream request down),
 * so mocking `fetch` would test nothing.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import {
  stageForwardWithRetry,
  ClientAbortedError,
  isClientAborted,
  isPureClientAbort,
  type ForwardWithRetryInput,
} from "../pipeline/stages/forward-with-retry.js";
import type { ForwardTarget } from "../guard-adapter.js";
import { createPipeline } from "../logger.js";
import { DEFAULT_CONFIG } from "../config.js";

interface UpstreamProbe {
  url: string;
  /** Upstream saw its own request aborted (client of ours went away). */
  aborted: () => boolean;
  /** Upstream finished writing its full body — i.e. tokens were burned. */
  completed: () => boolean;
  /** Number of requests the upstream received. */
  hits: () => number;
  close: () => Promise<void>;
}

/**
 * Fake upstream. By default it sends headers immediately, then trickles its
 * body for `bodyMs` — long enough that a disconnect at ~150ms always wins.
 *
 * `headerDelayMs` delays the response head instead, which is what the retry
 * and timeout cases need: those decisions are made while `fetch` is still
 * awaiting headers, so a headers-instantly upstream never exercises them.
 */
async function startUpstream(bodyMs = 5_000, headerDelayMs = 0): Promise<UpstreamProbe> {
  let aborted = false;
  let completed = false;
  let hits = 0;

  const server = http.createServer((req, res) => {
    hits++;
    let iv: NodeJS.Timeout | undefined;

    // Registered up front, before any header delay: a disconnect that lands
    // while the response head is still pending must be observed too.
    req.on("aborted", () => {
      aborted = true;
      if (iv) clearInterval(iv);
    });
    res.on("close", () => {
      if (!res.writableFinished) {
        aborted = true;
        if (iv) clearInterval(iv);
      }
    });

    const begin = () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"partial":');

      iv = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) res.write(".");
      }, 50);

      setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.end('"done"}');
          completed = true;
          if (iv) clearInterval(iv);
        }
      }, bodyMs);
    };

    if (headerDelayMs > 0) setTimeout(begin, headerDelayMs);
    else begin();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    aborted: () => aborted,
    completed: () => completed,
    hits: () => hits,
    // closeAllConnections first: undici keeps the socket pooled, and plain
    // close() then waits ~3s for it to be reaped on every test.
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function makeInput(overrides: Partial<ForwardWithRetryInput> = {}): ForwardWithRetryInput {
  const target: ForwardTarget = {
    url: "http://127.0.0.1:1/unused",
    model: "test-model",
    authHeaders: {},
    logMeta: {},
    tags: [],
  } as unknown as ForwardTarget;

  return {
    target,
    upstreamHeaders: { "content-type": "application/json" },
    upstreamBody: { model: "test-model" },
    originalBody: { model: "test-model" },
    originalHeaders: { "content-type": "application/json" },
    pipe: createPipeline(structuredClone(DEFAULT_CONFIG), "test-trace", "test-model"),
    forwardTimeoutMs: 60_000,
    protocol: "openai",
    buildRetryBody: (orig, retryModel) => ({ ...orig, model: retryModel }),
    ...overrides,
  };
}

/** Let the abort reach the upstream socket before asserting. */
function settle(ms = 300): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("stageForwardWithRetry — client disconnect aborts upstream (#2194)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it("aborts the upstream request when the client disconnects mid-body", async () => {
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const clientSignal = AbortSignal.timeout(150);
    const input = makeInput({ target: { ...makeInput().target, url: upstream.url }, clientSignal });

    // Headers arrive fast; the body read then blocks until the client aborts.
    const result = await stageForwardWithRetry(input);
    expect(result.resp.status).toBe(200);

    await expect(result.resp.text()).rejects.toBeTruthy();
    await settle();

    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  });

  it("throws ClientAbortedError instead of issuing an upstream request when already aborted", async () => {
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const controller = new AbortController();
    controller.abort("Client connection prematurely closed.");

    const input = makeInput({ target: { ...makeInput().target, url: upstream.url }, clientSignal: controller.signal });

    await expect(stageForwardWithRetry(input)).rejects.toBeInstanceOf(ClientAbortedError);
    // No upstream request was made at all — nothing to bill.
    expect(upstream.hits()).toBe(0);
  });

  it("does not retry on retryTarget when the client is gone", async () => {
    // Primary never sends headers, so `fetch` is still in flight when the
    // client leaves — that is the state in which a retry would otherwise fire.
    const primary = await startUpstream(5_000, 5_000);
    const retry = await startUpstream();
    cleanups.push(primary.close, retry.close);

    const controller = new AbortController();
    setTimeout(() => controller.abort("client gone"), 100);

    const base = makeInput();
    const target = {
      ...base.target,
      url: primary.url,
      retryTarget: { url: retry.url, model: "retry-model" },
    } as unknown as ForwardTarget;

    await expect(
      stageForwardWithRetry({ ...base, target, clientSignal: controller.signal }),
    ).rejects.toBeInstanceOf(ClientAbortedError);

    await settle();
    expect(retry.hits()).toBe(0);
  });

  it("keeps the forward timeout working when no client signal is supplied", async () => {
    // Headers are delayed past the timeout, so the timeout is what bounds it.
    const upstream = await startUpstream(5_000, 5_000);
    cleanups.push(upstream.close);

    const input = makeInput({
      target: { ...makeInput().target, url: upstream.url },
      forwardTimeoutMs: 200,
    });

    await expect(stageForwardWithRetry(input)).rejects.toThrow();
    await settle();
    expect(upstream.aborted()).toBe(true);
  });

  it("merges the timeout with the client signal instead of clobbering it", async () => {
    const upstream = await startUpstream();
    cleanups.push(upstream.close);

    const controller = new AbortController();
    setTimeout(() => controller.abort("client gone"), 150);

    const input = makeInput({
      target: { ...makeInput().target, url: upstream.url },
      forwardTimeoutMs: 60_000,
      clientSignal: controller.signal,
    });

    const result = await stageForwardWithRetry(input);
    await expect(result.resp.text()).rejects.toBeTruthy();
    await settle();

    // Aborted by the client well before the 60s timeout would have fired.
    expect(upstream.aborted()).toBe(true);
    expect(upstream.completed()).toBe(false);
  });
});

describe("isClientAborted", () => {
  it("recognises ClientAbortedError", () => {
    expect(isClientAborted(new ClientAbortedError("gone"))).toBe(true);
  });

  it("recognises an aborted signal even when fetch rejects with a raw string", () => {
    // @hono/node-server aborts with a plain string, so fetch rejects with that
    // string rather than an Error — the signal is the only reliable signal.
    const controller = new AbortController();
    controller.abort("Client connection prematurely closed.");
    expect(isClientAborted("Client connection prematurely closed.", controller.signal)).toBe(true);
  });

  it("does not treat an ordinary upstream failure as a client abort", () => {
    expect(isClientAborted(new Error("Upstream request failed"))).toBe(false);
    expect(isClientAborted(new Error("boom"), new AbortController().signal)).toBe(false);
  });
});

describe("isPureClientAbort", () => {
  it("treats a stage-raised abort as an expected client abort", () => {
    expect(isPureClientAbort(new ClientAbortedError("gone"))).toBe(true);
  });

  it("does not treat an upstream fault that races a disconnect as a pure abort", () => {
    // Guards the telemetry hole: such an error must still reach the logs.
    expect(isPureClientAbort(new Error("Upstream request failed"))).toBe(false);
  });
});
