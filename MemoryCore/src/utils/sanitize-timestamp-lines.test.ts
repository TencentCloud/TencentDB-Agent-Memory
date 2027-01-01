import { describe, expect, it } from "vitest";

import { sanitizeText as sanitizeCore } from "./sanitize.js";
import { sanitizeText as sanitizePlugin } from "../../openclaw-plugin/src/sanitize.js";

describe.each([
  ["MemoryCore", sanitizeCore],
  ["openclaw-plugin", sanitizePlugin],
])("%s sanitizeText line-leading timestamps", (_name, sanitizeText) => {
  it("preserves ordinary bracketed labels and markers", () => {
    const input = "[TODO] 修复登录\n[x] 已完成\n[1] 第一步\n[NOTE] 保持原样";
    expect(sanitizeText(input)).toBe(input);
  });

  it("removes documented framework timestamp prefixes", () => {
    const input = [
      "[Tue 2026-03-24 03:48 UTC] hello",
      "[Tue 2026-03-24 20:21 GMT+8] world",
      "[Thu 2026-03-24 01:51 GMT+5:30] nested",
      "[2026-03-24 12:30] plain",
    ].join("\n");
    expect(sanitizeText(input)).toBe("hello\nworld\nnested\nplain");
  });
});
