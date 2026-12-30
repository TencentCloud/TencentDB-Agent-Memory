import { describe, expect, it } from "vitest";

import { decodeSecret, encodeSecret } from "./credential-codec.js";

describe("decodeSecret padding-bit canonicality (#2240)", () => {
  it("rejects base64 whose padding bits are non-zero", () => {
    // All of these decode to "a" / "ab" (Node ignores the unused bits) but
    // are not what encodeSecret() would ever write.
    expect(decodeSecret("YR==")).toBeNull();
    expect(decodeSecret("Yf==")).toBeNull();
    expect(decodeSecret("YWK=")).toBeNull();
    expect(decodeSecret("YWJ=")).toBeNull();
  });

  it("still accepts canonical base64", () => {
    expect(decodeSecret("YQ==")).toBe("a");
    expect(decodeSecret("YWJj")).toBe("abc");
    expect(decodeSecret("w6k=")).toBe("é");
    expect(decodeSecret("77+9")).toBe("�");
  });

  it("round-trips everything encodeSecret writes", () => {
    for (const plain of ["s3cr3t-token", "令牌-密钥-abc", "a", "abc", "a\u0000b"]) {
      expect(decodeSecret(encodeSecret(plain))).toBe(plain);
    }
  });
});
