/**
 * Shared fake upstream for the client-disconnect regression tests (#2194).
 *
 * The bug is only observable on a live socket: the proxy has to notice the
 * downstream disconnect and tear the upstream request down, and an abandoned
 * request only "burns tokens" because the upstream keeps generating. Mocking
 * `fetch` would test none of that, so every test here runs against a real
 * `node:http` server.
 *
 * Extracted from `forward-with-retry-client-abort.test.ts`, which established
 * the probe shape.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface UpstreamOptions {
  /** Status to answer with. Default 200. */
  status?: number;
  /** Delay before the response head is written. Default 0 (instant). */
  headerDelayMs?: number;
  /** How long the body keeps trickling before it ends. Default 5_000. */
  bodyMs?: number;
  /** Response content-type. Default "application/json". */
  contentType?: string;
  /** Written immediately after the head, before the trickle starts. */
  prefix?: string;
  /** Written when the body finally ends. */
  suffix?: string;
}

export interface UpstreamProbe {
  /** Base URL — `http://127.0.0.1:<port>`. The server accepts any path. */
  url: string;
  /** Upstream saw our request die before its body finished. */
  aborted: () => boolean;
  /** Upstream finished writing its whole body — i.e. tokens were burned. */
  completed: () => boolean;
  /** Requests the upstream received. */
  hits: () => number;
  close: () => Promise<void>;
}

export async function startUpstream(opts: UpstreamOptions = {}): Promise<UpstreamProbe> {
  const {
    status = 200,
    headerDelayMs = 0,
    bodyMs = 5_000,
    contentType = "application/json",
    prefix = '{"partial":',
    suffix = '"done"}',
  } = opts;

  let aborted = false;
  let completed = false;
  let hits = 0;
  const timers = new Set<NodeJS.Timeout>();

  const track = <T extends NodeJS.Timeout>(timer: T): T => {
    timers.add(timer);
    return timer;
  };
  const drop = (timer: NodeJS.Timeout | undefined): void => {
    if (!timer) return;
    clearTimeout(timer);
    clearInterval(timer);
    timers.delete(timer);
  };

  const server = http.createServer((req, res) => {
    hits++;
    let trickle: NodeJS.Timeout | undefined;

    // Registered up front, before any header delay: a disconnect that lands
    // while the response head is still pending must be observed too.
    req.on("aborted", () => {
      aborted = true;
      drop(trickle);
    });
    res.on("close", () => {
      if (!res.writableFinished) {
        aborted = true;
        drop(trickle);
      }
    });

    const begin = (): void => {
      if (res.destroyed) return;
      res.writeHead(status, { "content-type": contentType });
      res.write(prefix);
      trickle = track(setInterval(() => {
        if (!res.writableEnded && !res.destroyed) res.write(".");
      }, 50));
      track(setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.end(suffix);
          completed = true;
        }
        drop(trickle);
      }, bodyMs));
    };

    if (headerDelayMs > 0) track(setTimeout(begin, headerDelayMs));
    else begin();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    aborted: () => aborted,
    completed: () => completed,
    hits: () => hits,
    // closeAllConnections first: undici keeps the socket pooled, and a plain
    // close() then waits ~3s for it to be reaped on every test.
    close: () =>
      new Promise<void>((resolve) => {
        for (const timer of timers) {
          clearTimeout(timer);
          clearInterval(timer);
        }
        timers.clear();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Let an abort reach the upstream socket before asserting on it. */
export function settle(ms = 300): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll `predicate` until it holds, or fail after `timeoutMs`. */
export async function waitFor(
  predicate: () => boolean,
  what: string,
  timeoutMs = 8_000,
  stepMs = 50,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await settle(stepMs);
  }
}

/** Reason string @hono/node-server aborts the request signal with. */
export const CLIENT_GONE = "Client connection prematurely closed.";
