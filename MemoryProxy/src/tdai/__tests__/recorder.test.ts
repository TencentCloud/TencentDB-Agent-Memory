import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TdaiClient } from "../client.js";
import type { TdaiIdentity, TdaiMessage } from "../types.js";
import {
  buildChatUserTurnKey,
  buildUserTurnKey,
  extractLatestUserMessage,
  recordTdaiTurn,
  resetUserDedupeForTest,
} from "../recorder.js";
import { findCodexUserMessage } from "../../agent-adapters/codex.js";
import { findWorkbuddyUserMessage } from "../../agent-adapters/workbuddy.js";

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

    await recordTdaiTurn(client, identity, user, "first answer", { turnKey: "turn-1" });
    await recordTdaiTurn(client, identity, user, "second answer", { turnKey: "turn-1" });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual([user, { role: "assistant", content: "first answer" }]);
    expect(calls[1]).toEqual([{ role: "assistant", content: "second answer" }]);
  });

  it("skips a duplicate user message when there is no assistant content", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, null, { turnKey: "turn-1" });
    await recordTdaiTurn(client, identity, user, undefined, { turnKey: "turn-1" });

    expect(calls).toHaveLength(1);
  });

  it("writes the user message again after the window expires", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "answer", { turnKey: "turn-1" });
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    await recordTdaiTurn(client, identity, user, "answer", { turnKey: "turn-1" });

    expect(calls[1]).toEqual([user, { role: "assistant", content: "answer" }]);
  });

  it("keeps a sliding window for a long turn", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "answer", { turnKey: "turn-1" });
    vi.advanceTimersByTime(9 * 60 * 1000);
    await recordTdaiTurn(client, identity, user, "answer", { turnKey: "turn-1" });
    vi.advanceTimersByTime(9 * 60 * 1000);
    await recordTdaiTurn(client, identity, user, "answer", { turnKey: "turn-1" });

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

    await recordTdaiTurn(client, identity, user, "a", { turnKey: "turn-1" });
    await recordTdaiTurn(client, identity, otherUser, "b", { turnKey: "turn-1" });
    await recordTdaiTurn(client, identity, user, "c", { turnKey: "turn-1" });

    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual([{ role: "assistant", content: "c" }]);
  });

  it("does not register a user message whose write failed", async () => {
    const { client, calls } = fakeClient(1);

    await expect(recordTdaiTurn(client, identity, user, "answer", { turnKey: "turn-1" })).rejects.toThrow("write failed");
    await recordTdaiTurn(client, identity, user, "answer", { turnKey: "turn-1" });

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

    await recordTdaiTurn(client, identity, user, "first", { turnKey: "turn-1" });
    vi.advanceTimersByTime(9 * 60 * 1000);
    await recordTdaiTurn(client, identity, user, "second", { turnKey: "turn-2" });

    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual([user, { role: "assistant", content: "second" }]);
  });

  it("dedupes same-turn requests without a turnSeq and writes again for a new turn key", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "first", {});
    await recordTdaiTurn(client, identity, user, "second", {});
    await recordTdaiTurn(client, identity, user, "third", {});
    await recordTdaiTurn(client, identity, user, "new turn", { turnKey: "turn-2" });

    expect(calls).toHaveLength(4);
    expect(calls[0]).toEqual([user, { role: "assistant", content: "first" }]);
    expect(calls[1]).toEqual([{ role: "assistant", content: "second" }]);
    expect(calls[2]).toEqual([{ role: "assistant", content: "third" }]);
    expect(calls[3]).toEqual([user, { role: "assistant", content: "new turn" }]);
  });

  it("writes one user entry per human turn using message fingerprints even when a turn counter would collide", async () => {
    const { client, calls } = fakeClient();
    const wrapped = "<system-reminder>ctx</system-reminder>\nok";
    const turn1 = [
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: wrapped },
    ];
    const turn1ToolLoop = [
      ...turn1,
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] },
    ];
    const turn2 = [
      ...turn1ToolLoop,
      { role: "assistant", content: "done" },
      { role: "user", content: wrapped },
    ];
    const msg1 = extractLatestUserMessage(turn1)!;
    const msg2 = extractLatestUserMessage(turn2)!;

    await recordTdaiTurn(client, identity, msg1, "first reply", { turnKey: buildChatUserTurnKey(turn1) });
    await recordTdaiTurn(client, identity, msg1, "second reply", { turnKey: buildChatUserTurnKey(turn1ToolLoop) });
    await recordTdaiTurn(client, identity, msg2, "third reply", { turnKey: buildChatUserTurnKey(turn2) });

    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual([msg1, { role: "assistant", content: "first reply" }]);
    expect(calls[1]).toEqual([{ role: "assistant", content: "second reply" }]);
    expect(calls[2]).toEqual([msg2, { role: "assistant", content: "third reply" }]);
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

    const first = recordTdaiTurn(client, identity, user, "first", { turnKey: "turn-1" });
    const second = recordTdaiTurn(client, identity, user, "second", { turnKey: "turn-1" });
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

    const first = recordTdaiTurn(client, identity, user, "first", { turnKey: "turn-1" });
    const second = recordTdaiTurn(client, identity, user, "second", { turnKey: "turn-1" });
    await Promise.resolve();
    release();
    await expect(first).rejects.toThrow("write failed");
    await second;

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([user, { role: "assistant", content: "second" }]);
  });
});

