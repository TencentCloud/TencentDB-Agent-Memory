import { describe, expect, it } from "vitest";
import { responsesApiUpstreamHint } from "../common/responses-api-hint.js";

describe("responsesApiUpstreamHint", () => {
  it.each([400, 404, 405])("returns an actionable hint for %i", (status) => {
    const hint = responsesApiUpstreamHint(status);
    expect(hint).toBeTruthy();
    expect(hint).toContain(`upstream returned ${status}`);
    expect(hint).toContain("Responses API");
    expect(hint).toContain("upstream.agents.codex.url");
    expect(hint).toContain("agents/codex/README.md");
  });

  it.each([200, 201, 401, 403, 408, 429, 500, 502, 503])(
    "returns null for unrelated status %i",
    (status) => {
      expect(responsesApiUpstreamHint(status)).toBeNull();
    },
  );
});
