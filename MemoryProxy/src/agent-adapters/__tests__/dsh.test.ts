import { describe, expect, it } from "vitest";

import { dshAdapter } from "../dsh.js";

/**
 * dsh 的 session-title 请求与主对话共用同一个 `x-deepseek-harness-session-id`，
 * 唯一能在 body 上区分的只有结构性特征：没有 tools、thinking 关闭、system 是
 * 那句固定的标题提示。
 *
 * `max_tokens` 曾经也是判据（2026-08-14 抓包到 64，于是写死 <=128），但它只是
 * dsh-base 的发布配置：`fabd805` 调到 256、`3562e14` 又调到 4096，实验版
 * session-titles bundle 与用户 profile 还能改成别的值。2026-11-30 因此把一个
 * 4096 的标题请求判成 main，写进 L0 一对假问答（"Generate the session title…"
 * + 生成的标题）。
 *
 * 这里把上游用过的四个取值全部钉住：无论它是 64、256、4096 还是 8192，
 * 都必须判成 auxiliary。数值再变，这条测试会替我们先发现。
 */

const TITLE_SYSTEM_PROMPT = [
  "Create a concise title for an AI coding-assistant session from the supplied human messages.",
  "Return only the title on one line, **in plain text of natural language**, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.",
  "Use the language of the messages.",
  "Aim for about 5 words in non-CJK languages or 10 CJK characters.",
  "If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining.",
].join("\n");

const TITLE_USER_PROMPT =
  "Generate the session title from this JSON array of human messages:\n" +
  JSON.stringify([{ seq: 8, text: "Move the docs directory out of Git tracking" }]);

/** 线上抓到的形状：无 tools、thinking 关闭、首条是标题 system。 */
function titleBody(maxTokens: number): Record<string, unknown> {
  return {
    model: "deepseek-flash",
    stream: true,
    max_tokens: maxTokens,
    thinking: { type: "disabled" },
    messages: [
      { role: "system", content: TITLE_SYSTEM_PROMPT },
      { role: "user", content: TITLE_USER_PROMPT },
    ],
  };
}

/** 主对话：恒带 25+ 个工具，最后一条是真实用户输入。 */
function mainBody(): Record<string, unknown> {
  return {
    model: "deepseek-flash",
    stream: true,
    max_tokens: 393216,
    thinking: { type: "enabled" },
    tools: Array.from({ length: 25 }, (_, i) => ({ type: "function", function: { name: `tool_${i}` } })),
    messages: [
      { role: "system", content: "You are an AI agent powered by DeepSeek Harness." },
      { role: "user", content: "Move the docs directory out of Git tracking" },
    ],
  };
}

describe("dsh classifyRequest: title-gen", () => {
  it.each([
    ["0.2.1 时代（2026-08-06 起）", 64],
    ["2026-10-05 fabd805", 256],
    ["2026-10-06 3562e14（当前发布值）", 4096],
    ["用户把 maxOutputTokens 调更大", 8192],
    ["配置被调得极小", 16],
  ])("treats a title request with max_tokens=%s as auxiliary — %s", (_label, maxTokens) => {
    expect(dshAdapter.classifyRequest(titleBody(maxTokens))).toBe("auxiliary");
  });

  it("does not require max_tokens to be present", () => {
    const body = titleBody(4096);
    delete body.max_tokens;

    expect(dshAdapter.classifyRequest(body)).toBe("auxiliary");
  });

  it("treats an empty tools array as no tools", () => {
    expect(dshAdapter.classifyRequest({ ...titleBody(4096), tools: [] })).toBe("auxiliary");
  });
});

describe("dsh classifyRequest: main", () => {
  it("keeps a tool-bearing conversation as main even with a title-like system prompt", () => {
    const body = { ...titleBody(4096), tools: mainBody().tools };

    expect(dshAdapter.classifyRequest(body)).toBe("main");
  });

  it("keeps a normal conversation as main", () => {
    expect(dshAdapter.classifyRequest(mainBody())).toBe("main");
  });

  it("keeps a tool-less request as main when the system prompt is not the title prompt", () => {
    const body = {
      model: "deepseek-flash",
      thinking: { type: "disabled" },
      messages: [{ role: "system", content: "You are a helpful assistant." }, { role: "user", content: "hi" }],
    };

    expect(dshAdapter.classifyRequest(body)).toBe("main");
  });

  it("keeps a tool-less request as main when thinking stays enabled", () => {
    const body = { ...titleBody(4096), thinking: { type: "enabled" } };

    expect(dshAdapter.classifyRequest(body)).toBe("main");
  });

  it("keeps a request without messages as main", () => {
    expect(dshAdapter.classifyRequest({ model: "deepseek-flash", thinking: { type: "disabled" } })).toBe("main");
    expect(
      dshAdapter.classifyRequest({ model: "deepseek-flash", thinking: { type: "disabled" }, messages: [] }),
    ).toBe("main");
  });
});

describe("dsh classifyRequest: compaction", () => {
  it("classifies by the compact header without reading the body", () => {
    expect(
      dshAdapter.classifyRequest(mainBody(), "/v1/chat/completions", { "x-deepseek-harness-compact": "1" }),
    ).toBe("auxiliary");
  });

  it("ignores a compact header that is not exactly '1'", () => {
    expect(
      dshAdapter.classifyRequest(mainBody(), "/v1/chat/completions", { "x-deepseek-harness-compact": "0" }),
    ).toBe("main");
  });
});

describe("dsh extractUserText", () => {
  it("returns string content as-is", () => {
    expect(dshAdapter.extractUserText("Move the docs directory out of Git tracking")).toBe(
      "Move the docs directory out of Git tracking",
    );
  });

  it("reads the last text block of an anthropic-style content array", () => {
    const content = [
      { type: "text", text: "<system-reminder>workspace D:\\demo</system-reminder>" },
      { type: "text", text: "Move the docs directory out of Git tracking" },
    ];

    expect(dshAdapter.extractUserText(content)).toBe("Move the docs directory out of Git tracking");
  });
});
