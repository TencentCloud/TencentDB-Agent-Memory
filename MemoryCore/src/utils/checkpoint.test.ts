import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CheckpointManager, type PipelineSessionState } from "./checkpoint.js";

const quietLogger = { info: () => {}, warn: () => {} };
const baseState: PipelineSessionState = {
  conversation_count: 0,
  last_extraction_time: "",
  last_extraction_updated_time: "",
  last_active_time: 0,
  l2_pending_l1_count: 0,
  warmup_threshold: 0,
  l2_last_extraction_time: "",
};

describe("CheckpointManager L2 composite cursor monotonicity", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "tdai-checkpoint-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("never lets an empty or older pipeline state overwrite a newer cursor", async () => {
    const cp = new CheckpointManager(dir, quietLogger);
    await cp.mergePipelineStates({
      s1: {
        ...baseState,
        last_extraction_updated_time: "2026-01-02T00:00:00.000Z",
        last_extraction_record_id: "m9",
      },
    });

    await cp.mergePipelineStates({
      s1: { ...baseState, last_extraction_updated_time: "", last_extraction_record_id: "" },
    });
    let state = (await cp.read()).pipeline_states.s1!;
    expect(state.last_extraction_updated_time).toBe("2026-01-02T00:00:00.000Z");
    expect(state.last_extraction_record_id).toBe("m9");

    await cp.mergePipelineStates({
      s1: {
        ...baseState,
        last_extraction_updated_time: "2026-01-01T00:00:00.000Z",
        last_extraction_record_id: "m99",
      },
    });
    state = (await cp.read()).pipeline_states.s1!;
    expect(state.last_extraction_updated_time).toBe("2026-01-02T00:00:00.000Z");
    expect(state.last_extraction_record_id).toBe("m9");

    // Same timestamp: lower record id does not regress; higher record id advances.
    await cp.mergePipelineStates({
      s1: {
        ...baseState,
        last_extraction_updated_time: "2026-01-02T00:00:00.000Z",
        last_extraction_record_id: "m8",
      },
    });
    expect((await cp.read()).pipeline_states.s1!.last_extraction_record_id).toBe("m9");
    await cp.mergePipelineStates({
      s1: {
        ...baseState,
        last_extraction_updated_time: "2026-01-02T00:00:00.000Z",
        last_extraction_record_id: "m90",
      },
    });
    expect((await cp.read()).pipeline_states.s1!.last_extraction_record_id).toBe("m90");
  });

  it("advances L2 cursor monotonically for timestamp and same-timestamp record id", async () => {
    const cp = new CheckpointManager(dir, quietLogger);
    await cp.advanceL2Cursor("s1", "2026-01-02T00:00:00.000Z", "m4");
    await cp.advanceL2Cursor("s1", "2026-01-02T00:00:00.000Z", "m3");
    await cp.advanceL2Cursor("s1", "2026-01-01T00:00:00.000Z", "m9");
    let state = (await cp.read()).pipeline_states.s1!;
    expect(state.last_extraction_updated_time).toBe("2026-01-02T00:00:00.000Z");
    expect(state.last_extraction_record_id).toBe("m4");

    await cp.advanceL2Cursor("s1", "2026-01-02T00:00:00.000Z", "m5");
    state = (await cp.read()).pipeline_states.s1!;
    expect(state.last_extraction_record_id).toBe("m5");

    await cp.advanceL2Cursor("s1", "2026-01-03T00:00:00.000Z", "m1");
    state = (await cp.read()).pipeline_states.s1!;
    expect(state.last_extraction_updated_time).toBe("2026-01-03T00:00:00.000Z");
    expect(state.last_extraction_record_id).toBe("m1");
  });

  it("loads legacy checkpoints without the new cursor fields", async () => {
    const metaDir = path.join(dir, ".metadata");
    await mkdir(metaDir, { recursive: true });
    await writeFile(
      path.join(metaDir, "recall_checkpoint.json"),
      JSON.stringify({
        last_captured_timestamp: 0,
        total_processed: 0,
        last_persona_at: 0,
        last_persona_time: "",
        request_persona_update: false,
        persona_update_reason: "",
        memories_since_last_persona: 0,
        scenes_processed: 0,
        runner_states: {},
        pipeline_states: {
          s1: {
            conversation_count: 0,
            last_extraction_time: "",
            last_extraction_updated_time: "2026-01-01T00:00:00.000Z",
            last_active_time: 0,
            l2_pending_l1_count: 0,
            warmup_threshold: 0,
            l2_last_extraction_time: "",
          },
        },
        l0_conversations_count: 0,
        total_memories_extracted: 0,
      }),
    );
    const cp = new CheckpointManager(dir, quietLogger);
    const loaded = (await cp.read()).pipeline_states.s1!;
    expect(loaded.last_extraction_updated_time).toBe("2026-01-01T00:00:00.000Z");
    expect(loaded.last_extraction_record_id).toBe("");
    await cp.advanceL2Cursor("s1", "2026-01-01T00:00:00.000Z", "m2");
    expect((await cp.read()).pipeline_states.s1!.last_extraction_record_id).toBe("m2");
    const raw = JSON.parse(await readFile(path.join(metaDir, "recall_checkpoint.json"), "utf-8"));
    expect(raw.pipeline_states.s1.last_extraction_updated_time).toBe("2026-01-01T00:00:00.000Z");
  });
});
