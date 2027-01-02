import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TdaiClient } from "../client.js";
import type { TdaiIdentity, TdaiMessage } from "../types.js";
import {
  buildChatUserTurnKey,
  buildResponsesUserTurnKey,
  buildUserTurnKey,
  extractLatestUserMessage,
  recordTdaiTurn,
  rememberResponsesTurnKey,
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

  it("refreshes the dedupe window on a hit even when there is no assistant content to write", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "first", { turnKey: "turn-1" });
    vi.advanceTimersByTime(9 * 60 * 1000);
    await recordTdaiTurn(client, identity, user, null, { turnKey: "turn-1" });
    vi.advanceTimersByTime(9 * 60 * 1000);
    await recordTdaiTurn(client, identity, user, "later", { turnKey: "turn-1" });

    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual([{ role: "assistant", content: "later" }]);
  });

  it("does not evict an active turn when other turns fill the same partition", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "first", { turnKey: "turn-1" });
    for (let i = 0; i < 12; i++) {
      await recordTdaiTurn(
        client,
        identity,
        { role: "user", content: `other turn ${i}` },
        `answer ${i}`,
        { turnKey: `turn-other-${i}` },
      );
    }
    await recordTdaiTurn(client, identity, user, "continued", { turnKey: "turn-1" });

    expect(calls).toHaveLength(14);
    expect(calls.at(-1)).toEqual([{ role: "assistant", content: "continued" }]);
  });

  it("does not evict an active partition when many other partitions are created", async () => {
    const { client, calls } = fakeClient();

    await recordTdaiTurn(client, identity, user, "first", { turnKey: "turn-1" });
    for (let i = 0; i < 1005; i++) {
      await recordTdaiTurn(
        client,
        { ...identity, sessionId: `session-${i}` },
        { role: "user", content: `session ${i}` },
        "answer",
        { turnKey: "turn-other" },
      );
    }
    await recordTdaiTurn(client, identity, user, "continued", { turnKey: "turn-1" });

    expect(calls.at(-1)).toEqual([{ role: "assistant", content: "continued" }]);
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

  it("writes the user message for each incremental Responses turn that repeats the same text", async () => {
    const { client, calls } = fakeClient();
    const msg: TdaiMessage = { role: "user", content: "继续" };
    const incrementalInput = [{ type: "message", role: "user", content: [{ type: "input_text", text: "继续" }] }];
    const anchor = findCodexUserMessage(incrementalInput)!;
    const key1 = buildResponsesUserTurnKey(incrementalInput, anchor, "resp_1");
    const key2 = buildResponsesUserTurnKey(incrementalInput, anchor, "resp_2");

    await recordTdaiTurn(client, identity, msg, "first answer", { turnKey: key1 });
    await recordTdaiTurn(client, identity, msg, "second answer", { turnKey: key2 });
    await recordTdaiTurn(client, identity, msg, "first retry", { turnKey: key1 });

    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual([msg, { role: "assistant", content: "first answer" }]);
    expect(calls[1]).toEqual([msg, { role: "assistant", content: "second answer" }]);
    expect(calls[2]).toEqual([{ role: "assistant", content: "first retry" }]);
  });

  it("writes the user message for incremental turns that repeat text behind fixed context items", async () => {
    const { client, calls } = fakeClient();
    const msg: TdaiMessage = { role: "user", content: "ok" };
    const developer = { type: "message", role: "developer", content: [{ type: "input_text", text: "fixed instructions" }] };
    const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
    const incrementalInput = [
      developer,
      reasoning,
      { type: "message", role: "user", content: [{ type: "input_text", text: "ok" }] },
    ];
    const anchor = findCodexUserMessage(incrementalInput)!;
    const key1 = buildResponsesUserTurnKey(incrementalInput, anchor, "resp_1");
    const key2 = buildResponsesUserTurnKey(incrementalInput, anchor, "resp_2");

    expect(key1).not.toBe(key2);
    expect(key1).not.toBe(buildUserTurnKey([developer, reasoning], "ok"));

    await recordTdaiTurn(client, identity, msg, "first answer", { turnKey: key1 });
    await recordTdaiTurn(client, identity, msg, "second answer", { turnKey: key2 });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual([msg, { role: "assistant", content: "first answer" }]);
    expect(calls[1]).toEqual([msg, { role: "assistant", content: "second answer" }]);
  });

  it("keeps full-history tool-loop keys stable when previous_response_id changes", async () => {
    const { client, calls } = fakeClient();
    const msg: TdaiMessage = { role: "user", content: "ok" };
    const userItem = { type: "message", role: "user", content: [{ type: "input_text", text: "ok" }] };
    const toolLoop = [
      userItem,
      { type: "function_call", name: "shell", arguments: "{}", call_id: "call_1" },
      { type: "function_call_output", call_id: "call_1", output: "done" },
    ];
    const firstAnchor = findCodexUserMessage([userItem])!;
    const loopAnchor = findCodexUserMessage(toolLoop)!;
    const key1 = buildResponsesUserTurnKey([userItem], firstAnchor, undefined);
    const key2 = buildResponsesUserTurnKey(toolLoop, loopAnchor, "resp_1");
    const key3 = buildResponsesUserTurnKey(toolLoop, loopAnchor, "resp_2");

    expect(key2).toBe(key1);
    expect(key3).toBe(key1);

    await recordTdaiTurn(client, identity, msg, "first answer", { turnKey: key1 });
    await recordTdaiTurn(client, identity, msg, "second answer", { turnKey: key2 });
    await recordTdaiTurn(client, identity, msg, "third answer", { turnKey: key3 });

    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual([msg, { role: "assistant", content: "first answer" }]);
    expect(calls[1]).toEqual([{ role: "assistant", content: "second answer" }]);
    expect(calls[2]).toEqual([{ role: "assistant", content: "third answer" }]);
  });

  it("keeps incremental tool-loop keys on the turn key registered for the previous response id", async () => {
    const { client, calls } = fakeClient();
    const msg: TdaiMessage = { role: "user", content: "ok" };
    const developer = {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "fixed instructions" }],
    };
    const userItem = { type: "message", role: "user", content: [{ type: "input_text", text: "ok" }] };
    const firstInput = [developer, userItem];
    const firstAnchor = findCodexUserMessage(firstInput)!;
    const firstKey = buildResponsesUserTurnKey(firstInput, firstAnchor, "resp_prev");

    // The first request of the turn produced resp_1.
    rememberResponsesTurnKey("resp_1", firstKey);
    const toolLoop = [
      developer,
      userItem,
      { type: "function_call", name: "shell", arguments: "{}", call_id: "call_1" },
      { type: "function_call_output", call_id: "call_1", output: "done" },
    ];
    const loopAnchor = findCodexUserMessage(toolLoop)!;
    const loopKey = buildResponsesUserTurnKey(toolLoop, loopAnchor, "resp_1");
    expect(loopKey).toBe(firstKey);

    // The loop request produced resp_2; the next loop request stays on the same key.
    rememberResponsesTurnKey("resp_2", loopKey);
    expect(buildResponsesUserTurnKey(toolLoop, loopAnchor, "resp_2")).toBe(firstKey);

    // A new incremental turn repeating the text, carrying the last response id, is a new turn.
    const nextKey = buildResponsesUserTurnKey(firstInput, firstAnchor, "resp_2");
    expect(nextKey).not.toBe(firstKey);

    await recordTdaiTurn(client, identity, msg, "first answer", { turnKey: firstKey });
    await recordTdaiTurn(client, identity, msg, "loop answer", { turnKey: loopKey });
    await recordTdaiTurn(client, identity, msg, "next answer", { turnKey: nextKey });

    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual([msg, { role: "assistant", content: "first answer" }]);
    expect(calls[1]).toEqual([{ role: "assistant", content: "loop answer" }]);
    expect(calls[2]).toEqual([msg, { role: "assistant", content: "next answer" }]);
  });

  it.each([
    ["custom_tool_call", "custom_tool_call_output"],
    ["local_shell_call", "local_shell_call_output"],
    ["computer_call", "computer_call_output"],
    ["shell_call", "shell_call_output"],
    ["apply_patch_call", "apply_patch_call_output"],
    ["tool_search_call", "tool_search_output"],
  ])("reuses the registered turn key for %s / %s tool loops", async (callType, outputType) => {
    const { client, calls } = fakeClient();
    const msg: TdaiMessage = { role: "user", content: "ok" };
    const developer = {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "fixed instructions" }],
    };
    const userItem = { type: "message", role: "user", content: [{ type: "input_text", text: "ok" }] };
    const firstInput = [developer, userItem];
    const firstAnchor = findCodexUserMessage(firstInput)!;
    const firstKey = buildResponsesUserTurnKey(firstInput, firstAnchor, "resp_prev");
    rememberResponsesTurnKey("resp_1", firstKey);

    // The tool loop appends a non-function tool call / output pair after the
    // anchor (Codex's apply_patch custom_tool_call, local shell, computer use).
    const toolLoop = [
      developer,
      userItem,
      { type: callType, name: "apply_patch", call_id: "call_1" },
      { type: outputType, call_id: "call_1", output: "done" },
    ];
    const loopAnchor = findCodexUserMessage(toolLoop)!;
    expect(buildResponsesUserTurnKey(toolLoop, loopAnchor, "resp_1")).toBe(firstKey);

    // Each loop step produces a new response id; the next step still resolves
    // to the turn key registered for it.
    rememberResponsesTurnKey("resp_2", firstKey);
    const loopKey = buildResponsesUserTurnKey(toolLoop, loopAnchor, "resp_2");
    expect(loopKey).toBe(firstKey);

    // A call item alone (before its output is appended) also counts.
    const callOnly = [developer, userItem, { type: callType, call_id: "call_2" }];
    const callOnlyAnchor = findCodexUserMessage(callOnly)!;
    expect(buildResponsesUserTurnKey(callOnly, callOnlyAnchor, "resp_2")).toBe(firstKey);

    await recordTdaiTurn(client, identity, msg, "first answer", { turnKey: firstKey });
    await recordTdaiTurn(client, identity, msg, "loop answer", { turnKey: loopKey });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual([msg, { role: "assistant", content: "first answer" }]);
    expect(calls[1]).toEqual([{ role: "assistant", content: "loop answer" }]);
  });

  it.each([
    "web_search_call",
    "file_search_call",
    "code_interpreter_call",
    "image_generation_call",
    "mcp_call",
    "mcp_list_tools",
    "mcp_approval_request",
    "mcp_approval_response",
  ])("counts a built-in %s item after the anchor as a tool-loop continuation", (callType) => {
    const developer = {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "fixed instructions" }],
    };
    const userItem = { type: "message", role: "user", content: [{ type: "input_text", text: "ok" }] };
    const firstInput = [developer, userItem];
    const firstAnchor = findCodexUserMessage(firstInput)!;
    const firstKey = buildResponsesUserTurnKey(firstInput, firstAnchor, "resp_prev");
    rememberResponsesTurnKey("resp_1", firstKey);

    const toolLoop = [developer, userItem, { type: callType }];
    const loopAnchor = findCodexUserMessage(toolLoop)!;
    expect(buildResponsesUserTurnKey(toolLoop, loopAnchor, "resp_1")).toBe(firstKey);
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

  it("folds previous_response_id into incremental Responses keys and keeps full-history keys history-based", () => {
    const codexUser = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "ok" }],
    };
    const incremental = [codexUser];
    const anchor = findCodexUserMessage(incremental)!;
    const key1 = buildResponsesUserTurnKey(incremental, anchor, "resp_1");
    expect(buildResponsesUserTurnKey(incremental, anchor, "resp_1")).toBe(key1);
    expect(buildResponsesUserTurnKey(incremental, anchor, "resp_2")).not.toBe(key1);
    expect(buildResponsesUserTurnKey(incremental, anchor, "  ")).toBe(buildUserTurnKey([], "ok"));
    expect(buildResponsesUserTurnKey(incremental, anchor, undefined)).toBe(buildUserTurnKey([], "ok"));

    const untyped = { role: "user", content: [{ type: "text", text: "继续" }] };
    const wbAnchor = findWorkbuddyUserMessage([untyped])!;
    expect(buildResponsesUserTurnKey([untyped], wbAnchor, "resp_wb_2"))
      .not.toBe(buildResponsesUserTurnKey([untyped], wbAnchor, "resp_wb_1"));

    const fullHistory = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "first" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
      codexUser,
      { type: "function_call_output", call_id: "call_1", output: "ok" },
    ];
    const fullAnchor = findCodexUserMessage(fullHistory)!;
    expect(fullAnchor.index).toBe(2);
    expect(buildResponsesUserTurnKey(fullHistory, fullAnchor, "resp_a"))
      .toBe(buildResponsesUserTurnKey(fullHistory, fullAnchor, "resp_b"));
    expect(buildResponsesUserTurnKey(fullHistory, fullAnchor, "resp_a"))
      .toBe(buildUserTurnKey(fullHistory.slice(0, 2), "ok"));
  });

  it("gives a new incremental turn its own key when non-tool items follow the anchor", () => {
    const developer = {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "fixed instructions" }],
    };
    const userItem = { type: "message", role: "user", content: [{ type: "input_text", text: "ok" }] };
    const firstInput = [developer, userItem];
    const firstAnchor = findCodexUserMessage(firstInput)!;
    const firstKey = buildResponsesUserTurnKey(firstInput, firstAnchor, "resp_prev");

    // The first request produced resp_1 and the turn is registered for it.
    rememberResponsesTurnKey("resp_1", firstKey);

    // A later turn repeats "ok" and references the earlier message by id while
    // carrying the last response id. It is not a tool-loop continuation, so it
    // must not reuse the registered key (the user message would be dropped).
    const nextTurn = [developer, userItem, { type: "item_reference", id: "msg_previous" }];
    const nextAnchor = findCodexUserMessage(nextTurn)!;
    const nextKey = buildResponsesUserTurnKey(nextTurn, nextAnchor, "resp_1");
    expect(nextKey).not.toBe(firstKey);
    expect(nextKey).toBe(buildUserTurnKey([developer], "ok", "previous_response_id:resp_1"));
    expect(buildResponsesUserTurnKey(nextTurn, nextAnchor, "resp_2")).not.toBe(nextKey);
  });

  it.each([
    ["message", { type: "message", role: "assistant", content: [{ type: "output_text", text: "earlier" }] }],
    ["reasoning", { type: "reasoning", summary: [] }],
    ["item_reference", { type: "item_reference", id: "msg_previous" }],
    ["compaction", { type: "compaction", encrypted_content: "opaque" }],
    ["compaction_trigger", { type: "compaction_trigger" }],
    ["untyped message", { role: "assistant", content: [{ type: "output_text", text: "earlier" }] }],
  ])("does not treat a trailing %s item as a tool-loop continuation", (_name, trailingItem) => {
    const developer = {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "fixed instructions" }],
    };
    const userItem = { type: "message", role: "user", content: [{ type: "input_text", text: "ok" }] };
    const firstInput = [developer, userItem];
    const firstAnchor = findCodexUserMessage(firstInput)!;
    const firstKey = buildResponsesUserTurnKey(firstInput, firstAnchor, "resp_prev");
    rememberResponsesTurnKey("resp_1", firstKey);

    const nextTurn = [developer, userItem, trailingItem];
    const nextAnchor = findCodexUserMessage(nextTurn)!;
    const nextKey = buildResponsesUserTurnKey(nextTurn, nextAnchor, "resp_1");
    expect(nextKey).not.toBe(firstKey);
    expect(nextKey).toBe(buildUserTurnKey([developer], "ok", "previous_response_id:resp_1"));
  });

  it("sweeps expired response ids once the registry reaches its soft threshold", () => {
    const base = Date.now();
    const developer = {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "fixed instructions" }],
    };
    const userItem = { type: "message", role: "user", content: [{ type: "input_text", text: "ok" }] };
    const toolLoop = [
      developer,
      userItem,
      { type: "function_call", name: "shell", arguments: "{}", call_id: "call_1" },
      { type: "function_call_output", call_id: "call_1", output: "done" },
    ];
    const anchor = findCodexUserMessage(toolLoop)!;

    // One stale entry and one entry refreshed before it expires.
    rememberResponsesTurnKey("resp_stale", "turn-stale", base);
    rememberResponsesTurnKey("resp_refreshed", "turn-refreshed", base);
    rememberResponsesTurnKey("resp_refreshed", "turn-refreshed", base + 5 * 60 * 1000);

    // Fresh registrations cross the soft threshold and trigger the sweep.
    const freshAt = base + 11 * 60 * 1000;
    for (let i = 0; i < 1000; i++) rememberResponsesTurnKey(`resp_${i}`, `turn-${i}`, freshAt);

    expect(buildResponsesUserTurnKey(toolLoop, anchor, "resp_stale"))
      .toBe(buildUserTurnKey([developer], "ok"));
    expect(buildResponsesUserTurnKey(toolLoop, anchor, "resp_refreshed")).toBe("turn-refreshed");
    expect(buildResponsesUserTurnKey(toolLoop, anchor, "resp_999")).toBe("turn-999");
  });

  it("registers the response id while consuming the stream, before the tap finishes", async () => {
    vi.useRealTimers();
    const { consumeCodexStream } = await import("../../pipeline/runners/codex.js");
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const pipe = {
      error: () => {},
      info: () => {},
      streamDone: () => {},
      ids: () => ({}),
    };
    consumeCodexStream(stream, {
      lf: null,
      modelId: "gpt-test",
      startTime: new Date().toISOString(),
      upstreamUrl: "https://upstream.test/v1/responses",
      inputBody: {},
      pipe: pipe as never,
      archiveCtx: {
        config: { extraction: { enabled: false } },
        sessionKey: "session-1",
        agentSource: "codex",
        sessionInfo: {},
        spaceId: "space-1",
        input: [],
        tdaiClient: null,
        tdaiIdentity: null,
        tdaiUserMessage: null,
        turnKey: "turn-early",
      } as never,
    });

    const completed = {
      type: "response.completed",
      response: { id: "resp_early", status: "completed", output: [] },
    };
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(completed)}\n\n`));

    const developer = {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "fixed instructions" }],
    };
    const userItem = { type: "message", role: "user", content: [{ type: "input_text", text: "ok" }] };
    const toolLoop = [
      developer,
      userItem,
      { type: "function_call", name: "shell", arguments: "{}", call_id: "call_1" },
      { type: "function_call_output", call_id: "call_1", output: "done" },
    ];
    const anchor = findCodexUserMessage(toolLoop)!;
    // The client already read response.completed from its tee branch and sent
    // the tool-loop follow-up while the tap has not reached EOF / billing yet.
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(buildResponsesUserTurnKey(toolLoop, anchor, "resp_early")).toBe("turn-early");
    controller.close();
  });
});
