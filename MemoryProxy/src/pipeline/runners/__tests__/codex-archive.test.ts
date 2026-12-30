import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../../config.js";
import * as upstreams from "../../../instance-upstream-cache.js";
import * as logger from "../../../logger.js";
import * as sessions from "../../../session/store.js";
import { ResponsesAssembler } from "../../../session-trace/index.js";
import { CoreSkillClient } from "../../../skill/core-client.js";
import * as capabilities from "../../../tdai/capabilities.js";
import { TdaiClient } from "../../../tdai/client.js";
import * as archive from "../../stages/archive.js";
import * as credit from "../../stages/credit.js";
import { runCodexPipeline } from "../codex.js";

const path = "/codex/demo/v1/responses";
const user = { type: "message", role: "user", content: [{ type: "input_text", text: "问候" }] };
const reply = { type: "message", role: "assistant", content: [{ type: "output_text", text: "你好" }] };
const call = { type: "function_call", call_id: "c1", name: "lookup", arguments: "{}" };
const usage = { input_tokens: 3, output_tokens: 2 };

afterEach(() => vi.restoreAllMocks());

async function requestStream(stream: ReadableStream<Uint8Array>, tdaiEnabled = true) {
  const config = {
    ...DEFAULT_CONFIG,
    sessionInit: { ...DEFAULT_CONFIG.sessionInit, enabled: true },
    coreSkill: { ...DEFAULT_CONFIG.coreSkill, endpoint: "https://core.test", serviceToken: "test" },
    tdai: {
      ...DEFAULT_CONFIG.tdai, enabled: tdaiEnabled, endpoint: "https://core.test",
      memory: { ...DEFAULT_CONFIG.tdai.memory, enabled: true, writeL0: true },
    },
  };
  const store = new sessions.SessionStore();
  await store.set("codex:s1", {
    status: "initialized", keyId: "codex:s1", startedAt: Date.now(), attemptCount: 0,
    sessionInfo: { session_id: "s1", user_id: "user", team_id: "team", agent_id: "agent" },
  });
  vi.spyOn(sessions, "getSessionStore").mockReturnValue(store);
  vi.spyOn(capabilities, "fetchAssetCapabilities").mockResolvedValue(capabilities.DEFAULT_ASSET_CAPABILITIES);
  vi.spyOn(upstreams, "getInstanceUpstreamConfigs").mockResolvedValue([{
    group_id: "test", group_type: "custom", name: "test", agents: ["codex"], enabled: true,
    mode: "custom_passthrough", base_url: "https://model.test/v1", api_key: "", model_id: "",
  }]);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (url === "https://model.test/v1/responses") {
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    if (url === "https://core.test/v3/session/add") return Response.json({ code: 0 });
    throw new Error(`Unexpected fetch: ${url}`);
  });
  const pipe = logger.createPipeline(config, "request", "test");
  const streamDone = vi.spyOn(pipe, "streamDone");
  vi.spyOn(logger, "createPipeline").mockReturnValue(pipe);

  // Keep the archive stage and round-boundary checks real. Stop at the two storage clients.
  const stage = vi.spyOn(archive, "stageArchive");
  const l0 = vi.spyOn(TdaiClient.prototype, "addConversation").mockResolvedValue(undefined);
  const skill = vi.spyOn(CoreSkillClient.prototype, "addConversation").mockResolvedValue({ status: "ok" });
  const app = new Hono();
  app.post(path, (c) => runCodexPipeline(c, config));
  const response = await app.request(path, {
    method: "POST",
    headers: { "session-id": "s1" },
    body: JSON.stringify({ model: "test", input: [user], stream: true }),
  });
  return { response, streamDone, stage, l0, skill };
}

async function readSse(bytes: Uint8Array, { bytewise = false, tdaiEnabled = true } = {}) {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytewise) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      } else {
        controller.enqueue(bytes);
      }
      controller.close();
    },
  });
  const result = await requestStream(stream, tdaiEnabled);
  expect(result.response.status).toBe(200);
  expect(new Uint8Array(await result.response.arrayBuffer())).toEqual(bytes);
  return result;
}

