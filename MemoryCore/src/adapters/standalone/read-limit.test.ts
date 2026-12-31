import { describe, expect, it } from "vitest";
import {
  DEFAULT_READ_BUDGET_BYTES,
  DEFAULT_READ_MAX_BYTES,
  ReadLimiter,
} from "./read-limit.js";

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

  it("does not refuse content exactly at the cap", () => {
    const limiter = new ReadLimiter({ maxBytes: 10 });
    expect(limiter.read("0123456789").truncated).toBe(false);
  });

  it("refuses oversized content with an explicit error instead of returning a prefix", () => {
    const limiter = new ReadLimiter({ maxBytes: 10 });
    const content = "0123456789abcdef";
    const result = limiter.read(content);
    expect(result.truncated).toBe(true);
    expect(result.error).toBe("too-large");
    expect(result.budgetExhausted).toBe(false);
    expect(result.bytes).toBe(16);
    expect(result.returnedBytes).toBe(0);
    expect(result.content).not.toContain("0123456789");
    expect(JSON.parse(result.content).error).toContain("too large");
    expect(limiter.used).toBe(0);
  });

  it("notifies onReadRefused when a read is refused (so the runner can fail the run)", () => {
    const calls: Array<[string, number]> = [];
    const limiter = new ReadLimiter({
      maxBytes: 10,
      onReadRefused: (kind, totalBytes) => calls.push([kind, totalBytes]),
    });
    limiter.read("0123456789abcdef");
    limiter.read("0123456789"); // exact cap: not refused
    expect(calls).toEqual([["too-large", 16]]);
  });

  it("refuses without splitting a multi-byte character", () => {
    const limiter = new ReadLimiter({ maxBytes: 4 });
    const result = limiter.read("你好世界");
    expect(result.error).toBe("too-large");
    expect(result.returnedBytes).toBe(0);
    expect(result.content).not.toContain("你");
  });

  it("enforces the cumulative budget across reads in one run", () => {
    const limiter = new ReadLimiter({ maxBytes: 10, totalBudgetBytes: 15 });

    const first = limiter.read("abcdefgh"); // 8 bytes
    expect(first.truncated).toBe(false);
    expect(first.content).toBe("abcdefgh");
    expect(limiter.used).toBe(8);

    // Only 7 bytes of budget remain — less than this 8-byte file: refuse.
    const second = limiter.read("abcdefgh");
    expect(second.error).toBe("budget-exhausted");
    expect(second.returnedBytes).toBe(0);
    expect(second.content).not.toContain("abcdefg");
    expect(limiter.used).toBe(8);
    expect(limiter.remaining).toBe(7);

    const third = limiter.read("xyz"); // fits in the 7 remaining bytes
    expect(third.content).toBe("xyz");
    expect(limiter.used).toBe(11);

    const fourth = limiter.read("abcd");
    expect(fourth.content).toBe("abcd");
    expect(limiter.used).toBe(15);

    const fifth = limiter.read("z");
    expect(fifth.error).toBe("budget-exhausted");
    expect(fifth.budgetExhausted).toBe(true);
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

  it("default cap covers the default maxSceneBytes (256 KiB)", () => {
    expect(DEFAULT_READ_MAX_BYTES).toBeGreaterThanOrEqual(256 * 1024);
  });

  it("keeps the budget at least as large as a custom per-call cap", () => {
    const limiter = new ReadLimiter({ maxBytes: 1024 * 1024 });
    expect(limiter.totalBudgetBytes).toBe(1024 * 1024);
  });
});
