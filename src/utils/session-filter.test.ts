import { describe, expect, it } from "vitest";

import { SessionFilter } from "./session-filter.js";

describe("SessionFilter exclude patterns", () => {
  it("treats ? as a literal character, not a quantifier", () => {
    const filter = new SessionFilter(["review?"]);

    expect(filter.shouldSkip("agent:a:revie")).toBe(false);
    expect(filter.shouldSkip("agent:a:review")).toBe(false);
    expect(filter.shouldSkip("agent:a:reviewX")).toBe(false);
    expect(filter.shouldSkip("agent:a:review?")).toBe(true);
  });

  it("does not throw at construction for a pattern that starts with ?", () => {
    expect(() => new SessionFilter(["?tmp"])).not.toThrow();

    const filter = new SessionFilter(["?tmp"]);
    expect(filter.shouldSkip("?tmp")).toBe(true);
    expect(filter.shouldSkip("agent:a:tmp")).toBe(false);
  });

  it("still treats * as a wildcard", () => {
    const filter = new SessionFilter(["bench-judge-*"]);

    expect(filter.shouldSkip("agent:a:bench-judge-7")).toBe(true);
    expect(filter.shouldSkip("agent:a:bench-judge")).toBe(false);
  });
});
