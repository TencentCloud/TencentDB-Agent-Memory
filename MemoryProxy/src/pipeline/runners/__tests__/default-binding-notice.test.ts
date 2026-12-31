import { describe, expect, it } from "vitest";
import {
  prependNoticeToAnthropicStream,
  prependNoticeToResponsesStream,
} from "../default-binding-notice.js";

const encoder = new TextEncoder();

for (const [protocol, wrap, start, item, index] of [
  ["Anthropic", prependNoticeToAnthropicStream, "message_start", "content_block_start", "index"],
  ["Responses", prependNoticeToResponsesStream, "response.in_progress", "response.output_item.added", "output_index"],
] as const) {
  describe(protocol + " default binding notice", () => {
    it("forwards a complete CRLF event before reading another upstream chunk", async () => {
      let sent = false;
      const upstream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) throw new Error("read past the complete event");
          sent = true;
          controller.enqueue(encoder.encode(`event: ${start}\r\ndata: {}\r\n\r\n`));
        },
      }, { highWaterMark: 0 });
      const reader = wrap(upstream, "绑定提示").getReader();
      const { value } = await reader.read();
      expect(new TextDecoder().decode(value)).toContain(start);
      await reader.cancel();
    });

    it.each([
      ["LF", "\n", "\n\n"],
      ["CRLF", "\r\n", "\r\n\r\n"],
      ["mixed", "\r\n", "\n\r\n"],
    ])("inserts once and shifts the upstream index with %s", async (_, line, separator) => {
      const frame = (type: string, fields = {}) =>
        `event: ${type}${line}data: ${JSON.stringify({ type, ...fields })}${separator}`;
      const bytes = encoder.encode(frame(start) + frame(item, { [index]: 0, id: "原文" }));
      const upstream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      });
      const output = await new Response(wrap(upstream, "绑定提示")).text();
      const events = output.split(/\r?\n/).filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
      expect(events[0].type).toBe(start);
      expect(events.filter(event => event.type === item).map(event => event[index])).toEqual([0, 1]);
      expect(events.at(-1)).toEqual({ type: item, [index]: 1, id: "原文" });
      expect(output).toContain("绑定提示");
    });
  });
}
