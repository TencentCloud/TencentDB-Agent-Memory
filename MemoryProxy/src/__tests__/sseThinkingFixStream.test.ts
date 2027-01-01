import { describe, expect, it, vi } from "vitest";
import { createSseThinkingFixStream } from "../pipeline/runners/anthropic.js";

const NULL_DELTA =
  '{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":null}}';
const FIXED_DELTA =
  '{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":""}}';

async function run(...chunks: string[]): Promise<string> {
  const pipe = { info: vi.fn() } as unknown as Parameters<typeof createSseThinkingFixStream>[0];
  const encoder = new TextEncoder();
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(source.pipeThrough(createSseThinkingFixStream(pipe))).text();
}

describe("createSseThinkingFixStream", () => {
  it.each(["data: ", "data:"])("patches a null thinking delta sent with %j", async (prefix) => {
    expect(await run(`event: content_block_delta\n${prefix}${NULL_DELTA}\n\n`)).toBe(
      `event: content_block_delta\ndata: ${FIXED_DELTA}\n\n`,
    );
  });

  it("patches a frame that ends with an empty data line", async () => {
    expect(await run(`data: ${NULL_DELTA}\ndata:\n\n`)).toBe(`data: ${FIXED_DELTA}\n\n`);
  });

  it("joins a payload split over data lines and keeps event and id", async () => {
    const at = NULL_DELTA.indexOf('"delta":');
    const frame = `event: content_block_delta\ndata: ${NULL_DELTA.slice(0, at)}\nid: 7\ndata: ${NULL_DELTA.slice(at)}\n\n`;
    expect(await run(frame)).toBe(`event: content_block_delta\ndata: ${FIXED_DELTA}\nid: 7\n\n`);
  });

  it("patches a frame split across chunks", async () => {
    const frame = `data:${NULL_DELTA}\n\n`;
    expect(await run(frame.slice(0, 30), frame.slice(30))).toBe(`data: ${FIXED_DELTA}\n\n`);
  });

  it("passes frames that need no fix through unchanged", async () => {
    const frames = `: keep-alive\n\ndata:${FIXED_DELTA}\ndata:\n\ndata: [DONE]\n\n`;
    expect(await run(frames)).toBe(frames);
  });
});
