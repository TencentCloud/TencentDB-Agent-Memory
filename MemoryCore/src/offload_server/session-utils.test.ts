import { describe, expect, it } from "vitest";

import { buildOffloadBasePath, sanitizeSessionId } from "./session-utils.js";

describe("sanitizeSessionId", () => {
  it("keeps dots that are part of a name", () => {
    expect(sanitizeSessionId("alice.wang")).toBe("alice.wang");
    expect(buildOffloadBasePath("alice.wang")).toBe("offload/alice.wang");
  });

  it("replaces a dotted-only id so it cannot leave the session directory", () => {
    expect(sanitizeSessionId(".")).toBe("_");
    expect(sanitizeSessionId("..")).toBe("__");
    expect(sanitizeSessionId("...")).toBe("___");
    expect(buildOffloadBasePath("..")).toBe("offload/__");
  });

  it("still replaces characters that are not allowed in a path", () => {
    expect(sanitizeSessionId("a/b:c")).toBe("a_b_c");
  });
});
