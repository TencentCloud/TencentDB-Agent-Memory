import { describe, expect, it } from "vitest";
import { resolveRulePricingDetail } from "../pricing.js";
import type { CreditPricingEntry, PricingRule } from "../types.js";

const BASE_PRICING = {
  input: 10,
  output: 20,
  cacheRead: 1,
  cacheWrite5m: 2,
  cacheWrite1h: 3,
};

const NIGHT_PRICING = {
  input: 5,
  output: 10,
  cacheRead: 0.5,
  cacheWrite5m: 1,
  cacheWrite1h: 1.5,
};

function makeEntry(rules: PricingRule[]): CreditPricingEntry {
  return {
    name: "test-model",
    modelName: "Test Model",
    ...BASE_PRICING,
    rules,
  };
}

describe("resolveRulePricingDetail overnight weekday windows", () => {
  it("applies Friday night 22:00-06:00 (Asia/Shanghai) to Friday 22:00 and Saturday 01:00, not Friday 01:00", () => {
    const entry = makeEntry([
      {
        id: "friday-night",
        priority: 10,
        when: {
          weekdays: ["fri"],
          timeRanges: [{ start: "22:00", end: "06:00" }],
        },
        pricing: NIGHT_PRICING,
      },
    ]);

    // 2026-12-25 is Friday in Asia/Shanghai.
    // Friday 01:00 CST is Thursday night -> must NOT match Friday night.
    expect(resolveRulePricingDetail(null, entry, new Date("2026-12-25T01:00:00+08:00")).ruleId).toBeUndefined();
    // Friday 21:59 CST -> before window start.
    expect(resolveRulePricingDetail(null, entry, new Date("2026-12-25T21:59:00+08:00")).ruleId).toBeUndefined();
    // Friday 22:00 CST -> inclusive start of Friday night.
    expect(resolveRulePricingDetail(null, entry, new Date("2026-12-25T22:00:00+08:00")).ruleId).toBe("friday-night");
    // Saturday 00:00 CST & 05:59 CST -> continuation of Friday night.
    expect(resolveRulePricingDetail(null, entry, new Date("2026-12-26T00:00:00+08:00")).ruleId).toBe("friday-night");
    expect(resolveRulePricingDetail(null, entry, new Date("2026-12-26T05:59:00+08:00")).ruleId).toBe("friday-night");
    // Saturday 06:00 CST -> exclusive end of Friday night.
    expect(resolveRulePricingDetail(null, entry, new Date("2026-12-26T06:00:00+08:00")).ruleId).toBeUndefined();
  });

  it("wraps Sunday night 22:00-06:00 across the week boundary into Monday morning", () => {
    const entry = makeEntry([
      {
        id: "sunday-night",
        priority: 10,
        when: {
          weekdays: ["sun"],
          timeRanges: [{ start: "22:00", end: "06:00" }],
        },
        pricing: NIGHT_PRICING,
      },
    ]);

    // 2026-12-27 is Sunday, 2026-12-28 is Monday in Asia/Shanghai.
    expect(resolveRulePricingDetail(null, entry, new Date("2026-12-27T01:00:00+08:00")).ruleId).toBeUndefined();
    expect(resolveRulePricingDetail(null, entry, new Date("2026-12-27T23:30:00+08:00")).ruleId).toBe("sunday-night");
    expect(resolveRulePricingDetail(null, entry, new Date("2026-12-28T02:00:00+08:00")).ruleId).toBe("sunday-night");
    expect(resolveRulePricingDetail(null, entry, new Date("2026-12-28T06:00:00+08:00")).ruleId).toBeUndefined();
  });

  it("does not apply weekday-night (mon-fri 22:00-06:00) to Sunday night / Monday 01:00, and keeps Friday night / Saturday 01:00", () => {
    const entry = makeEntry([
      {
        id: "weekday-night",
        priority: 10,
        when: {
          weekdays: ["mon", "tue", "wed", "thu", "fri"],
          timeRanges: [{ start: "22:00", end: "06:00" }],
        },
        pricing: NIGHT_PRICING,
      },
    ]);

    // Monday 01:00 CST belongs to Sunday night -> must NOT match weekday-night.
    expect(resolveRulePricingDetail(null, entry, new Date("2026-12-28T01:00:00+08:00")).ruleId).toBeUndefined();
    // Saturday 01:00 CST belongs to Friday night -> MUST match weekday-night.
    expect(resolveRulePricingDetail(null, entry, new Date("2026-12-26T01:00:00+08:00")).ruleId).toBe("weekday-night");
  });

  it("preserves same-day ranges, weekday-only rules, and overnight ranges without weekdays", () => {
    const sameDayEntry = makeEntry([
      {
        id: "fri-day",
        when: { weekdays: ["fri"], timeRanges: [{ start: "09:00", end: "18:00" }] },
        pricing: NIGHT_PRICING,
      },
    ]);
    expect(resolveRulePricingDetail(null, sameDayEntry, new Date("2026-12-25T10:00:00+08:00")).ruleId).toBe("fri-day");
    expect(resolveRulePricingDetail(null, sameDayEntry, new Date("2026-12-26T10:00:00+08:00")).ruleId).toBeUndefined();

    const weekdayOnlyEntry = makeEntry([
      {
        id: "fri-all-day",
        when: { weekdays: ["fri"] },
        pricing: NIGHT_PRICING,
      },
    ]);
    expect(resolveRulePricingDetail(null, weekdayOnlyEntry, new Date("2026-12-25T01:00:00+08:00")).ruleId).toBe("fri-all-day");
    expect(resolveRulePricingDetail(null, weekdayOnlyEntry, new Date("2026-12-26T01:00:00+08:00")).ruleId).toBeUndefined();

    const everyNightEntry = makeEntry([
      {
        id: "every-night",
        when: { timeRanges: [{ start: "22:00", end: "06:00" }] },
        pricing: NIGHT_PRICING,
      },
    ]);
    expect(resolveRulePricingDetail(null, everyNightEntry, new Date("2026-12-27T02:00:00+08:00")).ruleId).toBe("every-night");
    expect(resolveRulePricingDetail(null, everyNightEntry, new Date("2026-12-27T12:00:00+08:00")).ruleId).toBeUndefined();
  });
});
