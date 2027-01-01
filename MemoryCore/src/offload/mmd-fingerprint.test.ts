import { describe, expect, it } from "vitest";

import { computeMmdFingerprint } from "./mmd-fingerprint.js";

const PREFIX = "x".repeat(64);

describe("computeMmdFingerprint", () => {
  it("changes for an equal-length edit after the old 64-char prefix", () => {
    const before = `${PREFIX}status: todo`;
    const after = `${PREFIX}status: done`;

    expect(after).toHaveLength(before.length);
    expect(computeMmdFingerprint(after)).not.toBe(computeMmdFingerprint(before));
  });

  it("stays stable for identical content", () => {
    const content = `${PREFIX}status: doing`;
    expect(computeMmdFingerprint(content)).toBe(computeMmdFingerprint(content));
  });
});
