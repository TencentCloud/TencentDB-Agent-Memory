import { describe, expect, it } from "vitest";

import {
  capProfileText as pluginCapProfileText,
  stripSceneNavigation as pluginStripSceneNavigation,
} from "../../../openclaw-plugin/src/format.js";
import { parseSceneBlock } from "../scene/scene-format.js";
import { stripSceneNavigation as coreStripSceneNavigation } from "../scene/scene-navigation.js";
import {
  DEFAULT_PERSONA_MAX_CODE_POINTS,
  SCENE_SUMMARY_MAX_CODE_POINTS,
  capProfileText,
  capSceneSummary,
  codePointLength,
  normalizeSceneSummaryMeta,
  upsertSceneEventTimeMeta,
} from "./profile-length.js";

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("profile-length pure helpers (#2085)", () => {
  it("preserves empty and within-limit strings byte-for-byte", () => {
    expect(capProfileText("", 2000)).toBe("");
    expect(capSceneSummary("")).toBe("");

    const exact = `${"🔥".repeat(500)}${"中".repeat(1500)}`; // 2000 code points, 2500 UTF-16 code units
    expect(codePointLength(exact)).toBe(DEFAULT_PERSONA_MAX_CODE_POINTS);
    expect(exact.length).toBe(2500);
    expect(capProfileText(exact, DEFAULT_PERSONA_MAX_CODE_POINTS)).toBe(exact);

    const exactSummary = `Summary ${"🚀".repeat(192)}`; // 200 code points
    expect(codePointLength(exactSummary)).toBe(SCENE_SUMMARY_MAX_CODE_POINTS);
    expect(capSceneSummary(exactSummary)).toBe(exactSummary);
  });

  it("enforces limit+1 with ellipsis counted inside budget and stays idempotent", () => {
    const overByOne = "汉".repeat(2001);
    const capped = capProfileText(overByOne, 2000);
    expect(codePointLength(capped)).toBe(2000);
    expect(capped.endsWith("…")).toBe(true);
    expect(capProfileText(capped, 2000)).toBe(capped);

    const summaryOverByOne = "a".repeat(201);
    const cappedSummary = capSceneSummary(summaryOverByOne);
    expect(codePointLength(cappedSummary)).toBe(200);
    expect(cappedSummary.endsWith("…")).toBe(true);
    expect(capSceneSummary(cappedSummary)).toBe(cappedSummary);
  });

  it("never splits surrogate pairs on astral emoji boundaries", () => {
    const emojiStream = "🔥🚀🎯🧩".repeat(600); // 2400 code points, 4800 UTF-16 units
    for (const limit of [1, 2, 199, 200, 1200, 2000]) {
      const out = capProfileText(emojiStream, limit);
      expect(codePointLength(out)).toBeLessThanOrEqual(limit);
      expect(hasLoneSurrogate(out)).toBe(false);
      expect(out.includes("\uFFFD")).toBe(false);
      expect(capProfileText(out, limit)).toBe(out);
    }
  });

  it("does not waste budget when a short title precedes a long uninterrupted body", () => {
    const doc = `# User Narrative Profile\n\n${"连续无空格正文".repeat(400)}`;
    const out = capProfileText(doc, 2000);
    expect(codePointLength(out)).toBeGreaterThanOrEqual(1500);
    expect(codePointLength(out)).toBeLessThanOrEqual(2000);
    expect(out.startsWith("# User Narrative Profile\n\n")).toBe(true);
    expect(out.endsWith("…")).toBe(true);
  });

  it("snaps to paragraph/sentence boundaries near the tail and skips orphan headings across both \\n\\n and \\n", () => {
    const prefix = `${"稳定画像段落内容。".repeat(180)}\n\n`; // 1622 code points
    const orphanHeading = "## 🧩 Chapter 4: Deep Insights\n";
    const tail = "未写完的冗长尾部".repeat(80);
    const out = capProfileText(`${prefix}${orphanHeading}${tail}`, 2000);

    expect(codePointLength(out)).toBeLessThanOrEqual(2000);
    expect(out.includes("## 🧩 Chapter 4: Deep Insights…")).toBe(false);
    expect(capProfileText(out, 2000)).toBe(out);

    // Paragraph break immediately after a bare heading must also skip the orphan heading
    const headingBeforeParagraphBreak = `${"a".repeat(80)}\n## Title\n\n${"b".repeat(50)}`;
    expect(capProfileText(headingBeforeParagraphBreak, 100)).toBe(`${"a".repeat(80)}…`);
  });

  it("avoids slicing inside escaped XML entities near the boundary, including at index 0", () => {
    const base = "x".repeat(1990);
    const withEscapedTag = `${base}&lt;/user-persona&gt;trailing`;
    const out = capProfileText(withEscapedTag, 2000);
    expect(codePointLength(out)).toBeLessThanOrEqual(2000);
    expect(out).toBe(`${base}…`);

    // Entity starting at index 0 must collapse cleanly to ellipsis instead of `&am…`
    expect(capProfileText("&amp;xyz", 4)).toBe("…");
    expect(capProfileText("&lt;/user-persona&gt;", 6)).toBe("…");

    // Sweep EVERY truncation budget across an escaped tag (incl. partial closing `&` / `&g` / `&gt`)
    const tagSamples = [
      "&lt;/user-persona&gt;rest",
      "prefix &lt;/user-persona&gt; rest",
    ];
    for (const sample of tagSamples) {
      for (let limit = 1; limit <= sample.length + 2; limit++) {
        const coreOut = capProfileText(sample, limit);
        const pluginOut = pluginCapProfileText(sample, limit);
        expect(pluginOut).toBe(coreOut);
        expect(codePointLength(coreOut)).toBeLessThanOrEqual(limit);
        // Must never leave an unclosed `&lt;...` without its matching `&gt;` or a partial `&...` entity
        const withoutCompleteTags = coreOut.replace(/&lt;\/?[a-zA-Z0-9_-]+&gt;/g, "");
        expect(withoutCompleteTags).not.toContain("&lt;");
        expect(withoutCompleteTags).not.toMatch(/&[a-zA-Z0-9#]*…$/);
      }
    }
  });

  it("collapses multiline summaries into a single capped line", () => {
    const messy = "First clause of summary\r\nsecond line\twith   extra spaces and " + "word ".repeat(60);
    const out = capSceneSummary(messy);
    expect(out.includes("\n")).toBe(false);
    expect(out.includes("\r")).toBe(false);
    expect(out.includes("\t")).toBe(false);
    expect(codePointLength(out)).toBeLessThanOrEqual(200);
  });

  it("normalizes only META.summary while preserving unknown META keys, CRLF, last_event_time, and body", () => {
    const longSummary = "这是一个长达三百九十二字的场景摘要测试，".repeat(20); // 400 code points
    const body = "## 核心特征\r\n正文包含 summary: 不应被误改的行，以及完整内容。\r\n";
    const rawCrlf = [
      "-----META-START-----",
      "created: 2026-12-01T00:00:00.000Z",
      "updated: 2026-12-02T00:00:00.000Z",
      "custom_meta: keep_verbatim_123",
      `summary: ${longSummary}`,
      "heat: 42",
      "last_event_time: 2026-12-02T01:02:03.000Z",
      "-----META-END-----",
      "",
      body,
    ].join("\r\n");

    const normalized = normalizeSceneSummaryMeta(rawCrlf);
    expect(normalized).not.toBe(rawCrlf);
    expect(normalized.includes("\r\ncustom_meta: keep_verbatim_123\r\n")).toBe(true);
    expect(normalized.includes("\r\nlast_event_time: 2026-12-02T01:02:03.000Z\r\n")).toBe(true);
    expect(normalized.endsWith(`\r\n\r\n${body}`)).toBe(true);

    const summaryMatch = normalized.match(/^summary: ([^\r\n]*)\r$/m);
    expect(summaryMatch).not.toBeNull();
    expect(codePointLength(summaryMatch![1]!)).toBeLessThanOrEqual(200);

    // Second pass is a byte-for-byte no-op
    expect(normalizeSceneSummaryMeta(normalized)).toBe(normalized);
  });

  it("never swallows adjacent no-space or empty META fields (heat:7, custom:) on short, long, or multiline summaries", () => {
    for (const eol of ["\n", "\r\n"]) {
      // 1. Short summary: strict byte-for-byte no-op
      const shortRaw = [
        "-----META-START-----",
        "created: 2026-12-01T00:00:00.000Z",
        "updated: 2026-12-02T00:00:00.000Z",
        "summary: okay",
        "heat:7",
        "custom:",
        "-----META-END-----",
        "",
        "## Body",
      ].join(eol);
      expect(normalizeSceneSummaryMeta(shortRaw)).toBe(shortRaw);
      expect(parseSceneBlock(shortRaw, "t.md").meta.heat).toBe(7);

      // 2. Oversized single-line summary before `heat:7` and `custom:`
      const longSummary = "超长单行摘要文本测试，".repeat(30); // 330 code points
      const longRaw = shortRaw.replace("summary: okay", `summary:${longSummary}`);
      const longNorm = normalizeSceneSummaryMeta(longRaw);
      expect(longNorm).toContain(`${eol}heat:7${eol}custom:${eol}-----META-END-----`);
      const parsedLong = parseSceneBlock(longNorm, "t.md");
      expect(parsedLong.meta.heat).toBe(7);
      expect(codePointLength(parsedLong.meta.summary)).toBeLessThanOrEqual(200);
      expect(normalizeSceneSummaryMeta(longNorm)).toBe(longNorm);

      // 3. Multi-line spilled summary before `heat:7` and `custom:`
      const spilledRaw = shortRaw.replace(
        "summary: okay",
        `summary: first line of summary${eol}  spilled continuation ${"detail ".repeat(40)}`,
      );
      const spilledNorm = normalizeSceneSummaryMeta(spilledRaw);
      expect(spilledNorm).toContain(`${eol}heat:7${eol}custom:${eol}-----META-END-----`);
      const parsedSpilled = parseSceneBlock(spilledNorm, "t.md");
      expect(parsedSpilled.meta.heat).toBe(7);
      expect(parsedSpilled.meta.summary.startsWith("first line of summary spilled continuation")).toBe(true);
      expect(codePointLength(parsedSpilled.meta.summary)).toBeLessThanOrEqual(200);

      // 4. Adjacent META field containing U+2028 / U+2029 must NEVER be swallowed into summary
      const unicodeSepRaw = [
        "-----META-START-----",
        "summary: okay",
        "custom: left\u2028right",
        "custom_para: top\u2029bottom",
        "heat:7",
        "-----META-END-----",
        "",
        "## Body",
      ].join(eol);
      expect(normalizeSceneSummaryMeta(unicodeSepRaw)).toBe(unicodeSepRaw);

      const unicodeSepLongRaw = unicodeSepRaw.replace("summary: okay", `summary: ${longSummary}`);
      const unicodeSepLongNorm = normalizeSceneSummaryMeta(unicodeSepLongRaw);
      expect(unicodeSepLongNorm).toContain(
        `${eol}custom: left\u2028right${eol}custom_para: top\u2029bottom${eol}heat:7${eol}-----META-END-----`,
      );
      expect(parseSceneBlock(unicodeSepLongNorm, "t.md").meta.heat).toBe(7);
    }
  });

  it("upserts META.last_event_time surgically without losing custom META fields or CRLF", () => {
    const rawCrlf = [
      "-----META-START-----",
      "created: 2026-12-01T00:00:00.000Z",
      "updated: 2026-12-02T00:00:00.000Z",
      "summary: concise",
      "heat:7",
      "custom_flag: keep_me",
      "-----META-END-----",
      "",
      "## Body\r\nLine 2\r\n",
    ].join("\r\n");

    const inserted = upsertSceneEventTimeMeta(rawCrlf, "2026-12-06T12:00:00.000Z");
    expect(inserted).toContain("\r\nheat:7\r\ncustom_flag: keep_me\r\nlast_event_time: 2026-12-06T12:00:00.000Z\r\n-----META-END-----");
    expect(inserted.endsWith("\r\n\r\n## Body\r\nLine 2\r\n")).toBe(true);

    // Idempotent when unchanged, surgical update when bumped
    expect(upsertSceneEventTimeMeta(inserted, "2026-12-06T12:00:00.000Z")).toBe(inserted);
    const bumped = upsertSceneEventTimeMeta(inserted, "2026-12-07T00:00:00.000Z");
    expect(bumped).toContain("\r\nlast_event_time: 2026-12-07T00:00:00.000Z\r\n-----META-END-----");
    expect(bumped).toContain("\r\ncustom_flag: keep_me\r\n");

    // Pure-Markdown scene (incl. leading blank lines) gets a valid synthesized META header:
    // empty fields round-trip as "" (never swallowing next line like `heat: 0`) and raw body bytes stay intact
    for (const eol of ["\n", "\r\n"]) {
      const bareMarkdown = `${eol}${eol}## Bare Scene${eol}Only Markdown body.${eol}`;
      const withMeta = upsertSceneEventTimeMeta(bareMarkdown, "2026-12-06T12:00:00.000Z");
      const parsedBare = parseSceneBlock(withMeta, "bare.md");
      expect(parsedBare.meta.created).toBe("");
      expect(parsedBare.meta.updated).toBe("");
      expect(parsedBare.meta.summary).toBe("");
      expect(parsedBare.meta.heat).toBe(0);
      expect(parsedBare.meta.last_event_time).toBe("2026-12-06T12:00:00.000Z");
      expect(parsedBare.content).toBe(`## Bare Scene${eol}Only Markdown body.`);

      const afterMetaEnd = withMeta.slice(
        withMeta.indexOf("-----META-END-----") + "-----META-END-----".length,
      );
      expect(afterMetaEnd).toBe(`${eol}${eol}${bareMarkdown}`);
      expect(upsertSceneEventTimeMeta(withMeta, "2026-12-06T12:00:00.000Z")).toBe(withMeta);
    }
  });

  it("keeps standalone openclaw-plugin helper behavior identical on shared vectors", () => {
    const capVectors = [
      "",
      "short persona",
      "&amp;xyz",
      `${"a".repeat(80)}\n## Title\n\n${"b".repeat(50)}`,
      `${"🔥".repeat(500)}${"中".repeat(1500)}`,
      `# User Narrative Profile\n\n${"段落一内容。".repeat(260)}`,
      `${"a".repeat(1992)}&lt;/user-persona&gt;overflow`,
    ];
    for (const v of capVectors) {
      for (const limit of [4, 100, 2000]) {
        expect(pluginCapProfileText(v, limit)).toBe(capProfileText(v, limit));
      }
    }

    const navVectors = [
      {
        input: "# User Narrative Profile\n\nBody mentions `## 🗺️ Scene Navigation` mid-line.\n\nSecond paragraph.\n\n---\n## 🗺️ Scene Navigation (Scene Index)\n- foo.md",
        expected: "# User Narrative Profile\n\nBody mentions `## 🗺️ Scene Navigation` mid-line.\n\nSecond paragraph.",
      },
      {
        input: "# User Narrative Profile\r\n\r\nCRLF body.\r\n\r\n---\r\n## 🗺️ Scene Navigation (Scene Index)\r\n- foo.md\r\n",
        expected: "# User Narrative Profile\r\n\r\nCRLF body.",
      },
      {
        input: "# User Narrative Profile\n\nNo divider before nav.\n## 🗺️ Scene Navigation\n- foo.md",
        expected: "# User Narrative Profile\n\nNo divider before nav.",
      },
      {
        input: "# User Narrative Profile\n\nInline quote `## 🗺️ Scene Navigation` stays intact.\n\nFinal paragraph.",
        expected: "# User Narrative Profile\n\nInline quote `## 🗺️ Scene Navigation` stays intact.\n\nFinal paragraph.",
      },
    ];
    for (const { input, expected } of navVectors) {
      expect(coreStripSceneNavigation(input)).toBe(expected);
      expect(pluginStripSceneNavigation(input)).toBe(expected);
    }
  });
});
