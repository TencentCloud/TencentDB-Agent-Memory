import { describe, expect, it } from "vitest";
import { applyL1Template, getExtractMemoriesSystemPrompt } from "./l1-extraction.js";
import { buildSceneExtractionPrompt } from "./scene-extraction.js";

const template = { memoryPromptId: "test-template", version: 1, prompt: "## 提取偏好\n保留长期偏好。" };

describe("chat memory extraction identity", () => {
  it.each(["built-in", "tenant template"] as const)("keeps user references generic in the %s L1 prompt", (mode) => {
    const base = getExtractMemoriesSystemPrompt("chat");
    const prompt = mode === "built-in" ? base : applyL1Template(base, template, "chat");

    expect(prompt).not.toMatch(/\[姓名\]|[（(]\s*姓名\s*[）)]|\(Maya\)/i);
    expect(prompt).not.toContain("全局唯一");
    expect(prompt).toContain("通用称呼（如「用户」或 \"the user\"）");
    expect(prompt).toContain("不要猜测姓名");
    expect(prompt).toContain("用户明确陈述的身份事实仍可按规则提取");
    if (mode === "tenant template") {
      expect(prompt).toContain(template.prompt);
    }
  });

  it.each(["built-in", "tenant template"] as const)("requires explicit evidence before adding a name in the %s L2 prompt", (mode) => {
    const { systemPrompt } = buildSceneExtractionPrompt({
      memoriesJson: "[]",
      sceneSummaries: "",
      currentTimestamp: "2026-01-01T00:00:00Z",
      maxScenes: 10,
      ...(mode === "tenant template" ? { template } : {}),
    });

    expect(systemPrompt).toContain("只有输入记忆明确记录了用户本人陈述的姓名，才可新增或更新姓名");
    expect(systemPrompt).toContain("不可推断或补填");
  });
});
