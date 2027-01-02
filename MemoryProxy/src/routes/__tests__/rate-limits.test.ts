import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetRateLimitStoreForTests, __setRateLimitStoreForTests } from "../../rate-limit/guard.js";
import type { RedisRateLimitStore } from "../../rate-limit/redis-store.js";
import type { ProxyConfig } from "../../types.js";
import { createRateLimitHandlers } from "../rate-limits.js";

const setLimits = vi.fn(async () => {});
const setInstanceOverride = vi.fn(async () => {});
const setOverride = vi.fn(async () => {});

/** PUT the body to a proxy whose YAML defaults are the given ones. */
function put(rateLimit: { tpm: number; qpm: number }, body: Record<string, unknown>) {
  __setRateLimitStoreForTests({
    setLimits, setInstanceOverride, setOverride, listOverrides: async () => [],
  } as unknown as RedisRateLimitStore);
  const app = new Hono();
  app.put("/", (c) => createRateLimitHandlers({ rateLimit } as ProxyConfig).put(c));
  return app.request("/", { method: "PUT", body: JSON.stringify(body) });
}

const limits = { input_tpm: 1000, qpm: 10 };
const scopes: Array<[string, Record<string, unknown>, typeof setLimits]> = [
  ["global", limits, setLimits],
  ["instance", { ...limits, instance_id: "mem-1" }, setInstanceOverride],
  ["instance and model", { ...limits, instance_id: "mem-1", model_id: "model-1" }, setOverride],
];

describe("PUT /v3/admin/rate-limits", () => {
  afterEach(() => {
    __resetRateLimitStoreForTests();
    vi.clearAllMocks();
  });

  it.each(scopes)("rejects a limit that the disabled limiter would never enforce: %s", async (_name, body, write) => {
    const response = await put({ tpm: 0, qpm: 0 }, body);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 409, message: expect.stringContaining("rate limiter is off") });
    expect(write).not.toHaveBeenCalled();
  });

  it.each(scopes)("stores the limit when one YAML default is set: %s", async (_name, body, write) => {
    for (const defaults of [{ tpm: 0, qpm: 100 }, { tpm: 1000, qpm: 0 }]) {
      expect((await put(defaults, body)).status).toBe(200);
    }
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("reports an invalid body before the disabled limiter", async () => {
    expect((await put({ tpm: 0, qpm: 0 }, { ...limits, qpm: 0 })).status).toBe(400);
  });
});
