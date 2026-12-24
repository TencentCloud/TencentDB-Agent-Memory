import { describe, expect, it } from "vitest";
import { decodeSecret, encodeSecret } from "./credential-codec.js";

describe("decodeSecret", () => {
  it("round-trips encoded secrets", () => {
    for (const plain of ["a", "ab", "abc", "token-with-utf8-令牌"]) {
      expect(decodeSecret(encodeSecret(plain))).toBe(plain);
    }
  });

  it("accepts canonical padding", () => {
    // "a" -> YQ==, "ab" -> YWI=: 末组剩余位为零，是规范形式。
    expect(decodeSecret("YQ==")).toBe("a");
    expect(decodeSecret("YWI=")).toBe("ab");
  });

  it("rejects non-canonical padding bits", () => {
    // YR== 与 YQ== 解出同一字节, 但 padding 位非零, Node 会静默忽略。
    expect(decodeSecret("YR==")).toBeNull();
    expect(decodeSecret("YWJ=")).toBeNull();
  });

  it("rejects bad charset, length and empty input", () => {
    expect(decodeSecret("YQ=")).toBeNull();
    expect(decodeSecret("YQ===")).toBeNull();
    expect(decodeSecret("Y!=")).toBeNull();
    expect(decodeSecret("")).toBeNull();
    expect(decodeSecret(null)).toBeNull();
    expect(decodeSecret(undefined)).toBeNull();
  });
});
