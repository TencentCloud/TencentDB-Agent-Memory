import { describe, expect, it } from "vitest";
import { resolveAgentAdapter } from "../agent-adapters/index.js";
import { resolveAgentStrategy } from "../pipeline/strategies/agent/index.js";
import { isHeaderOnlyAgent } from "../session/preset.js";

describe("zcode adapter", () => {
  const adapter = resolveAgentAdapter("zcode");

  it("is header-only: no session form, bypass on preset failure", () => {
    expect(isHeaderOnlyAgent("zcode")).toBe(true);
    const strategy = resolveAgentStrategy("zcode");
    expect(strategy.supportsSessionForm).toBe(false);
    expect(strategy.bypassOnPresetFail).toBe(true);
  });

  it("classifies every request as main (no known aux signals)", () => {
    expect(adapter.classifyRequest({ messages: [] }, "/zcode/default/v1/chat/completions", {})).toBe("main");
  });

  it("returns plain user text unchanged", () => {
    expect(adapter.extractUserText("帮我写个函数")).toBe("帮我写个函数");
  });

  it("strips a user_query wrapper and joins text blocks", () => {
    expect(adapter.extractUserText("<user_query>hello</user_query>")).toBe("hello");
    expect(adapter.extractUserText([
      { type: "text", text: "one" },
      { type: "text", text: "two" },
    ])).toBe("one\ntwo");
  });

  it("returns null when there is no user text", () => {
    expect(adapter.extractUserText([{ type: "tool_result" }])).toBeNull();
    expect(adapter.extractUserText(undefined)).toBeNull();
  });
});
