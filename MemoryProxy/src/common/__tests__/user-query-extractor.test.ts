import { describe, expect, it } from "vitest";
import {
  extractUserQueryText,
  isDshRuntimeContextSnapshot,
} from "../user-query-extractor.js";
import { extractLatestUserMessage } from "../../tdai/recorder.js";

const SAMPLED_STEP_1 = [
  "Time sampled while preparing turn 1, step 1: 2026-12-04T22:59:30+08:00[Asia/Shanghai]",
  "Browser time zone for this request: unavailable. Ask the user to clarify otherwise-unqualified dates and times.",
  "Elapsed since the preceding model-visible message: unavailable.",
].join("\n");

const SAMPLED_STEP_2 = [
  "Time sampled while preparing turn 1, step 2: 2026-12-04T22:59:30+08:00[Asia/Shanghai]",
  "Browser time zone for this request: unavailable. Ask the user to clarify otherwise-unqualified dates and times.",
  "Elapsed since the preceding step context: 0s.",
].join("\n");

describe("isDshRuntimeContextSnapshot", () => {
  it("matches the DSH runtime-context prefix", () => {
    expect(isDshRuntimeContextSnapshot("Current runtime context. cwd=/workspace")).toBe(true);
    expect(isDshRuntimeContextSnapshot("  Current runtime context. policy=danger-full-access")).toBe(true);
  });

  it("does not match a real user question that only mentions the phrase", () => {
    expect(isDshRuntimeContextSnapshot("请解释 Current runtime context. 是什么")).toBe(false);
  });
});

describe("extractUserQueryText", () => {
  it("discards a DSH runtime-context snapshot", () => {
    const raw = [
      "Current runtime context. This snapshot supersedes earlier runtime-context snapshots.",
      "Current DSH file policy: danger-full-access.",
      "cwd=/workspace",
    ].join("\n");
    expect(extractUserQueryText(raw)).toBe("");
  });

  it("strips a standalone system-reminder to empty", () => {
    expect(extractUserQueryText("<system-reminder>internal metadata</system-reminder>")).toBe("");
  });

  it("keeps a real user question", () => {
    expect(extractUserQueryText("请检查这个项目并修复问题")).toBe("请检查这个项目并修复问题");
  });

  it("still extracts an explicit user_query block", () => {
    expect(extractUserQueryText("<user_query>fix the login bug</user_query>")).toBe("fix the login bug");
  });

  // issue #2055: dsh 0.2.2+ 在每个 step 前追加时间采样前言。
  it("strips a standalone dsh time-sampled preamble to empty", () => {
    expect(extractUserQueryText(SAMPLED_STEP_2)).toBe("");
  });

  it("keeps the real user input and drops the merged preamble (dsh rc.5 block merge)", () => {
    // recorder 用 "\n" 拼接 text blocks；rc.5 把前言并进前一条 user 消息。
    const raw = `请帮我把发布窗口改到周五\n\n${SAMPLED_STEP_1}`;
    expect(extractUserQueryText(raw)).toBe("请帮我把发布窗口改到周五");
  });

  it("keeps a user question that resembles the preamble but has no ISO timestamp", () => {
    const raw = "Time sampled while preparing turn 1, step 2: 是什么意思？";
    expect(extractUserQueryText(raw)).toBe(raw);
  });
});

describe("extractLatestUserMessage", () => {
  it("skips tool_result + preamble messages and falls back to the real user turn", () => {
    // 与 rc.5 线上报文同形：第一条 user 消息合并了真实输入/元数据/前言；
    // step 2 的 user 消息只有 tool_result 与前言。
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "请帮我把发布窗口改到周五" },
          { type: "text", text: "<system-reminder>\nworkspace instructions</system-reminder>" },
          { type: "text", text: SAMPLED_STEP_1 },
        ],
      },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "ok" },
          { type: "text", text: SAMPLED_STEP_2 },
        ],
      },
    ];

    expect(extractLatestUserMessage(messages)).toEqual({
      role: "user",
      content: "请帮我把发布窗口改到周五",
    });
  });
});
