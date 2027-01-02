import { describe, expect, it } from "vitest";

import { sanitizeText as sanitizeCore } from "./sanitize.js";
import { sanitizeText as sanitizePlugin } from "../../openclaw-plugin/src/sanitize.js";

const PRESERVED_LABELS = [
  "[TODO] 修复登录\n[x] 已完成\n[1] 第一步\n[NOTE] 保持原样",
  "[User: Alice] numbered note [2]\n[2026] release notes\n[GMT] meeting",
];

const TIMESTAMP_PREFIXES: Array<[string, string]> = [
  ["[Tue 2026-03-24 03:48 UTC] hello", "hello"],
  ["[Tue 2026-03-24 20:21 GMT+8] world", "world"],
  ["[Thu 2026-03-24 01:51 GMT+5:30] nested", "nested"],
  ["[2026-03-24 12:30] plain", "plain"],
  ["[2026-03-24T03:48:51Z] iso-utc", "iso-utc"],
  ["[2026-03-24T03:48:51+08:00] iso-offset", "iso-offset"],
  ["[2026-03-24T03:48:51.123+0800] iso-fraction", "iso-fraction"],
  ["[Tue 2026-03-24 3:48 UTC] one-digit-hour", "one-digit-hour"],
  ["[2026-03-24] date-only", "date-only"],
  ["[03:48] time-only", "time-only"],
  ["[Tue 2026-03-24 03:48:51 CST] named-zone", "named-zone"],
  ["[Tue 2026-03-24 03:48 UTC+8] utc-offset", "utc-offset"],
  ["[Wednesday 2026-03-24 03:48 UTC+08:00] full-weekday", "full-weekday"],
];

describe.each([
  ["MemoryCore", sanitizeCore],
  ["openclaw-plugin", sanitizePlugin],
])("%s sanitizeText line-leading timestamps", (_name, sanitizeText) => {
  it.each(PRESERVED_LABELS)("preserves ordinary bracketed labels: %s", (input) => {
    expect(sanitizeText(input)).toBe(input);
  });

  it.each(TIMESTAMP_PREFIXES)("removes timestamp prefix from %s", (input, expected) => {
    expect(sanitizeText(input)).toBe(expected);
  });
});

it("keeps MemoryCore and openclaw-plugin timestamp cleanup aligned", () => {
  const inputs = [...PRESERVED_LABELS, ...TIMESTAMP_PREFIXES.map(([input]) => input)];
  for (const input of inputs) {
    expect(sanitizeCore(input)).toBe(sanitizePlugin(input));
  }
});
