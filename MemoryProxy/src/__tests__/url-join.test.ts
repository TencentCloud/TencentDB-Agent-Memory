import { describe, expect, it } from "vitest";
import { joinUrl } from "../url-join.js";

describe("joinUrl", () => {
  it("inserts endpoints before query parameters", () => {
    expect(joinUrl("https://example.com/v1?api-version=2024-10-01", "/v1/messages")).toBe(
      "https://example.com/v1/messages?api-version=2024-10-01",
    );
    expect(joinUrl("https://api.anthropic.com?tenant=abc", "/v1/messages")).toBe(
      "https://api.anthropic.com/v1/messages?tenant=abc",
    );
    expect(joinUrl("https://example.com?tenant=abc", "/unknown/path")).toBe(
      "https://example.com/chat/completions?tenant=abc",
    );
  });

  it("keeps existing full-endpoint and no-query behavior", () => {
    expect(joinUrl("https://example.com/v1/messages?tenant=abc", "/v1/messages")).toBe(
      "https://example.com/v1/messages?tenant=abc",
    );
    expect(joinUrl("https://example.com/v1/", "/v1/messages")).toBe(
      "https://example.com/v1/messages",
    );
    expect(joinUrl("https://example.com", "/v1/chat/completions")).toBe(
      "https://example.com/chat/completions",
    );
  });
});
