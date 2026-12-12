import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../../config.js";
import * as upstreams from "../../../instance-upstream-cache.js";
import * as logger from "../../../logger.js";
import * as sessions from "../../../session/store.js";
import { CoreSkillClient } from "../../../skill/core-client.js";
import * as capabilities from "../../../tdai/capabilities.js";
import { TdaiClient } from "../../../tdai/client.js";
import * as archive from "../../stages/archive.js";
import { runCodexPipeline } from "../codex.js";

const path = "/codex/demo/v1/responses";
const user = { type: "message", role: "user", content: [{ type: "input_text", text: "问候" }] };
const reply = { type: "message", role: "assistant", content: [{ type: "output_text", text: "你好" }] };
const call = { type: "function_call", call_id: "c1", name: "lookup", arguments: "{}" };
const usage = { input_tokens: 3, output_tokens: 2 };

afterEach(() => vi.restoreAllMocks());

async function requestStream(stream: ReadableStream<Uint8Array>) {
  const config = {
    ...DEFAULT_CONFIG,
    sessionInit: { ...DEFAULT_CONFIG.sessionInit, enabled: true },
    coreSkill: { ...DEFAULT_CONFIG.coreSkill, endpoint: "https://core.test", serviceToken: "test" },
    tdai: {
      ...DEFAULT_CONFIG.tdai, enabled: true, endpoint: "https://core.test",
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

describe("Codex Responses archive", () => {
  it.each([
    { name: "LF", eol: "\n", bytewise: false },
    { name: "LF", eol: "\n", bytewise: true },
    { name: "CRLF", eol: "\r\n", bytewise: false },
    { name: "CRLF", eol: "\r\n", bytewise: true },
  ])("consumes $name SSE once (bytewise=$bytewise)", async ({ eol, bytewise }) => {
    const events = [
      { type: "response.output_text.delta", delta: "你好" },
      { type: "response.output_item.added", item: call },
      { type: "response.completed", response: { usage } },
    ];
    const bytes = new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(e)}${eol}${eol}`).join(""));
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
    const { response, streamDone, stage, l0, skill } = await requestStream(stream);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    await vi.waitFor(() => expect(streamDone).toHaveBeenCalledExactlyOnceWith(usage));
    expect(stage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      assistant: { text: "你好", raw: reply }, toolCallCountOverride: 1,
    }));
    expect(l0).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: "s1" }), [
      { role: "user", content: "问候" }, { role: "assistant", content: "你好" },
    ]);
    expect(skill).not.toHaveBeenCalled();
  });
});
