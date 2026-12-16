import { describe, expect, it } from "vitest";

import { SessionFilter } from "./session-filter.js";

describe("SessionFilter glob matching", () => {
  it("treats * as the only wildcard", () => {
    const filter = new SessionFilter(["bench-*"]);
    expect(filter.shouldSkip("agent:a:bench-1")).toBe(true);
    expect(filter.shouldSkip("agent:a:other")).toBe(false);
  });

  it("treats ? as a literal character", () => {
    const filter = new SessionFilter(["review?"]);
    expect(filter.shouldSkip("agent:a:review?")).toBe(true);
    expect(filter.shouldSkip("agent:a:review")).toBe(false);
    expect(filter.shouldSkip("agent:a:revie")).toBe(false);
    expect(filter.shouldSkip("agent:a:reviewX")).toBe(false);
  });

  it("does not fail to start on a pattern beginning with ?", () => {
    expect(() => new SessionFilter(["?tmp"])).not.toThrow();
    const filter = new SessionFilter(["?tmp"]);
    expect(filter.shouldSkip("agent:a:?tmp")).toBe(true);
    expect(filter.shouldSkip("agent:a:tmp")).toBe(false);
  });

  it("still skips the built-in non-user sessions", () => {
    const filter = new SessionFilter();
    expect(filter.shouldSkip("agent:a:subagent:1")).toBe(true);
    expect(filter.shouldSkip("temp:slug-generator")).toBe(true);
    expect(filter.shouldSkip("agent:a:chat")).toBe(false);
  });
});
