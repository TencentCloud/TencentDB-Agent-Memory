import { afterEach, describe, expect, it, vi } from "vitest";
import { TdaiClient } from "../client.js";
import { withL0Retry } from "../pending-writes.js";
import { recordTdaiTurn } from "../recorder.js";

describe("L0 writes through TdaiClient", () => {
  const client = new TdaiClient({
    enabled: true, endpoint: "http://core.test", serviceId: "space", apiKey: "test-key",
    writeL0: true, recallL1: false, injectL2L3: false, l1Limit: 10, l2Limit: 10, timeoutMs: 1_000,
  });
  const identity = { teamId: "team", userId: "user", agentId: "agent", sessionId: "session" };
  const write = () => recordTdaiTurn(client, identity, { role: "user", content: "Remember the cutover" }, "OK");

  afterEach(() => { vi.unstubAllGlobals(); });

  it("retries a Core write conflict without relying on the HTTP error text", async () => {
    const post = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({
        code: 409, message: "Concurrent write conflict, please retry", retryable: true,
      }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ code: 0 }));
    vi.stubGlobal("fetch", post);

    await withL0Retry(write, { baseMs: 0 });

    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0][0]).toBe("http://core.test/v3/conversation/add");
    expect(post.mock.calls[1][1]?.body).toBe(post.mock.calls[0][1]?.body);
  });

  it("honors the attempt limit for a retryable 409 with no message", async () => {
    const post = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({ code: 409, retryable: true }, { status: 409 }),
    );
    vi.stubGlobal("fetch", post);

    await expect(withL0Retry(write, { baseMs: 0 })).rejects.toThrow(/^TDAI \/v3\/conversation\/add failed: HTTP 409$/);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["explicit opt-out", JSON.stringify({ retryable: false, message: "Concurrent write conflict" })],
    ["business conflict", JSON.stringify({ code: 40901, message: "SKILL_VERSION_STALE" })],
    ["invalid response", "not JSON"],
  ])("keeps the status-only error and stops after one 409 for %s", async (_, body) => {
    const post = vi.fn<typeof fetch>().mockImplementation(async () => new Response(body, { status: 409 }));
    vi.stubGlobal("fetch", post);

    await expect(withL0Retry(write, { baseMs: 0 })).rejects.toThrow(/^TDAI \/v3\/conversation\/add failed: HTTP 409$/);
    expect(post).toHaveBeenCalledOnce();
  });
});

describe("withL0Retry HTTP 409 classification", () => {
  it("retries an explicit concurrent-write conflict", async () => {
    let calls = 0;

    const result = await withL0Retry(async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error(
          "tdai POST /v3/conversation/add HTTP 409: Concurrent write conflict, please retry",
        );
      }
      return "stored";
    }, { baseMs: 0 });

    expect(result).toBe("stored");
    expect(calls).toBe(2);
  });

  it("does not retry a deterministic version conflict", async () => {
    let calls = 0;

    await expect(withL0Retry(async () => {
      calls += 1;
      throw new Error("tdai POST /v3/conversation/add HTTP 409: SKILL_VERSION_STALE");
    }, { baseMs: 0 })).rejects.toThrow("SKILL_VERSION_STALE");

    expect(calls).toBe(1);
  });
});
