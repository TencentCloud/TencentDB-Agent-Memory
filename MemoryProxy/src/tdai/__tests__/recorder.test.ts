import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TdaiClient } from "../client.js";
import type { TdaiIdentity, TdaiMessage } from "../types.js";
import { recordTdaiTurn, resetUserDedupeForTest } from "../recorder.js";

const identity: TdaiIdentity = {
  teamId: "team-1",
  userId: "user-1",
  agentId: "agent-1",
  sessionId: "session-1",
  taskId: "task-1",
};

function fakeClient(failures = 0) {
  const calls: TdaiMessage[][] = [];
  const client = {
    async addConversation(_identity: TdaiIdentity, messages: TdaiMessage[]) {
      if (failures > 0) {
        failures -= 1;
        throw new Error("write failed");
      }
      calls.push(messages.map((message) => ({ ...message })));
    },
  };
  return { client: client as unknown as TdaiClient, calls };
}

const user: TdaiMessage = { role: "user", content: "fix the flaky test" };

describe("recordTdaiTurn user dedupe", () => {
  beforeEach(() => {
    resetUserDedupeForTest();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes the user message once per agentic turn and only the assistant afterwards", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "first answer");
    await recordTdaiTurn(client, identity, user, "second answer");

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual([user, { role: "assistant", content: "first answer" }]);
    expect(calls[1]).toEqual([{ role: "assistant", content: "second answer" }]);
  });

  it("skips a duplicate user message when there is no assistant content", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, null);
    await recordTdaiTurn(client, identity, user, undefined);

    expect(calls).toHaveLength(1);
  });

  it("writes the user message again after the window expires", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "answer");
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    await recordTdaiTurn(client, identity, user, "answer");

    expect(calls[1]).toEqual([user, { role: "assistant", content: "answer" }]);
  });

  it("keeps a sliding window for a long turn", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "answer");
    vi.advanceTimersByTime(9 * 60 * 1000);
    await recordTdaiTurn(client, identity, user, "answer");
    vi.advanceTimersByTime(9 * 60 * 1000);
    await recordTdaiTurn(client, identity, user, "answer");

    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual([{ role: "assistant", content: "answer" }]);
  });

  it("keeps partitions apart by session and by user", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "answer");
    await recordTdaiTurn(client, { ...identity, sessionId: "session-2" }, user, "answer");
    await recordTdaiTurn(client, { ...identity, userId: "user-2" }, user, "answer");

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call[0]).toEqual(user);
    }
  });

  it("tracks several user messages sharing one session", async () => {
    const { client, calls } = fakeClient();
    const otherUser: TdaiMessage = { role: "user", content: "check the other sub-agent" };

    await recordTdaiTurn(client, identity, user, "a");
    await recordTdaiTurn(client, identity, otherUser, "b");
    await recordTdaiTurn(client, identity, user, "c");

    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual([{ role: "assistant", content: "c" }]);
  });

  it("does not register a user message whose write failed", async () => {
    const { client, calls } = fakeClient(1);

    await expect(recordTdaiTurn(client, identity, user, "answer")).rejects.toThrow("write failed");
    await recordTdaiTurn(client, identity, user, "answer");

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([user, { role: "assistant", content: "answer" }]);
  });

  it("bypasses dedupe when asked, as /mem commands do", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "answer", { dedupeUser: false });
    await recordTdaiTurn(client, identity, user, "answer", { dedupeUser: false });

    expect(calls).toHaveLength(2);
    expect(calls[1][0]).toEqual(user);
  });
});
