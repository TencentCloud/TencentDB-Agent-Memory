import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../stages/archive.js", () => ({
  stageArchive: vi.fn(async () => {}),
}));
vi.mock("../../stages/credit.js", () => ({
  stageCredit: vi.fn(async () => ({})),
}));
vi.mock("../../stages/stream-finalize.js", () => ({
  stageWriteUsageLog: vi.fn(),
  stageRecordTokenUsage: vi.fn(async () => {}),
  stageEmitModelIntent: vi.fn(),
  stageOpikStreamSpan: vi.fn(),
}));
vi.mock("../../../langfuse.js", () => ({
  langfuseReportGeneration: vi.fn(),
  langfuseReportFailure: vi.fn(),
  langfuseTurnTraceId: vi.fn(() => "trace"),
}));
vi.mock("../../../request-prepare-adapter.js", () => ({
  notifyUpstreamResponse: vi.fn(),
  prepareUpstreamRequest: vi.fn(),
}));

import { stageArchive } from "../../stages/archive.js";
import {
  consumeWorkbuddyStream,
  type WorkbuddyArchiveCtx,
  type WorkbuddyTapContext,
} from "../workbuddy.js";

const archiveMock = vi.mocked(stageArchive);

function sseStream(events: unknown[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const text = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

function makeCtx(archiveCtx: WorkbuddyArchiveCtx | null): WorkbuddyTapContext {
  const pipe = {
    info: vi.fn(),
    error: vi.fn(),
    streamDone: vi.fn(),
    ids: () => ({ requestId: "req-1" }),
  };
  return {
    startTime: new Date().toISOString(),
    modelId: "test-model",
    keyId: "key-1",
    obsProjectName: "proj",
    traceId: "trace-1",
    lf: null,
    config: {} as WorkbuddyTapContext["config"],
    requestPath: "/workbuddy/default/v1/responses",
    spaceId: "default",
    upstreamRequestId: "up-1",
    skipCreditReport: true,
    preparedStats: null,
    pipe: pipe as unknown as WorkbuddyTapContext["pipe"],
    archiveCtx,
    inputBody: {},
    upstreamUrl: "https://upstream.example.com/v1/responses",
    sessionCallCtx: null,
    upstreamStatus: 200,
  };
}

function makeArchiveCtx(): WorkbuddyArchiveCtx {
  return {
    config: {} as WorkbuddyArchiveCtx["config"],
    sessionKey: "wb-session-1",
    agentSource: "workbuddy",
    sessionInfo: {},
    userId: "usr-1",
    input: [{ role: "user", content: "check the weather" }],
    tdaiClient: null,
    tdaiIdentity: null,
    tdaiUserMessage: { role: "user", content: "check the weather" },
  };
}

describe("consumeWorkbuddyStream archive gate", () => {
  beforeEach(() => {
    archiveMock.mockClear();
  });

  it("archives a pure tool-call turn (no assistant text)", async () => {
    const stream = sseStream([
      {
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "call_1", name: "get_weather", arguments: "{}" },
      },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          output: [{ type: "function_call", call_id: "call_1", name: "get_weather", arguments: "{}" }],
        },
      },
    ]);

    await consumeWorkbuddyStream(stream, makeCtx(makeArchiveCtx()));

    expect(archiveMock).toHaveBeenCalledTimes(1);
    const input = archiveMock.mock.calls[0][0];
    expect(input).toMatchObject({
      agentSource: "workbuddy",
      protocol: "responses",
      assistant: { text: "", raw: null },
      toolCallCountOverride: 1,
    });
  });

  it("still archives a text turn with its assistant content", async () => {
    const stream = sseStream([
      { type: "response.output_text.delta", delta: "It is sunny." },
      {
        type: "response.completed",
        response: { id: "resp_2", output: [] },
      },
    ]);

    await consumeWorkbuddyStream(stream, makeCtx(makeArchiveCtx()));

    expect(archiveMock).toHaveBeenCalledTimes(1);
    const input = archiveMock.mock.calls[0][0];
    expect(input.assistant.text).toBe("It is sunny.");
    expect(input.toolCallCountOverride).toBe(0);
  });

  it("does not archive when archiveCtx is null", async () => {
    const stream = sseStream([
      { type: "response.output_text.delta", delta: "hello" },
      { type: "response.completed", response: { id: "resp_3", output: [] } },
    ]);

    await consumeWorkbuddyStream(stream, makeCtx(null));

    expect(archiveMock).not.toHaveBeenCalled();
  });
});
