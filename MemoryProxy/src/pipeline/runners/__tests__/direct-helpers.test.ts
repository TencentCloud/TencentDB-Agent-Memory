import { describe, expect, it } from "vitest";
import { buildDirectUpstreamUrl } from "../direct-helpers.js";

describe("buildDirectUpstreamUrl", () => {
  const base = "https://gateway.example/v1";
  const path = "/direct/v1/chat/completions";
  const request = "https://proxy.example" + path;

  it("routes to the endpoint before a configured API version", () => {
    const url = buildDirectUpstreamUrl(base + "/?api-version=2024-10-01", path, request);
    expect(url).toBe(base + "/chat/completions?api-version=2024-10-01");
  });

  it("keeps both raw queries, including repeated keys and encoded delimiters", () => {
    const url = buildDirectUpstreamUrl(
      base + "?route=a%2Fb&tag=one/",
      path,
      request + "?tag=two&next=a%26b+c?d",
    );
    expect(url).toBe(base + "/chat/completions?route=a%2Fb&tag=one/&tag=two&next=a%26b+c?d");
  });

  it("keeps the path and both queries ahead of a configured fragment", () => {
    const url = buildDirectUpstreamUrl(base + "?x=1#note", path, request + "?y=2");
    expect(url).toBe(base + "/chat/completions?x=1&y=2#note");
  });

  it("keeps a fragment-only suffix after the endpoint and request query", () => {
    const url = buildDirectUpstreamUrl(base + "#note", path, request + "?trace=1#client");
    expect(url).toBe(base + "/chat/completions?trace=1#note");
  });

  it("reuses a trailing query separator without adding an empty parameter", () => {
    const url = buildDirectUpstreamUrl(base + "?tag=a&", path, request + "?tag=b");
    expect(url).toBe(base + "/chat/completions?tag=a&tag=b");
  });

  it("does not add an empty query parameter", () => {
    expect(buildDirectUpstreamUrl(base + "?", path, request + "?y=2")).toBe(base + "/chat/completions?y=2");
  });

  it("preserves request-only queries and strips only the leading version segment", () => {
    const route = "/direct/v10/models/v2";
    expect(buildDirectUpstreamUrl(base + "/", route, "https://proxy.example" + route + "?a=%20"))
      .toBe(base + "/models/v2?a=%20");
  });

  it("keeps a version-only request at the configured root", () => {
    expect(buildDirectUpstreamUrl(base + "/", "/direct/v1", "https://proxy.example/direct/v1")).toBe(base);
  });
});
