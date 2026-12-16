import { describe, expect, it } from "vitest";

import { decodeSecret, encodeSecret } from "./credential-codec.js";

describe("decodeSecret", () => {
  it("round-trips what encodeSecret produced", () => {
    const plain = "ghp_token-令牌-🔑";
    expect(decodeSecret(encodeSecret(plain))).toBe(plain);
  });

  it("rejects missing and malformed base64", () => {
    expect(decodeSecret(undefined)).toBeNull();
    expect(decodeSecret(null)).toBeNull();
    expect(decodeSecret("")).toBeNull();
    expect(decodeSecret("not base64!")).toBeNull();
    expect(decodeSecret("abc")).toBeNull();
  });

  it("rejects bytes that are not valid UTF-8 instead of returning U+FFFD", () => {
    // 0xff is never a valid UTF-8 leading byte; Buffer#toString would turn it
    // into "\uFFFD" and hand the caller a bogus, non-empty token.
    const truncated = Buffer.from([0xff]).toString("base64");
    expect(decodeSecret(truncated)).toBeNull();

    // Truncated multi-byte sequence: a lone continuation byte.
    const danglingContinuation = Buffer.from([0xe4, 0xb8]).toString("base64");
    expect(decodeSecret(danglingContinuation)).toBeNull();
  });

  it("keeps a leading BOM like the previous Buffer decoding", () => {
    const withBom = "\uFEFFsecret";
    expect(decodeSecret(encodeSecret(withBom))).toBe(withBom);
  });
});
