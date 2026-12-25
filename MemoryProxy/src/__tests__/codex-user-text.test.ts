import { describe, expect, it } from "vitest";
import { codexAdapter } from "../agent-adapters/codex.js";
import { parseCommandFromText } from "../mem-command/parser.js";
import { normalizeConversation } from "../skill/normalize-conversation.js";

const user = (content: unknown) => ({ type: "message", role: "user", content });
const text = (value: string) => ({ type: "input_text", text: value });

describe("Codex Responses user text", () => {
  it("does not replay a previous command when the next question is a string", () => {
    const input = [
      user([text("mem:help")]),
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Help" }] },
      user("请解释这个函数"),
    ];
    const latest = codexAdapter.extractUserText(input);
    expect(latest).toBe("请解释这个函数");
    expect(parseCommandFromText(latest ?? "")).toBeNull();
  });

  it("preserves string content in the skill conversation", () => {
    const input = [user("first line\nsecond line")];
    expect(normalizeConversation(input, "responses", null, "codex")).toEqual([
      { role: "user", content: "first line\nsecond line" },
    ]);
  });

  it.each([
    { content: "" },
    { content: null },
    { content: { text: "not a block list" } },
    { content: [{ type: "input_image" }] },
  ])(
    "does not fall back to an older turn for non-text content $content",
    ({ content }) => {
      expect(codexAdapter.extractUserText([user([text("mem:help")]), user(content)])).toBeNull();
    },
  );

  it("still joins text blocks and ignores images and trailing tool results", () => {
    const input = [
      user([text("one"), { type: "input_image" }, text("two")]),
      { type: "function_call_output", output: "mem:help" },
    ];
    expect(codexAdapter.extractUserText(input)).toBe("one\ntwo");
  });
});
