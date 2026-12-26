import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../config.js";
import { loadGatewayConfig } from "../gateway/config.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import {
  DEFAULT_EXTRACTION_LLM_TIMEOUT_MS,
  parsePositiveTimeoutMs,
  resolveLlmTimeoutMs,
  resolvePipelineStageTimeoutMs,
} from "./llm-timeout.js";
import { createL1Runner } from "./pipeline-factory.js";
import { extractL1Memories } from "../core/record/l1-extractor.js";
import { batchDedup } from "../core/record/l1-dedup.js";
import { PersonaGenerator } from "../core/persona/persona-generator.js";
import type { LLMRunner, LLMRunParams } from "../core/types.js";
import type { IMemoryStore } from "../core/store/types.js";

function createRecordingRunner(response: string): {
  runner: LLMRunner;
  calls: LLMRunParams[];
} {
  const calls: LLMRunParams[] = [];
  const runner: LLMRunner = {
    async run(params: LLMRunParams): Promise<string> {
      calls.push(params);
      return response;
    },
  };
  return { runner, calls };
}

describe("parsePositiveTimeoutMs & resolveLlmTimeoutMs", () => {
  it("parses only strict positive base-10 integer strings", () => {
    expect(parsePositiveTimeoutMs("300000")).toBe(300_000);
    expect(parsePositiveTimeoutMs(" 60000 ")).toBe(60_000);
    for (const bad of [undefined, "", "   ", "0", "-1000", "0.5", "250000.9", "120000ms", "1e5", "abc", "NaN", "Infinity"]) {
      expect(parsePositiveTimeoutMs(bad)).toBeUndefined();
    }
  });

  it("defaults to 180_000ms when unset", () => {
    expect(resolveLlmTimeoutMs(undefined, DEFAULT_EXTRACTION_LLM_TIMEOUT_MS, {})).toBe(180_000);
  });

  it("reads strict positive integer TDAI_LLM_TIMEOUT_MS from env", () => {
    expect(resolveLlmTimeoutMs(undefined, DEFAULT_EXTRACTION_LLM_TIMEOUT_MS, { TDAI_LLM_TIMEOUT_MS: "300000" })).toBe(300_000);
    expect(resolveLlmTimeoutMs(undefined, DEFAULT_EXTRACTION_LLM_TIMEOUT_MS, { TDAI_LLM_TIMEOUT_MS: " 60000 " })).toBe(60_000);
  });

  it("ignores invalid, non-integer, non-positive, or unit-suffixed TDAI_LLM_TIMEOUT_MS values", () => {
    for (const bad of ["", "   ", "abc", "0", "0.5", "250000.9", "120000ms", "-1000", "NaN", "Infinity"]) {
      expect(resolveLlmTimeoutMs(undefined, DEFAULT_EXTRACTION_LLM_TIMEOUT_MS, { TDAI_LLM_TIMEOUT_MS: bad })).toBe(180_000);
    }
  });

  it("prefers valid explicitTimeoutMs over env and falls back safely when invalid or sub-1ms", () => {
    expect(resolveLlmTimeoutMs(420_000, DEFAULT_EXTRACTION_LLM_TIMEOUT_MS, { TDAI_LLM_TIMEOUT_MS: "300000" })).toBe(420_000);
    expect(resolveLlmTimeoutMs(0, DEFAULT_EXTRACTION_LLM_TIMEOUT_MS, { TDAI_LLM_TIMEOUT_MS: "300000" })).toBe(300_000);
    expect(resolveLlmTimeoutMs(0.5, DEFAULT_EXTRACTION_LLM_TIMEOUT_MS, { TDAI_LLM_TIMEOUT_MS: "300000" })).toBe(300_000);
    expect(resolveLlmTimeoutMs(-1, DEFAULT_EXTRACTION_LLM_TIMEOUT_MS, {})).toBe(180_000);
    expect(resolveLlmTimeoutMs(Number.NaN, 240_000.9, {})).toBe(240_000);
    expect(resolveLlmTimeoutMs(undefined, 0.5, {})).toBe(180_000);
    expect(resolveLlmTimeoutMs(undefined, Number.POSITIVE_INFINITY, {})).toBe(180_000);
  });

  it("resolves per-stage timeouts with precedence env > stageConfig > 180_000 without silent floor clamping", () => {
    // Unset -> 180_000 default
    expect(resolvePipelineStageTimeoutMs(undefined, {})).toBe(180_000);
    // Stage config can both lower (< 180_000) and raise (> 180_000)
    expect(resolvePipelineStageTimeoutMs(60_000, {})).toBe(60_000);
    expect(resolvePipelineStageTimeoutMs(300_000, {})).toBe(300_000);
    // Env overrides stage config in either direction
    expect(resolvePipelineStageTimeoutMs(300_000, { TDAI_LLM_TIMEOUT_MS: "90000" })).toBe(90_000);
    expect(resolvePipelineStageTimeoutMs(60_000, { TDAI_LLM_TIMEOUT_MS: "360000" })).toBe(360_000);
    // Invalid env falls back to stage config
    expect(resolvePipelineStageTimeoutMs(240_000, { TDAI_LLM_TIMEOUT_MS: "120000ms" })).toBe(240_000);
  });
});

