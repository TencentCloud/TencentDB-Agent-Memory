import { describe, expect, it } from "vitest";

import { pageRelPath, slugify } from "./slug.js";

describe("slugify", () => {
  it("preserves astral CJK Extension B ideographs", () => {
    expect(slugify("𠀀𠀁")).toBe("𠀀𠀁");
  });

  it("preserves mixed BMP and Extension B ideographs", () => {
    expect(slugify("Redis 𠀀主从")).toBe("redis-𠀀主从");
  });

  it("builds a stable non-empty page path for Extension B titles", () => {
    expect(pageRelPath("entity", "𠀀")).toBe("wiki/entities/𠀀.md");
  });
});
