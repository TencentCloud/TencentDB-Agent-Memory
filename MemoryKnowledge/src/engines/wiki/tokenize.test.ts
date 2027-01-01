import { describe, expect, it } from "vitest";
import { tokenize } from "./manager";

describe("wiki tokenize", () => {
  it("keeps BMP Chinese bigram behavior", () => {
    expect(tokenize("中文测试")).toEqual(["中文", "文测", "测试", "中文测试"]);
  });

  it("produces bigrams for astral CJK ideographs", () => {
    expect(tokenize("𠀀𠀁𠀂")).toEqual(["𠀀𠀁", "𠀁𠀂", "𠀀𠀁𠀂"]);
  });

  it("splits mixed Latin and astral CJK tokens at the same boundaries", () => {
    expect(tokenize("l0𠀀读取")).toEqual(["l0", "𠀀读", "读取", "𠀀读取"]);
  });
});
