import { describe, expect, it, vi } from "vitest";

vi.mock("../storage.js", () => ({
  readOffloadEntries: vi.fn(async () => []),
  markOffloadStatus: vi.fn(async () => {}),
  readMmd: vi.fn(async () => null),
}));

vi.mock("../mmd-injector.js", () => ({
  injectMmdIntoMessages: vi.fn(async () => {}),
  findHistoryMmdInsertionPoint: vi.fn(() => 0),
  removeExistingMmdInjections: vi.fn(),
  buildHistoryMmdInjection: vi.fn(async () => ({
    injectedMessages: [],
    totalMmdTokens: 0,
    mmdFiles: [],
  })),
}));

import { createBeforePromptBuildHandler } from "./before-prompt-build.js";
import { buildTiktokenContextSnapshot } from "../context-token-tracker.js";

const DELETED_TOOL_ID = "toolu_deleted_01";

function makeMessages() {
  return [
    {
      role: "assistant",
      content: [
        { type: "text", text: "I will inspect the repository." },
        {
          type: "tool_use",
          id: DELETED_TOOL_ID,
          name: "read_file",
          input: { path: "/tmp/large.log", reason: "x".repeat(2000) },
        },
        { type: "text", text: "The useful text should stay." },
      ],
    },
  ];
}

function makeStateManager() {
  return {
    ctx: {},
    confirmedOffloadIds: new Set<string>(),
    deletedOffloadIds: new Set<string>([DELETED_TOOL_ID]),
    getLastSessionKey: () => "test-session",
    setCachedOffloadMap: () => {},
    _forceEmergencyNext: false,
  } as any;
}

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as any;

describe("before_prompt_build token accounting after tool_use strip", () => {
  it("counts post-strip content in later snapshots", async () => {
    const messages = makeMessages();
    // Large context window keeps the compression/emergency branches out of the way.
    const handler = createBeforePromptBuildHandler(
      makeStateManager(),
      logger,
      () => 1_000_000,
      {},
    );

    await handler({ messages }, {});

    expect(
      (messages[0].content as any[]).some((b) => b.type === "tool_use"),
    ).toBe(false);

    // Fresh count: structurally identical copy, so no per-message cache entry exists.
    const fresh = buildTiktokenContextSnapshot(
      "fresh",
      JSON.parse(JSON.stringify(messages)),
      null,
      null,
    ).totalTokens;
    // Count read for the live message objects, which may still carry a cached value.
    const live = buildTiktokenContextSnapshot("live", messages, null, null)
      .totalTokens;

    expect(live).toBe(fresh);
  });

  it("handles transcript-wrapped assistant messages", async () => {
    const messages = [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "I will inspect the repository." },
            {
              type: "toolCall",
              id: DELETED_TOOL_ID,
              name: "read_file",
              input: { path: "/tmp/large.log", reason: "x".repeat(2000) },
            },
            { type: "text", text: "The useful text should stay." },
          ],
        },
      },
    ];
    const handler = createBeforePromptBuildHandler(
      makeStateManager(),
      logger,
      () => 1_000_000,
      {},
    );

    await handler({ messages }, {});

    expect(
      (messages[0].message.content as any[]).some(
        (b) => b.type === "toolCall" || b.type === "tool_use",
      ),
    ).toBe(false);

    const fresh = buildTiktokenContextSnapshot(
      "fresh",
      JSON.parse(JSON.stringify(messages)),
      null,
      null,
    ).totalTokens;
    const live = buildTiktokenContextSnapshot("live", messages, null, null)
      .totalTokens;

    expect(live).toBe(fresh);
  });
});
