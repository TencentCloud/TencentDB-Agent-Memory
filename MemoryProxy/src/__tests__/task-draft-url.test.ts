import { describe, expect, it } from "vitest";
import { joinTaskDraftUrl } from "../mem-command/task-draft-generator";

describe("joinTaskDraftUrl", () => {
  it("preserves base query parameters while joining versioned endpoints", () => {
    expect(
      joinTaskDraftUrl(
        "https://gateway.example/v1?api-version=2024-10-01",
        "/v1/messages",
      ),
    ).toBe("https://gateway.example/v1/messages?api-version=2024-10-01");
    expect(
      joinTaskDraftUrl(
        "https://gateway.example/v1?api-version=2024-10-01",
        "/chat/completions",
      ),
    ).toBe("https://gateway.example/v1/chat/completions?api-version=2024-10-01");
  });

  it("preserves base query parameters for existing full endpoints", () => {
    expect(
      joinTaskDraftUrl(
        "https://gateway.example/v1/messages?api-version=2024-10-01",
        "/v1/messages",
      ),
    ).toBe("https://gateway.example/v1/messages?api-version=2024-10-01");
  });

  it("keeps the existing path joining rules when there is no query string", () => {
    expect(joinTaskDraftUrl("https://api.example.com/v1", "/v1/messages")).toBe(
      "https://api.example.com/v1/messages",
    );
    expect(joinTaskDraftUrl("https://api.example.com", "/responses")).toBe(
      "https://api.example.com/responses",
    );
    expect(joinTaskDraftUrl("https://api.example.com/v2", "/chat/completions")).toBe(
      "https://api.example.com/v2/chat/completions",
    );
  });

  it("merges endpoint query parameters and preserves the URL fragment", () => {
    expect(
      joinTaskDraftUrl("https://gateway.example/v1?api-version=2024-10-01#draft", "/messages?trace=1"),
    ).toBe(
      "https://gateway.example/v1/messages?api-version=2024-10-01&trace=1#draft",
    );
  });
});
