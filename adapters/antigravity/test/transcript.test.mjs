import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  CheckpointStore,
  chunkMessageContent,
  cleanUserContent,
  hashMessage,
  parseTranscriptIncremental,
} from "../src/transcript.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("transcript parser and checkpoint store", () => {
  it("extracts clean user request text from Antigravity XML wrappers and strips injected blocks", () => {
    const raw = [
      "<USER_REQUEST>",
      "Please deploy the memory service to staging",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-11-30T17:00:00+08:00.",
      "</ADDITIONAL_METADATA>",
      "<USER_SETTINGS_CHANGE>Model changed</USER_SETTINGS_CHANGE>",
    ].join("\n");

    assert.equal(cleanUserContent(raw), "Please deploy the memory service to staging");

    const withInjected =
      "<tencentdb_agent_memory>injected</tencentdb_agent_memory>\nActual question";
    assert.equal(cleanUserContent(withInjected), "Actual question");
  });

  it("parses native Antigravity transcript.jsonl incrementally and ignores tool-only/system steps", () => {
    const tmp = makeTempDir("tdai-agy-tx-");
    const txPath = path.join(tmp, "transcript.jsonl");

    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-30T08:00:00Z",
        content: "<USER_REQUEST>\nFirst question\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-30T08:00:01Z",
        thinking: "internal reasoning only",
        tool_calls: [{ name: "run_command", args: {} }],
      }),
      JSON.stringify({
        step_index: 2,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-11-30T08:00:02Z",
        content: "<SYSTEM_MESSAGE>background task finished</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-30T08:00:03Z",
        content: "First answer from assistant.",
      }),
    ];

    fs.writeFileSync(txPath, `${lines.join("\n")}\n`, "utf8");

    const firstPass = parseTranscriptIncremental(txPath, -1);
    assert.equal(firstPass.maxStepIndex, 3);
    assert.equal(firstPass.messages.length, 2);
    assert.equal(firstPass.messages[0].role, "user");
    assert.equal(firstPass.messages[0].content, "First question");
    assert.equal(firstPass.messages[1].role, "assistant");
    assert.equal(firstPass.messages[1].content, "First answer from assistant.");

    // Append second turn
    fs.appendFileSync(
      txPath,
      `${JSON.stringify({
        step_index: 4,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-30T08:05:00Z",
        content: "<USER_REQUEST>\nSecond question\n</USER_REQUEST>",
      })}\n${JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-30T08:05:05Z",
        content: "Second answer.",
      })}\n`,
      "utf8",
    );

    const secondPass = parseTranscriptIncremental(txPath, firstPass.maxStepIndex);
    assert.equal(secondPass.maxStepIndex, 5);
    assert.equal(secondPass.messages.length, 2);
    assert.equal(secondPass.messages[0].content, "Second question");
    assert.equal(secondPass.messages[1].content, "Second answer.");

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("chunks oversized messages and persists atomic checkpoints cleanly", () => {
    const chunks = chunkMessageContent("a".repeat(16000), 7800);
    assert.equal(chunks.length, 3);
    assert.equal(chunks[0].length, 7800);
    assert.equal(chunks[2].length, 400);

    const tmp = makeTempDir("tdai-agy-cp-");
    const store = new CheckpointStore(tmp);
    assert.equal(store.get("conv-1").lastStepIndex, -1);

    const h = hashMessage({ role: "user", content: "hello" });
    store.update("conv-1", { lastStepIndex: 7, recentHashes: [h], lastRecallHash: "abc" });
    store.update("conv-2", { lastStepIndex: 12, recentHashes: [], lastRecallHash: "xyz" });

    const loaded1 = store.get("conv-1");
    const loaded2 = store.get("conv-2");
    assert.equal(loaded1.lastStepIndex, 7);
    assert.deepEqual(loaded1.recentHashes, [h]);
    assert.equal(loaded1.lastRecallHash, "abc");
    assert.equal(loaded2.lastStepIndex, 12);
    assert.equal(loaded2.lastRecallHash, "xyz");

    // Verify per-conversation isolated files exist under stateDir/checkpoints/
    const cpFiles = fs.readdirSync(path.join(tmp, "checkpoints")).filter((f) => f.endsWith(".json"));
    assert.equal(cpFiles.length, 2);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("recovers full content from sibling transcript_full.jsonl when compact transcript truncates content", () => {
    const tmp = makeTempDir("tdai-agy-fulltx-");
    const compactPath = path.join(tmp, "transcript.jsonl");
    const fullPath = path.join(tmp, "transcript_full.jsonl");

    const fullReply = `Detailed architectural summary: ${"X".repeat(500)} END_MARKER`;
    fs.writeFileSync(
      compactPath,
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-11-30T10:00:00Z",
          content: "<USER_REQUEST>\nSummarize the architecture\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-30T10:00:05Z",
          content: "Detailed architectural summary: <truncated 500 bytes>",
          truncated_fields: ["content"],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    fs.writeFileSync(
      fullPath,
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-11-30T10:00:00Z",
          content: "<USER_REQUEST>\nSummarize the architecture\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-30T10:00:05Z",
          content: fullReply,
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const parsed = parseTranscriptIncremental(compactPath, -1);
    assert.equal(parsed.messages.length, 2);
    assert.equal(parsed.messages[1].role, "assistant");
    assert.equal(parsed.messages[1].content, fullReply);
    assert.match(parsed.messages[1].content, /END_MARKER$/);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("distinguishes identical messages at different transcript positions and resumes cleanly by fragment cursor", () => {
    const tmp = makeTempDir("tdai-agy-pos-");
    const txPath = path.join(tmp, "transcript.jsonl");

    const repeatedText = "continue";
    const chunkedText = "X".repeat(7800) + "X".repeat(7800) + "TAIL";
    fs.writeFileSync(
      txPath,
      [
        JSON.stringify({
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-01T08:00:00Z",
          content: repeatedText,
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-01T08:00:01Z",
          content: chunkedText,
        }),
        JSON.stringify({
          step_index: 3,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-01T08:00:02Z",
          content: repeatedText,
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const full = parseTranscriptIncremental(txPath, -1);
    assert.equal(full.messages.length, 5); // step 1 (1) + step 2 (3 chunks) + step 3 (1)
    assert.equal(full.messages[0].stepIndex, 1);
    assert.equal(full.messages[0].fragmentIndex, 0);
    assert.equal(full.messages[1].stepIndex, 2);
    assert.equal(full.messages[1].fragmentIndex, 0);
    assert.equal(full.messages[2].stepIndex, 2);
    assert.equal(full.messages[2].fragmentIndex, 1);
    assert.equal(full.messages[3].stepIndex, 2);
    assert.equal(full.messages[3].fragmentIndex, 2);
    assert.equal(full.messages[4].stepIndex, 3);
    assert.equal(full.messages[4].fragmentIndex, 0);

    // Distinct steps with identical text produce distinct hashes
    assert.notEqual(hashMessage(full.messages[0]), hashMessage(full.messages[4]));
    // Identical chunks at distinct fragmentIndex produce distinct hashes
    assert.equal(full.messages[1].content, full.messages[2].content);
    assert.notEqual(hashMessage(full.messages[1]), hashMessage(full.messages[2]));
    // Replaying the same position produces the exact same hash
    assert.equal(hashMessage(full.messages[0]), hashMessage({ ...full.messages[0] }));

    // Resume mid-step after (stepIndex: 2, fragmentIndex: 0)
    const resumed = parseTranscriptIncremental(txPath, { stepIndex: 2, fragmentIndex: 0 });
    assert.equal(resumed.messages.length, 3);
    assert.equal(resumed.messages[0].stepIndex, 2);
    assert.equal(resumed.messages[0].fragmentIndex, 1);
    assert.equal(resumed.messages[1].stepIndex, 2);
    assert.equal(resumed.messages[1].fragmentIndex, 2);
    assert.equal(resumed.messages[2].stepIndex, 3);
    assert.equal(resumed.messages[2].fragmentIndex, 0);

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