describe("configurable LLM timeout propagation & gateway parity (#2070)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-timeout-test-"));
    tempDirs.push(dir);
    return dir;
  }

  it("shares strict TDAI_LLM_TIMEOUT_MS parsing between gateway config and pipeline helpers", async () => {
    const emptyDir = await makeTempDir();
    const cfgFile = path.join(emptyDir, "gateway.yaml");
    await fs.writeFile(cfgFile, "{}\n", "utf-8");

    vi.stubEnv("TDAI_GATEWAY_CONFIG", cfgFile);
    vi.stubEnv("TDAI_DATA_DIR", emptyDir);
    vi.stubEnv("TDAI_LLM_TIMEOUT_MS", "120000ms");
    expect(loadGatewayConfig().llm.timeoutMs).toBe(120_000);
    expect(resolvePipelineStageTimeoutMs(undefined)).toBe(180_000);

    vi.stubEnv("TDAI_LLM_TIMEOUT_MS", "300000");
    expect(loadGatewayConfig().llm.timeoutMs).toBe(300_000);
    expect(resolvePipelineStageTimeoutMs(undefined)).toBe(300_000);
  });

  it("parses per-stage extraction.llmTimeoutMs and persona.personaTimeoutMs in parseConfig", () => {
    const defaults = parseConfig({});
    expect(defaults.extraction.llmTimeoutMs).toBeUndefined();
    expect(defaults.persona.personaTimeoutMs).toBeUndefined();

    const custom = parseConfig({
      extraction: { llmTimeoutMs: 240_000 },
      persona: { personaTimeoutMs: 360_000 },
    });
    expect(custom.extraction.llmTimeoutMs).toBe(240_000);
    expect(custom.persona.personaTimeoutMs).toBe(360_000);
  });

  it("passes resolved timeoutMs in extractL1Memories (default, env, and explicit option)", async () => {
    const baseDir = await makeTempDir();
    const messages = [
      {
        id: "msg-1",
        role: "user" as const,
        content: "We decided to deploy the billing service with a 300s LLM extraction timeout in production.",
        timestamp: Date.now(),
      },
    ];

    // 1. Default (env unset) -> 180_000
    vi.stubEnv("TDAI_LLM_TIMEOUT_MS", "");
    const recDefault = createRecordingRunner("[]");
    await extractL1Memories({
      messages,
      sessionKey: "sess-1",
      baseDir,
      config: {},
      options: { enableDedup: false, llmRunner: recDefault.runner },
    });
    expect(recDefault.calls).toHaveLength(1);
    expect(recDefault.calls[0].timeoutMs).toBe(180_000);

    // 2. Env override -> 300_000
    vi.stubEnv("TDAI_LLM_TIMEOUT_MS", "300000");
    const recEnv = createRecordingRunner("[]");
    await extractL1Memories({
      messages,
      sessionKey: "sess-1",
      baseDir,
      config: {},
      options: { enableDedup: false, llmRunner: recEnv.runner },
    });
    expect(recEnv.calls).toHaveLength(1);
    expect(recEnv.calls[0].timeoutMs).toBe(300_000);

    // 3. Explicit option override -> 420_000
    const recExplicit = createRecordingRunner("[]");
    await extractL1Memories({
      messages,
      sessionKey: "sess-1",
      baseDir,
      config: {},
      options: { enableDedup: false, llmRunner: recExplicit.runner, llmTimeoutMs: 420_000 },
    });
    expect(recExplicit.calls).toHaveLength(1);
    expect(recExplicit.calls[0].timeoutMs).toBe(420_000);
  });

  it("passes resolved timeoutMs in batchDedup (default, env, and explicit option)", async () => {
    const mockStore = {
      countL1: async () => 1,
      isFtsAvailable: () => true,
      getCapabilities: () => ({ vectorSearch: false, nativeHybridSearch: false }),
      searchL1Fts: async () => [
        {
          record_id: "existing-1",
          content: "Production uses PostgreSQL 16 for order storage.",
          type: "fact",
          priority: 50,
          created_at: new Date().toISOString(),
          score: 0.9,
        },
      ],
    } as unknown as IMemoryStore;

    const memories = [
      {
        record_id: "new-1",
        content: "Production uses PostgreSQL 17 for order storage.",
        type: "fact" as const,
        priority: 50,
        source_message_ids: ["msg-1"],
        metadata: {},
        scene_name: "infra",
      },
    ];
    const dedupResponse = JSON.stringify([{ record_id: "new-1", action: "store", target_ids: [] }]);

    // 1. Default -> 180_000
    vi.stubEnv("TDAI_LLM_TIMEOUT_MS", "");
    const recDefault = createRecordingRunner(dedupResponse);
    await batchDedup({
      memories,
      config: {},
      vectorStore: mockStore,
      llmRunner: recDefault.runner,
    });
    expect(recDefault.calls).toHaveLength(1);
    expect(recDefault.calls[0].timeoutMs).toBe(180_000);

    // 2. Env override -> 300_000
    vi.stubEnv("TDAI_LLM_TIMEOUT_MS", "300000");
    const recEnv = createRecordingRunner(dedupResponse);
    await batchDedup({
      memories,
      config: {},
      vectorStore: mockStore,
      llmRunner: recEnv.runner,
    });
    expect(recEnv.calls).toHaveLength(1);
    expect(recEnv.calls[0].timeoutMs).toBe(300_000);

    // 3. Explicit option override -> 420_000
    const recExplicit = createRecordingRunner(dedupResponse);
    await batchDedup({
      memories,
      config: {},
      vectorStore: mockStore,
      llmRunner: recExplicit.runner,
      llmTimeoutMs: 420_000,
    });
    expect(recExplicit.calls).toHaveLength(1);
    expect(recExplicit.calls[0].timeoutMs).toBe(420_000);
  });

  it("passes resolved timeoutMs in PersonaGenerator (default, env, and explicit option)", async () => {
    const dataDir = await makeTempDir();
    await fs.mkdir(path.join(dataDir, "scene_blocks"), { recursive: true });
    await fs.mkdir(path.join(dataDir, ".metadata"), { recursive: true });
    const nowIso = new Date().toISOString();
    await fs.writeFile(
      path.join(dataDir, "scene_blocks", "infra.md"),
      "<!-- META\ncreated: 2026-01-01\nupdated: 2026-01-02\nsummary: Infra decisions\nheat: 5\n-->\n\nUses Docker Compose.\n",
      "utf-8",
    );
    await fs.writeFile(
      path.join(dataDir, ".metadata", "scene_index.json"),
      JSON.stringify([
        {
          filename: "infra.md",
          created: nowIso,
          updated: nowIso,
          summary: "Infra decisions",
          heat: 5,
        },
      ]),
      "utf-8",
    );

    // 1. Default -> 180_000
    vi.stubEnv("TDAI_LLM_TIMEOUT_MS", "");
    const recDefault = createRecordingRunner("# Persona\n\nBackend engineer.");
    const genDefault = new PersonaGenerator({
      dataDir,
      config: {},
      llmRunner: recDefault.runner,
    });
    await genDefault.generateLocalPersona("test-default");
    expect(recDefault.calls).toHaveLength(1);
    expect(recDefault.calls[0].timeoutMs).toBe(180_000);

    // 2. Env override -> 300_000
    vi.stubEnv("TDAI_LLM_TIMEOUT_MS", "300000");
    const recEnv = createRecordingRunner("# Persona\n\nBackend engineer.");
    const genEnv = new PersonaGenerator({
      dataDir,
      config: {},
      llmRunner: recEnv.runner,
    });
    await genEnv.generateLocalPersona("test-env");
    expect(recEnv.calls).toHaveLength(1);
    expect(recEnv.calls[0].timeoutMs).toBe(300_000);

    // 3. Explicit option override -> 420_000
    const recExplicit = createRecordingRunner("# Persona\n\nBackend engineer.");
    const genExplicit = new PersonaGenerator({
      dataDir,
      config: {},
      llmRunner: recExplicit.runner,
      timeoutMs: 420_000,
    });
    await genExplicit.generateLocalPersona("test-explicit");
    expect(recExplicit.calls).toHaveLength(1);
    expect(recExplicit.calls[0].timeoutMs).toBe(420_000);
  });

  it("wires per-stage extraction.llmTimeoutMs and TDAI_LLM_TIMEOUT_MS precedence in createL1Runner", async () => {
    const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

    async function runWithConfig(cfgInput: Record<string, unknown>, envTimeout?: string): Promise<number | undefined> {
      const dataDir = await makeTempDir();
      const store = new VectorStore(path.join(dataDir, "vectors.db"), 0, noopLogger);
      try {
        store.init();
        const now = Date.now();
        store.upsertL0(
          {
            id: "l0-timeout-wire-1",
            sessionKey: "sess-wire",
            sessionId: "sub-1",
            role: "user",
            messageText: "Production deployment uses configurable LLM timeouts for long extraction tasks.",
            recordedAt: new Date(now).toISOString(),
            timestamp: now,
          },
          undefined,
        );
        vi.stubEnv("TDAI_LLM_TIMEOUT_MS", envTimeout ?? "");
        const rec = createRecordingRunner("[]");
        const runner = createL1Runner({
          pluginDataDir: dataDir,
          cfg: parseConfig({
            ...cfgInput,
            extraction: { enableDedup: false, ...(cfgInput.extraction as Record<string, unknown> | undefined) },
          }),
          openclawConfig: undefined,
          vectorStore: store,
          embeddingService: undefined,
          logger: noopLogger,
          llmRunner: rec.runner,
        });
        await runner({ sessionKey: "sess-wire" });
        expect(rec.calls).toHaveLength(1);
        return rec.calls[0].timeoutMs;
      } finally {
        store.close();
      }
    }

    // General llm.timeoutMs default (120_000) does not affect extraction when per-stage config & env are unset -> 180_000.
    expect(await runWithConfig({ llm: { enabled: true, timeoutMs: 120_000 } })).toBe(180_000);
    // Per-stage extraction.llmTimeoutMs is honored uniformly both below and above 180_000.
    expect(await runWithConfig({ extraction: { llmTimeoutMs: 60_000 } })).toBe(60_000);
    expect(await runWithConfig({ extraction: { llmTimeoutMs: 300_000 } })).toBe(300_000);
    // TDAI_LLM_TIMEOUT_MS overrides per-stage config in either direction.
    expect(await runWithConfig({ extraction: { llmTimeoutMs: 300_000 } }, "90000")).toBe(90_000);
    expect(await runWithConfig({ extraction: { llmTimeoutMs: 60_000 } }, "360000")).toBe(360_000);
  });
});
