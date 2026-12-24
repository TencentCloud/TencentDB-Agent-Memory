import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VectorStore } from "../store/sqlite/memory-store.js";
import { batchDedup } from "./l1-dedup.js";
import { writeMemory } from "./l1-writer.js";

const monday = "2026-12-07T08:00:00.000Z";
const wednesday = "2026-12-09T08:00:00.000Z";
const friday = "2026-12-11T08:00:00.000Z";
const memory = {
  content: "Billing cutover",
  type: "work_task" as const,
  priority: 60,
  scene_name: "Release",
  source_message_ids: [],
  metadata: {},
};

describe("L1 dedup with out-of-order conversation history", () => {
  let store: VectorStore;

  beforeEach(() => {
    store = new VectorStore(":memory:", 0);
    store.init();
    const base = { ...memory, createdAt: monday, updatedAt: friday, sessionKey: "s", sessionId: "s" };
    const plan = { ...base, id: "plan", content: "Billing cutover planned", timestamps: [monday] };
    const confirmed = {
      ...base, id: "confirmed", content: "Billing cutover confirmed for Friday", timestamps: [monday, friday],
    };
    expect(store.upsertL1(plan, undefined)).toBe(true);
    expect(store.upsertL1(confirmed, undefined)).toBe(true);
  });

  afterEach(() => store.close());

  async function judge(eventTime: string | undefined, targets: string[], action = "update") {
    let prompt = "";
    const warn = vi.fn();
    const [decision] = await batchDedup({
      memories: [{ ...memory, record_id: "backlog", event_time: eventTime }],
      config: {},
      vectorStore: store,
      promptMode: "code",
      logger: { info() {}, warn, error() {} },
      llmRunner: {
        async run(request) {
          prompt = request.prompt;
          return JSON.stringify([{
            record_id: "backlog", action, target_ids: targets,
            merged_content: "Billing cutover confirmed for Wednesday", merged_priority: 90,
            merged_timestamps: [monday, wednesday],
          }]);
        },
      },
    });
    expect(prompt).toContain('"plan"');
    expect(prompt).toContain('"confirmed"');
    return { decision, prompt, warn };
  }

  it("shows the latest event of a previously updated candidate in the prompt", async () => {
    const { prompt } = await judge(wednesday, ["confirmed"]);
    expect(prompt).toContain(monday);
    expect(prompt).toContain(friday);
  });

  it("stores the original backfill separately if any selected target is newer", async () => {
    const { decision } = await judge(wednesday, ["plan", "confirmed"]);
    expect(decision).toEqual({ record_id: "backlog", action: "store", target_ids: [] });
  });

  it("ignores newer candidates that were not selected for replacement", async () => {
    const { decision } = await judge(wednesday, ["plan"]);
    expect(decision).toMatchObject({ action: "update", target_ids: ["plan"] });
  });

  it("checks event times by record ID when the model returns a batch in reverse order", async () => {
    const decisions = await batchDedup({
      memories: [
        { ...memory, record_id: "backlog", event_time: wednesday },
        { ...memory, record_id: "current", event_time: "2026-12-14T08:00:00.000Z" },
      ],
      config: {},
      vectorStore: store,
      llmRunner: {
        async run() {
          return JSON.stringify([
            { record_id: "current", action: "update", target_ids: ["plan"], merged_content: "New billing plan" },
            { record_id: "backlog", action: "update", target_ids: ["confirmed"], merged_content: "Old billing plan" },
          ]);
        },
      },
    });
    expect(decisions).toContainEqual({ record_id: "backlog", action: "store", target_ids: [] });
    expect(decisions).toContainEqual(expect.objectContaining({ record_id: "current", action: "update" }));
  });

  it.each([friday, "2026-12-11T02:00:00-07:00", undefined, "invalid"])(
    "keeps updates when the incoming event is not demonstrably older (%s)",
    async (eventTime) => {
      const { decision } = await judge(eventTime, ["confirmed"]);
      expect(decision).toMatchObject({ action: "update", target_ids: ["confirmed"] });
    },
  );

  it("preserves Friday's confirmation when the model merges a Wednesday backfill into it", async () => {
    const { decision } = await judge(wednesday, ["confirmed"], "merge");
    const dir = mkdtempSync(join(tmpdir(), "l1-backfill-"));
    try {
      const written = await writeMemory({
        memory: { ...memory, event_time: wednesday }, decision, baseDir: dir,
        sessionKey: "s", sessionId: "s", vectorStore: store,
      });
      const rows = store.queryL1Records({ sessionKey: "s" });
      expect(rows).toContainEqual(expect.objectContaining({
        record_id: "confirmed", content: "Billing cutover confirmed for Friday",
      }));
      expect(written).toMatchObject({ content: memory.content, priority: memory.priority, timestamps: [wednesday] });
      expect(decision).toEqual({ record_id: "backlog", action: "store", target_ids: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a merge with even one newer target", async () => {
    const { decision } = await judge(wednesday, ["plan", "confirmed"], "merge");
    expect(decision).toEqual({ record_id: "backlog", action: "store", target_ids: [] });
  });

  it.each([friday, "2026-12-14T08:00:00Z", undefined])("retains a valid merge at %s", async (time) => {
    const { decision } = await judge(time, ["confirmed"], "merge");
    expect(decision).toMatchObject({ action: "merge", target_ids: ["confirmed"] });
  });

  it.each(["update", "merge"])("rejects an unrecognized target for %s even without an event time", async (action) => {
    const { decision, warn } = await judge(undefined, ["plan", "not-recalled"], action);
    expect(decision).toEqual({ record_id: "backlog", action: "store", target_ids: [] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("outside the candidate pool"));
  });
});
