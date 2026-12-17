import { describe, expect, it } from "vitest";
import { buildTiktokenContextSnapshot } from "../context-token-tracker.js";
import { filterHeartbeatMessages } from "./llm-input-l3.js";

function makeMixedHeartbeatMessage() {
  return {
    role: "assistant",
    content: [
      { type: "text", text: "Checking the heartbeat file." },
      {
        type: "tool_use",
        id: "toolu_heartbeat_01",
        name: "read_file",
        input: { path: "/workspace/HEARTBEAT.md", padding: "x".repeat(500) },
      },
    ],
  };
}

describe("filterHeartbeatMessages token cache", () => {
  it("invalidates cached counts when a retained message loses heartbeat blocks", () => {
    const messages = [makeMixedHeartbeatMessage()];
    // Warm the cache the way after_tool_call does before the next turn.
    buildTiktokenContextSnapshot("pre", messages, null, null);

    expect(filterHeartbeatMessages(messages, undefined)).toBe(1);
    expect(
      (messages[0].content as any[]).some((b) => b.type === "tool_use"),
    ).toBe(false);

    const live = buildTiktokenContextSnapshot("live", messages, null, null)
      .totalTokens;
    const fresh = buildTiktokenContextSnapshot(
      "fresh",
      JSON.parse(JSON.stringify(messages)),
      null,
      null,
    ).totalTokens;

    expect(live).toBe(fresh);
  });

  it("invalidates the cached count when a heartbeat-only message is removed", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_heartbeat_02",
            name: "read_file",
            input: { path: "/workspace/HEARTBEAT.md" },
          },
        ],
      },
      { role: "toolResult", toolCallId: "toolu_heartbeat_02", content: "ok" },
    ];
    const removed = messages[0];
    buildTiktokenContextSnapshot("pre", messages, null, null);

    expect(filterHeartbeatMessages(messages, undefined)).toBe(2);
    expect(messages).toHaveLength(0);

    // The host may still hold the spliced object in another array; its cache
    // entry must not keep reporting the pre-strip count.
    const live = buildTiktokenContextSnapshot("after", [removed], null, null)
      .totalTokens;
    const fresh = buildTiktokenContextSnapshot(
      "fresh",
      [{ role: "assistant", content: [] }],
      null,
      null,
    ).totalTokens;

    expect(live).toBe(fresh);
  });
});
