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

    await recordTdaiTurn(client, identity, user, "first answer", { turnSeq: 1 });
    await recordTdaiTurn(client, identity, user, "second answer", { turnSeq: 1 });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual([user, { role: "assistant", content: "first answer" }]);
    expect(calls[1]).toEqual([{ role: "assistant", content: "second answer" }]);
  });

  it("skips a duplicate user message when there is no assistant content", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, null, { turnSeq: 1 });
    await recordTdaiTurn(client, identity, user, undefined, { turnSeq: 1 });

    expect(calls).toHaveLength(1);
  });

  it("writes the user message again after the window expires", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "answer", { turnSeq: 1 });
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    await recordTdaiTurn(client, identity, user, "answer", { turnSeq: 1 });

    expect(calls[1]).toEqual([user, { role: "assistant", content: "answer" }]);
  });

  it("keeps a sliding window for a long turn", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "answer", { turnSeq: 1 });
    vi.advanceTimersByTime(9 * 60 * 1000);
    await recordTdaiTurn(client, identity, user, "answer", { turnSeq: 1 });
    vi.advanceTimersByTime(9 * 60 * 1000);
    await recordTdaiTurn(client, identity, user, "answer", { turnSeq: 1 });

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

    await recordTdaiTurn(client, identity, user, "a", { turnSeq: 1 });
    await recordTdaiTurn(client, identity, otherUser, "b", { turnSeq: 1 });
    await recordTdaiTurn(client, identity, user, "c", { turnSeq: 1 });

    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual([{ role: "assistant", content: "c" }]);
  });

  it("does not register a user message whose write failed", async () => {
    const { client, calls } = fakeClient(1);

    await expect(recordTdaiTurn(client, identity, user, "answer", { turnSeq: 1 })).rejects.toThrow("write failed");
    await recordTdaiTurn(client, identity, user, "answer", { turnSeq: 1 });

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

  it("writes the same user text again in a new turn", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "first", { turnSeq: 1 });
    vi.advanceTimersByTime(9 * 60 * 1000);
    await recordTdaiTurn(client, identity, user, "second", { turnSeq: 2 });

    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual([user, { role: "assistant", content: "second" }]);
  });

  it("skips user dedupe when turnSeq is missing or non-positive", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "first", {});
    await recordTdaiTurn(client, identity, user, "second", {});
    await recordTdaiTurn(client, identity, user, "third", { turnSeq: 0 });
    await recordTdaiTurn(client, identity, user, "fourth", { turnSeq: 0 });
    await recordTdaiTurn(client, identity, user, "fifth", { turnSeq: -1 });

    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call[0]).toEqual(user);
    }
  });

  it("dedupes concurrent requests within the same turn", async () => {
    const calls: TdaiMessage[][] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const client = {
      async addConversation(_identity: TdaiIdentity, messages: TdaiMessage[]) {
        if (calls.length === 0) await gate;
        calls.push(messages.map((message) => ({ ...message })));
      },
    } as unknown as TdaiClient;

    const first = recordTdaiTurn(client, identity, user, "first", { turnSeq: 1 });
    const second = recordTdaiTurn(client, identity, user, "second", { turnSeq: 1 });
    await Promise.resolve();
    expect(calls).toHaveLength(0);
    release();
    await Promise.all([first, second]);

    expect(calls).toHaveLength(2);
    expect(calls.flat().filter((message) => message.role === "user")).toHaveLength(1);
    expect(calls[0]).toEqual([user, { role: "assistant", content: "first" }]);
    expect(calls[1]).toEqual([{ role: "assistant", content: "second" }]);
  });

  it("lets a waiting concurrent request write the user message when the owner fails", async () => {
    const calls: TdaiMessage[][] = [];
    let attempts = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const client = {
      async addConversation(_identity: TdaiIdentity, messages: TdaiMessage[]) {
        attempts += 1;
        if (attempts === 1) {
          await gate;
          throw new Error("write failed");
        }
        calls.push(messages.map((message) => ({ ...message })));
      },
    } as unknown as TdaiClient;

    const first = recordTdaiTurn(client, identity, user, "first", { turnSeq: 1 });
    const second = recordTdaiTurn(client, identity, user, "second", { turnSeq: 1 });
    await Promise.resolve();
    release();
    await expect(first).rejects.toThrow("write failed");
    await second;

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([user, { role: "assistant", content: "second" }]);
  });
});
