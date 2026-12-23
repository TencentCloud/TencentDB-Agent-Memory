import { describe, expect, it } from "vitest";
import {
  DEFAULT_READ_BUDGET_BYTES,
  DEFAULT_READ_MAX_BYTES,
  ReadLimiter,
  takeUtf8Head,
} from "./read-limit.js";

describe("takeUtf8Head", () => {
  it("returns the whole string when it fits", () => {
    expect(takeUtf8Head("hello", 5)).toEqual({ text: "hello", bytes: 5 });
    expect(takeUtf8Head("hello", 100)).toEqual({ text: "hello", bytes: 5 });
  });

  it("cuts ASCII at the byte limit", () => {
    expect(takeUtf8Head("abcdef", 3)).toEqual({ text: "abc", bytes: 3 });
  });

  it("never splits a multi-byte character", () => {
    // "你" is 3 bytes, "好" is 3 bytes.
    expect(takeUtf8Head("你好", 4)).toEqual({ text: "你", bytes: 3 });
    expect(takeUtf8Head("你好", 5)).toEqual({ text: "你", bytes: 3 });
    expect(takeUtf8Head("你好", 6)).toEqual({ text: "你好", bytes: 6 });

    // "😀" is 4 bytes.
    expect(takeUtf8Head("a😀b", 3)).toEqual({ text: "a", bytes: 1 });
    expect(takeUtf8Head("a😀b", 5)).toEqual({ text: "a😀", bytes: 5 });
  });

  it("returns empty for a non-positive limit", () => {
    expect(takeUtf8Head("abc", 0)).toEqual({ text: "", bytes: 0 });
  });
});

describe("ReadLimiter", () => {
  it("returns content below the cap untouched and tracks UTF-8 bytes", () => {
    const limiter = new ReadLimiter({ maxBytes: 100 });
    const result = limiter.read("你好");
    expect(result).toEqual({
      content: "你好",
      bytes: 6,
      returnedBytes: 6,
      truncated: false,
      budgetExhausted: false,
    });
    expect(limiter.used).toBe(6);
  });

  it("does not truncate content exactly at the cap", () => {
    const limiter = new ReadLimiter({ maxBytes: 10 });
    expect(limiter.read("0123456789").truncated).toBe(false);
  });

  it("truncates oversized content and reports the full byte size", () => {
    const limiter = new ReadLimiter({ maxBytes: 10 });
    const content = "0123456789abcdef";
    const result = limiter.read(content);
    expect(result.truncated).toBe(true);
    expect(result.budgetExhausted).toBe(false);
    expect(result.bytes).toBe(16);
    expect(result.returnedBytes).toBe(10);
    expect(result.content).toBe("0123456789\n…[truncated, 16 bytes total]");
    expect(limiter.used).toBe(10);
  });

  it("truncates on a UTF-8 boundary", () => {
    const limiter = new ReadLimiter({ maxBytes: 4 });
    const result = limiter.read("你好世界");
    expect(result.returnedBytes).toBe(3);
    expect(result.content.startsWith("你\n…[truncated, 12 bytes total]")).toBe(true);
  });

  it("enforces the cumulative budget across reads in one run", () => {
    const limiter = new ReadLimiter({ maxBytes: 10, totalBudgetBytes: 15 });

    const first = limiter.read("abcdefgh"); // 8 bytes
    expect(first.truncated).toBe(false);
    expect(first.content).toBe("abcdefgh");

    // Only 7 bytes of budget remain, less than the per-call cap.
    const second = limiter.read("abcdefgh");
    expect(second.truncated).toBe(true);
    expect(second.budgetExhausted).toBe(false);
    expect(second.returnedBytes).toBe(7);
    expect(second.content).toBe("abcdefg\n…[truncated by read budget, 8 bytes total]");
    expect(limiter.used).toBe(15);
    expect(limiter.remaining).toBe(0);

    const third = limiter.read("xyz");
    expect(third.budgetExhausted).toBe(true);
    expect(third.truncated).toBe(true);
    expect(third.returnedBytes).toBe(0);
    expect(third.content).toBe("…[read budget exhausted (max 15 bytes per run), 3 bytes total]");
  });

  it("respects the UTF-8 boundary when the remaining budget is partial", () => {
    const limiter = new ReadLimiter({ maxBytes: 100, totalBudgetBytes: 4 });
    const result = limiter.read("你好"); // 6 bytes
    expect(result.returnedBytes).toBe(3);
    expect(result.content).toBe("你\n…[truncated by read budget, 6 bytes total]");
  });

  it("leaves empty files untouched even after the budget is spent", () => {
    const limiter = new ReadLimiter({ maxBytes: 3, totalBudgetBytes: 3 });
    limiter.read("abc");
    expect(limiter.read("")).toEqual({
      content: "",
      bytes: 0,
      returnedBytes: 0,
      truncated: false,
      budgetExhausted: false,
    });
  });

  it("falls back to defaults for missing or invalid options", () => {
    const defaults = new ReadLimiter();
    expect(defaults.maxBytes).toBe(DEFAULT_READ_MAX_BYTES);
    expect(defaults.totalBudgetBytes).toBe(DEFAULT_READ_BUDGET_BYTES);

    const invalid = new ReadLimiter({ maxBytes: -1, totalBudgetBytes: 0 });
    expect(invalid.maxBytes).toBe(DEFAULT_READ_MAX_BYTES);
    expect(invalid.totalBudgetBytes).toBe(DEFAULT_READ_BUDGET_BYTES);
  });

  it("keeps the budget at least as large as a custom per-call cap", () => {
    const limiter = new ReadLimiter({ maxBytes: 1024 * 1024 });
    expect(limiter.totalBudgetBytes).toBe(1024 * 1024);
  });
});