describe("human turn fingerprints", () => {
  it("keeps the same fingerprint across tool-loop continuations and changes it on a new turn with identical wrapped text", () => {
    const wrapped = "<system-reminder>ctx</system-reminder>\nok";
    const turnAFirst = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: wrapped },
    ];
    const turnAContinuation = [
      ...turnAFirst,
      { role: "assistant", content: [{ type: "tool_use", id: "tool-1", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }] },
    ];
    const turnB = [
      ...turnAContinuation,
      { role: "assistant", content: "done" },
      { role: "user", content: wrapped },
    ];

    const keyA = buildChatUserTurnKey(turnAFirst);
    expect(keyA).toBeDefined();
    expect(buildChatUserTurnKey(turnAContinuation)).toBe(keyA);
    expect(buildChatUserTurnKey(turnB)).not.toBe(keyA);
    expect(extractLatestUserMessage(turnAFirst)).toEqual({ role: "user", content: "ok" });
    expect(extractLatestUserMessage(turnB)).toEqual({ role: "user", content: "ok" });
  });

  it("is built from pre-injection messages so a trailing injected user message does not change it", () => {
    const original = [{ role: "user", content: "explain the failure" }];
    const injected = [...original, { role: "user", content: "<recalled-memory>...</recalled-memory>" }];

    expect(buildChatUserTurnKey(original)).toBe(buildUserTurnKey([], "explain the failure"));
    expect(buildChatUserTurnKey(original)).not.toBe(buildChatUserTurnKey(injected));
  });

  it("fingerprints Responses turns for typed codex items and untyped workbuddy user items", () => {
    const codexUser = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "check the build" }],
    };
    const codexTurn1 = [codexUser];
    const codexTurn1Continuation = [
      codexUser,
      { type: "function_call", name: "shell", arguments: "{}" },
      { type: "function_call_output", output: "ok" },
    ];
    const codexTurn2 = [
      ...codexTurn1Continuation,
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
      { ...codexUser },
    ];
    const anchor1 = findCodexUserMessage(codexTurn1)!;
    const anchor1c = findCodexUserMessage(codexTurn1Continuation)!;
    const anchor2 = findCodexUserMessage(codexTurn2)!;
    const key1 = buildUserTurnKey(codexTurn1.slice(0, anchor1.index), anchor1.text);
    expect(anchor1c.index).toBe(anchor1.index);
    expect(buildUserTurnKey(codexTurn1Continuation.slice(0, anchor1c.index), anchor1c.text)).toBe(key1);
    expect(anchor2.index).toBe(4);
    expect(buildUserTurnKey(codexTurn2.slice(0, anchor2.index), anchor2.text)).not.toBe(key1);

    const untyped = { role: "user", content: [{ type: "text", text: "继续" }] };
    const wbTurn1 = [untyped];
    const wbTurn1Continuation = [
      untyped,
      { type: "function_call", name: "shell", arguments: "{}" },
      { type: "function_call_output", output: "ok" },
    ];
    const wbTurn2 = [...wbTurn1Continuation, { ...untyped }];
    const wbAnchor1 = findWorkbuddyUserMessage(wbTurn1)!;
    const wbAnchor1c = findWorkbuddyUserMessage(wbTurn1Continuation)!;
    const wbAnchor2 = findWorkbuddyUserMessage(wbTurn2)!;
    expect(wbAnchor1.index).toBe(0);
    expect(wbAnchor1c.index).toBe(0);
    expect(wbAnchor2.index).toBe(3);
    const wbKey1 = buildUserTurnKey(wbTurn1.slice(0, wbAnchor1.index), wbAnchor1.text);
    expect(buildUserTurnKey(wbTurn1Continuation.slice(0, wbAnchor1c.index), wbAnchor1c.text)).toBe(wbKey1);
    expect(buildUserTurnKey(wbTurn2.slice(0, wbAnchor2.index), wbAnchor2.text)).not.toBe(wbKey1);
  });
});
