import { afterEach, describe, expect, it, vi } from "vitest";
import { TdaiClient } from "../client.js";
import { withL0Retry } from "../pending-writes.js";

const client = new TdaiClient({
  enabled: true, endpoint: "http://localhost", apiKey: "", serviceId: "test",
  writeL0: true, recallL1: true, injectL2L3: false, l1Limit: 5, l2Limit: 5, timeoutMs: 1000,
});
const identity = { teamId: "team", userId: "user", agentId: "agent", sessionId: "session" };

function write() {
  return withL0Retry(
    () => client.addConversation(identity, [{ role: "user", content: "hello" }]),
    { attempts: 3, baseMs: 0 },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("L0 write acknowledgements", () => {
  it.each([{}, { code: "50001" }, { code: null }, null])(
    "rejects invalid HTTP 200 envelopes after retrying: %j",
    async (body) => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      const post = vi.fn(async () => Response.json(body));
      vi.stubGlobal("fetch", post);
      await expect(write()).rejects.toThrow("invalid response envelope");
      expect(post).toHaveBeenCalledTimes(3);
    },
  );

  it("stops retrying once Core acknowledges the write", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const post = vi.fn()
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ code: 0, data: { total_count: 1 } }));
    vi.stubGlobal("fetch", post);
    await expect(write()).resolves.toBeUndefined();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("preserves the numeric business error and read fallback", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ code: 50001 })));
    await expect(client.addConversation(identity, [{ role: "user", content: "hello" }]))
      .rejects.toThrow("code 50001");
    await expect(client.searchL1(identity, "hello")).resolves.toEqual([]);
  });
});
