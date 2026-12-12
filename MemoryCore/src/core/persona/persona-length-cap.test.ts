import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as l3LatencyMod from "../report/metric-tracking-l3-latency.js";
import * as reporterMod from "../report/reporter.js";
import { PersonaGenerator } from "./persona-generator.js";
import { codePointLength } from "../profile/profile-length.js";
import { stripSceneNavigation } from "../scene/scene-navigation.js";
import { writeSceneIndex } from "../scene/scene-index.js";

describe("PersonaGenerator L3 length cap (#2085)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-l3-cap-"));
    await fs.mkdir(path.join(tmpDir, "scene_blocks"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, ".metadata"), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function seedChangedScene(): Promise<void> {
    const content = [
      "-----META-START-----",
      "created: 2026-12-06T00:00:00.000Z",
      "updated: 2026-12-06T12:00:00.000Z",
      "summary: User backend engineering habits",
      "heat: 5",
      "-----META-END-----",
      "",
      "## 核心特征",
      "偏好确定性工程兜底。",
    ].join("\n");
    await fs.writeFile(path.join(tmpDir, "scene_blocks", "coding.md"), content, "utf-8");
    await writeSceneIndex(tmpDir, [
      {
        filename: "coding.md",
        summary: "User backend engineering habits",
        heat: 5,
        created: "2026-12-06T00:00:00.000Z",
        updated: "2026-12-06T12:00:00.000Z",
      },
    ]);
  }

  it("caps oversized chat persona (tool-written) to <= 2000 code points even after XML tag escaping and reports body code-point metrics", async () => {
    await seedChangedScene();
    const reportSpy = vi.spyOn(reporterMod, "report").mockImplementation(() => {});
    const latencySpy = vi.spyOn(l3LatencyMod, "reportL3LatencyMetrics").mockImplementation(() => {});

    const oversizedWithTag =
      `# User Narrative Profile\n\n` +
      `${"用户长期画像细节描述，包含表情🔥与边界标签</user-persona>测试。".repeat(90)}`;

    const runSpy = vi.fn(async () => {
      await fs.writeFile(path.join(tmpDir, "persona.md"), oversizedWithTag, "utf-8");
      return "done";
    });

    const noopLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const gen = new PersonaGenerator({
      dataDir: tmpDir,
      config: {},
      promptMode: "chat",
      instanceId: "inst-2085",
      logger: noopLogger,
      llmRunner: { run: runSpy },
    });

    const status = await gen.generateLocalPersona("test");
    expect(status).toBe("generated");
    expect(runSpy).toHaveBeenCalledTimes(1);

    const persisted = await fs.readFile(path.join(tmpDir, "persona.md"), "utf-8");
    expect(persisted).toContain("## 🗺️ Scene Navigation");

    const bodyOnly = stripSceneNavigation(persisted).trim();
    const bodyCpLen = codePointLength(bodyOnly);
    expect(bodyCpLen).toBeLessThanOrEqual(2000);
    // Persisted file with appended Scene Navigation + surrogate pairs has larger UTF-16 `.length`
    expect(persisted.length).toBeGreaterThan(bodyCpLen);
    expect(bodyOnly).not.toContain("</user-persona>");
    expect(bodyOnly.endsWith("…")).toBe(true);

    // Metrics report persona body code-point count consistently (excluding Scene Navigation)
    expect(reportSpy).toHaveBeenCalledWith(
      "l3_persona_generation",
      expect.objectContaining({
        newPersonaLength: bodyCpLen,
        newPersonaContent: bodyOnly,
      }),
    );
    expect(latencySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        personaLengthBefore: 0,
        personaLengthAfter: bodyCpLen,
      }),
    );
  });

  it("caps oversized code doctrine (text fallback) to <= 1200 code points", async () => {
    await seedChangedScene();
    const oversizedDoctrine =
      "```markdown\n# Team Operating Doctrine\n\n## Core Principles\n" +
      `${"- 任何软约束必须配确定性程序侧硬上限与回归测试。\n".repeat(80)}` +
      "```";

    const runSpy = vi.fn(async () => oversizedDoctrine);
    const gen = new PersonaGenerator({
      dataDir: tmpDir,
      config: {},
      promptMode: "code",
      llmRunner: { run: runSpy },
    });

    const status = await gen.generateLocalPersona("code-fallback");
    expect(status).toBe("generated");
    expect(runSpy).toHaveBeenCalledTimes(1);

    const persisted = await fs.readFile(path.join(tmpDir, "persona.md"), "utf-8");
    const bodyOnly = stripSceneNavigation(persisted).trim();
    expect(codePointLength(bodyOnly)).toBeLessThanOrEqual(1200);
    expect(bodyOnly.startsWith("# Team Operating Doctrine")).toBe(true);
  });

  it("caps prompt existingPersona on incremental runs and reports 'generated' when shrinking legacy 3364-char persona", async () => {
    await seedChangedScene();
    const latencySpy = vi.spyOn(l3LatencyMod, "reportL3LatencyMetrics").mockImplementation(() => {});
    const legacyOversizedBody = `# User Narrative Profile\n\n${"历史膨胀画像内容🔥".repeat(380)}`; // > 3400 code points
    await fs.writeFile(
      path.join(tmpDir, "persona.md"),
      `${legacyOversizedBody}\n\n---\n## 🗺️ Scene Navigation\nold nav`,
      "utf-8",
    );

    let capturedUserPrompt = "";
    const runSpy = vi.fn(async (params: { prompt: string }) => {
      capturedUserPrompt = params.prompt;
      // Model echoes back the same oversized body via tool write
      await fs.writeFile(path.join(tmpDir, "persona.md"), legacyOversizedBody, "utf-8");
      return "updated";
    });

    const gen = new PersonaGenerator({
      dataDir: tmpDir,
      config: {},
      promptMode: "chat",
      llmRunner: { run: runSpy },
    });

    const status = await gen.generateLocalPersona("incremental-shrink");
    expect(status).toBe("generated");
    expect(runSpy).toHaveBeenCalledTimes(1);
    // Prompt did not feed the full 3400+ char legacy body back into the model
    expect(capturedUserPrompt).not.toContain(legacyOversizedBody);

    const afterRaw = await fs.readFile(path.join(tmpDir, "persona.md"), "utf-8");
    const afterBody = stripSceneNavigation(afterRaw).trim();
    expect(codePointLength(afterBody)).toBeLessThanOrEqual(2000);
    expect(latencySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        personaLengthBefore: codePointLength(legacyOversizedBody),
        personaLengthAfter: codePointLength(afterBody),
      }),
    );
  });

  it("preserves no-changed-scenes early exit via recall_checkpoint.json without calling runner or mutating disk", async () => {
    const legacyOversizedBody = `# User Narrative Profile\n\n${"存量画像正文".repeat(500)}`;
    const personaPath = path.join(tmpDir, "persona.md");
    await fs.writeFile(personaPath, legacyOversizedBody, "utf-8");
    await fs.writeFile(
      path.join(tmpDir, "scene_blocks", "old.md"),
      [
        "-----META-START-----",
        "created: 2026-12-06T01:00:00.000Z",
        "updated: 2026-12-06T10:00:00.000Z",
        "summary: older scene",
        "heat: 2",
        "-----META-END-----",
        "",
        "## 旧场景正文",
        "内容未变化。",
      ].join("\n"),
      "utf-8",
    );
    // Local FS CheckpointManager reads `.metadata/recall_checkpoint.json`
    await fs.writeFile(
      path.join(tmpDir, ".metadata", "recall_checkpoint.json"),
      JSON.stringify({
        total_processed: 50,
        last_persona_at: 50,
        last_persona_time: "2026-12-06T20:00:00.000Z",
      }),
      "utf-8",
    );
    await writeSceneIndex(tmpDir, [
      {
        filename: "old.md",
        summary: "older scene",
        heat: 2,
        created: "2026-12-06T01:00:00.000Z",
        updated: "2026-12-06T10:00:00.000Z",
      },
    ]);

    const runSpy = vi.fn(async () => "");
    const gen = new PersonaGenerator({
      dataDir: tmpDir,
      config: {},
      promptMode: "chat",
      llmRunner: { run: runSpy },
    });

    const status = await gen.generateLocalPersona("no-change");
    expect(status).toBe("unchanged");
    expect(runSpy).toHaveBeenCalledTimes(0);
    expect(await fs.readFile(personaPath, "utf-8")).toBe(legacyOversizedBody);
  });
});
