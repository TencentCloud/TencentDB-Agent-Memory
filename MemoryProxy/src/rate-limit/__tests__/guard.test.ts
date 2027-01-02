import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProxyConfig } from "../../types.js";
import {
  RateLimitExceededError,
  __resetRateLimitStoreForTests,
  __setRateLimitStoreForTests,
  enforceRateLimit,
  recordInputTokenUsage,
} from "../guard.js";
import type { RateLimitDecision, RedisRateLimitStore } from "../redis-store.js";

const request = { instanceId: "mem-1", modelId: "model-1", protocol: "openai" as const };
const usage = { prompt_tokens: 600 };

function configWith(tpm: number, qpm: number): ProxyConfig {
  return { rateLimit: { tpm, qpm } } as ProxyConfig;
}

/** Stands in for Redis: holds the limits set through the admin API and the tokens recorded so far. */
function useStore(limits: { tpm: number; qpm: number }) {
  let usedTokens = 0;
  const checkRequest = vi.fn(async (_instanceId: string, _modelId: string): Promise<RateLimitDecision> => {
    const allowed = limits.tpm === 0 || usedTokens < limits.tpm;
    return {
      ...limits,
      allowed,
      degraded: false,
      reason: allowed ? null : "tpm",
      usedTokens,
      usedRequests: 0,
      remainingTokens: Math.max(0, limits.tpm - usedTokens),
      remainingRequests: limits.qpm,
      retryAfterSeconds: allowed ? 0 : 30,
    };
  });
  const recordInputTokens = vi.fn(async (_instanceId: string, _modelId: string, tokens: number) => {
    usedTokens += tokens;
    return true;
  });
  __setRateLimitStoreForTests(
    { isAvailable: () => true, checkRequest, recordInputTokens } as unknown as RedisRateLimitStore,
  );
  return { checkRequest, recordInputTokens };
}

describe("rate limit guard", () => {
  afterEach(() => __resetRateLimitStoreForTests());

  it("enforces a token limit set through the admin API when the YAML default is tpm: 0", async () => {
    useStore({ tpm: 1000, qpm: 100 });
    const config = configWith(0, 100);

    for (let i = 0; i < 2; i++) {
      await enforceRateLimit({ config, ...request });
      await recordInputTokenUsage({ config, ...request, usage });
    }

    const error = await enforceRateLimit({ config, ...request }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(RateLimitExceededError);
    const { response } = error as RateLimitExceededError;
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: { code: "input_tpm_exceeded" } });
  });

  it.each([
    { tpm: 0, qpm: 100, active: true },
    { tpm: 1000, qpm: 0, active: true },
    { tpm: 1000, qpm: 100, active: true },
    { tpm: 0, qpm: 0, active: false },
  ])("checks and records together: YAML tpm $tpm, qpm $qpm", async ({ tpm, qpm, active }) => {
    const store = useStore({ tpm, qpm });
    const config = configWith(tpm, qpm);

    await enforceRateLimit({ config, ...request });
    await recordInputTokenUsage({ config, ...request, usage });

    expect(store.checkRequest.mock.calls).toEqual(active ? [["mem-1", "model-1"]] : []);
    expect(store.recordInputTokens.mock.calls).toEqual(active ? [["mem-1", "model-1", 600]] : []);
  });

  it("ignores requests that carry no instance id", async () => {
    const store = useStore({ tpm: 1000, qpm: 100 });
    const config = configWith(1000, 100);

    await enforceRateLimit({ config, ...request, instanceId: undefined });
    await recordInputTokenUsage({ config, ...request, instanceId: undefined, usage });

    expect(store.checkRequest).not.toHaveBeenCalled();
    expect(store.recordInputTokens).not.toHaveBeenCalled();
  });
});
