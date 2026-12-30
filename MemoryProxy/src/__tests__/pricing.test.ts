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

function expectMatched(entry: CreditPricingEntry, iso: string, expectedRuleId: string) {
  const res = resolveRulePricingDetail(null, entry, new Date(iso));
  expect(res.ruleId).toBe(expectedRuleId);
  expect(res.pricing).toEqual(NIGHT_PRICING);
}

function expectFallback(entry: CreditPricingEntry, iso: string) {
  const res = resolveRulePricingDetail(null, entry, new Date(iso));
  expect(res.ruleId).toBeUndefined();
  expect(res.pricing).toMatchObject(BASE_PRICING);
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
    expectFallback(entry, "2026-12-25T01:00:00+08:00");
    // Friday 21:59 CST -> before window start.
    expectFallback(entry, "2026-12-25T21:59:00+08:00");
    // Friday 22:00 CST -> inclusive start of Friday night.
    expectMatched(entry, "2026-12-25T22:00:00+08:00", "friday-night");
    // Saturday 00:00 CST & 05:59 CST -> continuation of Friday night.
    expectMatched(entry, "2026-12-26T00:00:00+08:00", "friday-night");
    expectMatched(entry, "2026-12-26T05:59:00+08:00", "friday-night");
    // Saturday 06:00 CST -> exclusive end of Friday night.
    expectFallback(entry, "2026-12-26T06:00:00+08:00");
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
    expectFallback(entry, "2026-12-27T01:00:00+08:00");
    expectMatched(entry, "2026-12-27T23:30:00+08:00", "sunday-night");
    expectMatched(entry, "2026-12-28T02:00:00+08:00", "sunday-night");
    expectFallback(entry, "2026-12-28T06:00:00+08:00");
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
    expectFallback(entry, "2026-12-28T01:00:00+08:00");
    // Saturday 01:00 CST belongs to Friday night -> MUST match weekday-night.
    expectMatched(entry, "2026-12-26T01:00:00+08:00", "weekday-night");
  });

  it("handles 22:00-00:00 where end parses to 0 (only [22:00, 24:00) on the listed weekday matches)", () => {
    const entry = makeEntry([
      {
        id: "friday-late",
        priority: 10,
        when: {
          weekdays: ["fri"],
          timeRanges: [{ start: "22:00", end: "00:00" }],
        },
        pricing: NIGHT_PRICING,
      },
    ]);

    expectFallback(entry, "2026-12-25T21:59:00+08:00");
    expectMatched(entry, "2026-12-25T22:00:00+08:00", "friday-late");
    expectMatched(entry, "2026-12-25T23:59:00+08:00", "friday-late");
    // Saturday 00:00 CST -> minuteOfDay === 0, not < 0, so exclusive end does not spill into Saturday.
    expectFallback(entry, "2026-12-26T00:00:00+08:00");
  });

  it("supports mixing a same-day range and an overnight range under one weekdays list", () => {
    const entry = makeEntry([
      {
        id: "friday-mixed",
        priority: 10,
        when: {
          weekdays: ["fri"],
          timeRanges: [
            { start: "09:00", end: "12:00" },
            { start: "22:00", end: "06:00" },
          ],
        },
        pricing: NIGHT_PRICING,
      },
    ]);

    // Friday morning same-day window matches; afternoon falls back.
    expectMatched(entry, "2026-12-25T10:00:00+08:00", "friday-mixed");
    expectFallback(entry, "2026-12-25T14:00:00+08:00");
    // Friday 01:00 (Thursday night) does NOT match; Friday 23:00 and Saturday 01:00 match.
    expectFallback(entry, "2026-12-25T01:00:00+08:00");
    expectMatched(entry, "2026-12-25T23:00:00+08:00", "friday-mixed");
    expectMatched(entry, "2026-12-26T01:00:00+08:00", "friday-mixed");
    // Saturday morning same-day window must NOT match Friday's rule.
    expectFallback(entry, "2026-12-26T10:00:00+08:00");
  });

  it("preserves same-day ranges, weekday-only rules, and overnight ranges without weekdays", () => {
    const sameDayEntry = makeEntry([
      {
        id: "fri-day",
        when: { weekdays: ["fri"], timeRanges: [{ start: "09:00", end: "18:00" }] },
        pricing: NIGHT_PRICING,
      },
    ]);
    expectMatched(sameDayEntry, "2026-12-25T10:00:00+08:00", "fri-day");
    expectFallback(sameDayEntry, "2026-12-26T10:00:00+08:00");

    const weekdayOnlyEntry = makeEntry([
      {
        id: "fri-all-day",
        when: { weekdays: ["fri"] },
        pricing: NIGHT_PRICING,
      },
    ]);
    expectMatched(weekdayOnlyEntry, "2026-12-25T01:00:00+08:00", "fri-all-day");
    expectFallback(weekdayOnlyEntry, "2026-12-26T01:00:00+08:00");

    const everyNightEntry = makeEntry([
      {
        id: "every-night",
        when: { timeRanges: [{ start: "22:00", end: "06:00" }] },
        pricing: NIGHT_PRICING,
      },
    ]);
    expectMatched(everyNightEntry, "2026-12-27T02:00:00+08:00", "every-night");
    expectFallback(everyNightEntry, "2026-12-27T12:00:00+08:00");
  });
});