describe("Codex Responses archive", () => {
  it.each([
    { name: "LF-block", eol: "\n", bytewise: false },
    { name: "LF-bytewise", eol: "\n", bytewise: true },
    { name: "CRLF-block", eol: "\r\n", bytewise: false },
    { name: "CRLF-bytewise", eol: "\r\n", bytewise: true },
    { name: "CR-block", eol: "\r", bytewise: false },
    { name: "CR-bytewise", eol: "\r", bytewise: true },
  ])("consumes $name SSE once", async ({ eol, bytewise }) => {
    const events = [
      { type: "response.output_text.delta", delta: "你好" },
      { type: "response.output_item.added", item: call },
      { type: "response.completed", response: { usage } },
    ];
    const bytes = new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(e)}${eol}${eol}`).join(""));
    const { streamDone, stage, l0, skill } = await readSse(bytes, { bytewise });
    await vi.waitFor(() => expect(streamDone).toHaveBeenCalledExactlyOnceWith(usage));
    expect(stage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      assistant: { text: "你好", raw: reply }, toolCallCountOverride: 1,
    }));
    expect(l0).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: "s1" }), [
      { role: "user", content: "问候" }, { role: "assistant", content: "你好" },
    ]);
    expect(skill).not.toHaveBeenCalled();
  });

  describe.each([
    { name: "text", event: { type: "response.output_text.delta", delta: "好" }, text: "你好", tools: 0, tokens: null },
    { name: "tool", event: { type: "response.output_item.added", item: call }, text: "你", tools: 1, tokens: null },
    { name: "usage", event: { type: "response.completed", response: { usage } }, text: "你", tools: 0, tokens: usage },
  ])("final $name event", ({ event, text, tools, tokens }) => {
    const first = { type: "response.output_text.delta", delta: "你" };
    const raw = `data: ${JSON.stringify(first)}\r\n\nevent: ${event.type}\rdata:${JSON.stringify(event)}`;

    it("processes it once when terminated by a blank line", async () => {
      const push = vi.spyOn(ResponsesAssembler.prototype, "push");
      const bytes = new TextEncoder().encode(raw + "\r\n\r\n");
      const { streamDone, stage } = await readSse(bytes, { bytewise: true });
      await vi.waitFor(() => expect(streamDone).toHaveBeenCalledExactlyOnceWith(tokens));
      expect(stage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        assistant: expect.objectContaining({ text }), toolCallCountOverride: tools,
      }));
      expect(push.mock.calls).toEqual([[first], [event]]);
    });

    it.each(["", "\r", "\n", "\r\n"])("discards it at EOF with suffix %j", async (suffix) => {
      const push = vi.spyOn(ResponsesAssembler.prototype, "push");
      const stageCredit = vi.spyOn(credit, "stageCredit");
      const bytes = new TextEncoder().encode(raw + suffix);
      const { streamDone, stage, l0 } = await readSse(bytes, { bytewise: true });
      await vi.waitFor(() => expect(streamDone).toHaveBeenCalledExactlyOnceWith(null));
      expect(stage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        assistant: expect.objectContaining({ text: "你" }), toolCallCountOverride: 0,
      }));
      expect(l0).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: "s1" }), [
        { role: "user", content: "问候" }, { role: "assistant", content: "你" },
      ]);
      expect(stageCredit.mock.calls.map(([input]) => input.usage)).toEqual([undefined]);
      expect(push.mock.calls).toEqual([[first]]);
    });
  });

  it.each([
    { suffix: "\n\n", expected: usage },
    { suffix: "", expected: null },
  ])("applies the same frame boundary without a session trace (usage=$expected)", async ({ suffix, expected }) => {
    const push = vi.spyOn(ResponsesAssembler.prototype, "push");
    const event = { type: "response.completed", response: { usage } };
    const bytes = new TextEncoder().encode("data: " + JSON.stringify(event) + suffix);
    const { streamDone, stage } = await readSse(bytes, { tdaiEnabled: false });
    await vi.waitFor(() => expect(streamDone).toHaveBeenCalledTimes(1));
    expect(streamDone).toHaveBeenCalledWith(expected);
    expect(stage).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it("combines data lines within each complete event", async () => {
    const raw = [
      'data: {"type":"response.output_text.delta",',
      'data: "delta":"你好"}',
      "",
      'data: {"type":"response.completed",',
      ': keep-alive',
      'data:"response":{"usage":{"input_tokens":3,"output_tokens":2}}}',
      "",
      "",
    ].join("\r\n");
    const { streamDone, stage } = await readSse(new TextEncoder().encode(raw), { bytewise: true });
    await vi.waitFor(() => expect(streamDone).toHaveBeenCalledExactlyOnceWith(usage));
    expect(stage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      assistant: { text: "你好", raw: reply }, toolCallCountOverride: 0,
    }));
  });

  it("does not count a valid last data line of a malformed event on its own", async () => {
    const event = { type: "response.completed", response: { usage } };
    const raw = "data: broken\ndata: " + JSON.stringify(event) + "\n\n";
    const { streamDone } = await readSse(new TextEncoder().encode(raw));
    await vi.waitFor(() => expect(streamDone).toHaveBeenCalledExactlyOnceWith(null));
  });

  it("rejects a final payload with a truncated UTF-8 suffix", async () => {
    const first = 'data: {"type":"response.output_text.delta","delta":"你好"}\n\n';
    const last = 'data: {"type":"response.output_text.delta","delta":"extra"}坏';
    const bytes = new TextEncoder().encode(first + last).slice(0, -1);
    const { streamDone, stage } = await readSse(bytes, { bytewise: true });
    await vi.waitFor(() => expect(streamDone).toHaveBeenCalledExactlyOnceWith(null));
    expect(stage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      assistant: { text: "你好", raw: reply }, toolCallCountOverride: 0,
    }));
  });

  it("does not treat one split CRLF as a blank line when the stream fails", async () => {
    const push = vi.spyOn(ResponsesAssembler.prototype, "push");
    const first = { type: "response.output_text.delta", delta: "你好" };
    const event = { type: "response.completed", response: { usage } };
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: " + JSON.stringify(first) + "\n\n"));
        controller.enqueue(encoder.encode("data: " + JSON.stringify(event) + "\r"));
        controller.enqueue(new Uint8Array());
        controller.enqueue(encoder.encode("\n"));
      },
      pull(controller) {
        controller.error(new Error("upstream disconnected"));
      },
    });
    const { response, streamDone, stage } = await requestStream(stream);
    await expect(response.arrayBuffer()).rejects.toThrow("upstream disconnected");
    await vi.waitFor(() => expect(streamDone).toHaveBeenCalledExactlyOnceWith(null));
    expect(push).toHaveBeenCalledExactlyOnceWith(first);
    expect(stage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      assistant: { text: "你好", raw: reply }, toolCallCountOverride: 0,
    }));
  });
});
