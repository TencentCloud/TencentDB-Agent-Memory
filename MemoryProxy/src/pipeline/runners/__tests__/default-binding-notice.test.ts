import { describe, expect, it } from "vitest";
import { prependNoticeToOpenAIStream } from "../default-binding-notice.js";

const metadata = {
  id: "chatcmpl-upstream",
  object: "chat.completion.chunk",
  created: 1700000000,
  model: "fixture-model",
};

function toEvent(delta: object, finish_reason: string | null = null) {
  return `data: ${JSON.stringify({ ...metadata, choices: [{ index: 0, delta, finish_reason }] })}\r\n\r\n`;
}

function stream(...parts: (string | Uint8Array)[]) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) {
        controller.enqueue(typeof part === "string" ? encoder.encode(part) : part);
      }
      controller.close();
    },
  });
}

describe("prependNoticeToOpenAIStream", () => {
  it("uses the first completion metadata across network and UTF-8 chunk boundaries", async () => {
    const first = toEvent({ content: "正文" });
    const last = toEvent({}, "stop") + "data: [DONE]\r\n\r\n";
    const firstBytes = new TextEncoder().encode(first);
    const splitText = new TextEncoder().encode(first.slice(0, first.indexOf("正"))).length + 1;
    const output = await new Response(prependNoticeToOpenAIStream(
      stream(": keep-alive\r\n\r\n", firstBytes.slice(0, 11), firstBytes.slice(11, splitText),
        firstBytes.slice(splitText, -1), firstBytes.slice(-1), last),
      "binding confirmed", metadata.model,
    )).text();

    expect(output.startsWith(": keep-alive\r\n\r\n")).toBe(true);
    expect(output.endsWith(first + last)).toBe(true);
    const events = output.split(/\r?\n/)
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)));
    expect(events).toHaveLength(4);
    for (const event of events) {
      expect(event).toMatchObject({ id: metadata.id, created: metadata.created });
    }
    expect(events[0].choices[0].delta).toEqual({ role: "assistant" });
    expect(events[1].choices[0].delta).toEqual({ content: "binding confirmed\n\n" });
  });

  it("keeps a leading UTF-8 BOM before the notice and sole completion frame", async () => {
    const reply = toEvent({ content: "正文" }) + "data: [DONE]\r\n\r\n";
    const upstream = stream(Uint8Array.of(0xef), Uint8Array.of(0xbb, 0xbf), reply);
    const result = new Response(prependNoticeToOpenAIStream(upstream, "notice", metadata.model));
    const bytes = new Uint8Array(await result.arrayBuffer());

    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder().decode(bytes);
    expect(text.indexOf('"content":"notice\\n\\n"')).toBeGreaterThanOrEqual(0);
    expect(text.endsWith(reply)).toBe(true);
  });

  it("recognizes a completion framed with bare CRs at the end of the stream", async () => {
    const reply = toEvent({ content: "reply" }).replaceAll("\r\n", "\r");
    const output = await new Response(prependNoticeToOpenAIStream(
      stream(reply.slice(0, -1), "\r"), "notice", metadata.model,
    )).text();

    expect(output.indexOf('"content":"notice\\n\\n"')).toBeGreaterThanOrEqual(0);
    expect(output.endsWith(reply)).toBe(true);
  });

  it("waits for a completion with choices before taking metadata", async () => {
    const prelude = 'data: {"object":"chat.completion.chunk","id":"not-a-completion","created":1}\n\n';
    const reply = toEvent({ content: "reply" });
    const result = new Response(prependNoticeToOpenAIStream(
      stream(prelude + reply), "notice", metadata.model,
    ));
    const output = await result.text();

    expect(output.startsWith(prelude)).toBe(true);
    expect(output.slice(prelude.length)).not.toContain("not-a-completion");
    expect(output.endsWith(reply)).toBe(true);
  });

  it.each([
    ["empty", ""],
    ["only a completion marker", "data: [DONE]\n\n"],
    ["an error", 'event: error\ndata: {"error":{"message":"upstream unavailable"}}\n\n'],
  ])("passes through %s without fabricating a completion", async (_name, body) => {
    expect(await new Response(prependNoticeToOpenAIStream(stream(body), "notice", metadata.model)).text()).toBe(body);
  });

  it("propagates an upstream stream failure without emitting a notice", async () => {
    const failure = new Error("upstream disconnected");
    const upstream = new ReadableStream<Uint8Array>({ start: (controller) => controller.error(failure) });
    const reader = prependNoticeToOpenAIStream(upstream, "notice", metadata.model).getReader();
    await expect(reader.read()).rejects.toBe(failure);
  });

  it("returns the original stream when there is no notice", () => {
    const upstream = stream(toEvent({ content: "reply" }));
    expect(prependNoticeToOpenAIStream(upstream, null, metadata.model)).toBe(upstream);
  });
});
