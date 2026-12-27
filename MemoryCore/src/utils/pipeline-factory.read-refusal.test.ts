import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../config.js";
import { createL2Runner } from "./pipeline-factory.js";

describe("L2 runner when a tool read is refused", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("does not return a cursor and leaves scene bytes intact", async () => {
    dir = mkdtempSync(join(tmpdir(), "l2-read-refusal-"));
    const sceneDir = join(dir, "scene_blocks");
    mkdirSync(sceneDir, { recursive: true });
    const original = "existing scene bytes";
    writeFileSync(join(sceneDir, "existing.md"), original, "utf-8");

    const cfg = parseConfig({});
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const store = {
      isDegraded: () => false,
      queryL1Records: async () => [
        {
          record_id: "rec-1",
          content: "new memory",
          type: "episodic",
          priority: 0,
          scene_name: null,
          metadata_json: "{}",
          timestamp_str: "2026-01-01T00:00:00.000Z",
          timestamp_start: null,
          timestamp_end: null,
          created_time: "2026-01-01T00:00:00.000Z",
          updated_time: "2026-01-01T00:00:01.000Z",
          version: 1,
          session_key: "session-1",
          session_id: "session-1",
          task_id: "",
          team_id: null,
          user_id: null,
          agent_id: null,
        },
      ],
    } as any;
    const llmRunner = {
      async run() {
        throw new Error(
          "read tool refused a file (too-large, 1048576 bytes): " +
          "the tool loop was aborted, so this batch must not be treated as processed",
        );
      },
    } as any;

    const runner = createL2Runner({
      pluginDataDir: dir,
      cfg,
      openclawConfig: undefined,
      vectorStore: store,
      logger,
      llmRunner,
    });

    const result = await runner("session-1");
    expect(result).toBeUndefined();
    expect(readFileSync(join(sceneDir, "existing.md"), "utf-8")).toBe(original);
  });
});
