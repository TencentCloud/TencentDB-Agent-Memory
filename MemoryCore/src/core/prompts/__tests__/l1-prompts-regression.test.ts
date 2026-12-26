/**
 * Runtime compatibility guard: ensure #1213 edits to EXTRACT_MEMORIES_SYSTEM_PROMPT
 * preserve v2.0.4's `applyL1Template()` slot anchors (`### 任务一：` / `### 任务三：`)
 * so custom tenant L1 templates never throw at runtime.
 */
import { describe, expect, it } from "vitest";
import {
  EXTRACT_MEMORIES_SYSTEM_PROMPT,
  EXTRACT_WORK_MEMORIES_SYSTEM_PROMPT,
  applyL1Template,
} from "../l1-extraction.js";

describe("applyL1Template slot compatibility after #1213 prompt update", () => {
  it("replaces the extraction-rules slot without throwing and keeps the system-owned JSON contract", () => {
    const tpl = {
      memoryPromptId: "mp-custom-1",
      version: 1,
      prompt: "只提取与项目排期和接口契约有关的长期信息，忽略一次性问答。",
    };

    for (const [base, mode] of [
      [EXTRACT_MEMORIES_SYSTEM_PROMPT, "chat"],
      [EXTRACT_WORK_MEMORIES_SYSTEM_PROMPT, "code"],
    ] as const) {
      const rendered = applyL1Template(base, tpl, mode);
      expect(rendered).toContain("<CUSTOM_OUTPUT_TEMPLATE");
      expect(rendered).toContain(tpl.prompt);
      expect(rendered).toContain("### 任务三：输出格式规范（JSON）");
    }
  });
});
