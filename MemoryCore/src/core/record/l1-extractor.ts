/**
 * L1 Memory Extractor: extracts structured memories from L0 conversation messages
 * using a single LLM call with JSON-mode structured output.
 *
 * v3: Aligned with Kenty's prompt — scene segmentation + memory extraction in one call,
 * followed by batch conflict detection.
 *
 * Pipeline:
 * 1. Read recent messages from L0 (split into background + new)
 * 2. Call LLM to extract scene-segmented memories
 * 3. Batch conflict detection against existing records
 * 4. Write to L1 JSONL files
 */

import type { ConversationMessage } from "../conversation/l0-recorder.js";
import { applyL1Template, formatExtractionPrompt, getExtractMemoriesSystemPrompt, type MemoryPromptMode } from "../prompts/l1-extraction.js";
import { batchDedup } from "./l1-dedup.js";
import { writeMemory, generateMemoryId, resolveMemoryEventTime } from "./l1-writer.js";
import type { ExtractedMemory, MemoryRecord, MemoryType, DedupDecision } from "./l1-writer.js";
import { CleanContextRunner } from "../../utils/clean-context-runner.js";
import { sanitizeJsonForParse, shouldExtractL1 } from "../../utils/sanitize.js";
import type { IMemoryStore } from "../store/types.js";
import type { EmbeddingService } from "../store/embedding.js";
import { report } from "../report/reporter.js";
import { metricProducer } from "../report/kafka-metric-producer.js";
import { reportL1LatencyMetrics } from "../report/metric-tracking-l1-latency.js";
import type { LLMRunner, Logger, TraceContext } from "../types.js";
import { buildTraceParams } from "../types.js";
import { StorageAdapter } from "../storage/adapter.js";
import type { ResolvedMemoryPrompt } from "../memory-prompt/types.js";
import { composeMemorySystemPrompt, resolveTemplateContext } from "../memory-prompt/composer.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import {
  buildGenerationLogIdentity,
  buildGenerationProvenance,
  buildPromptGenerationRef,
  MemoryGenerationLogStore,
} from "../memory-generation-log/store.js";
import { writeGenerationProvenanceBestEffort } from "../memory-generation-log/best-effort.js";
import {
  buildMemoryGenerationRefId,
  type MemoryGenerationLog,
} from "../memory-generation-log/types.js";

const TAG = "[memory-tdai][l1-extractor]";

// ============================
// Types
// ============================

/** A scene segment with its extracted memories (LLM output) */
interface SceneSegment {
  scene_name: string;
  message_ids: string[];
  memories: Array<{
    content: string;
    type: string;
    priority: number;
    source_message_ids: string[];
    metadata: Record<string, unknown>;
  }>;
}

export interface L1ExtractionResult {
  /** Whether extraction succeeded */
  success: boolean;
  /** Number of memories extracted */
  extractedCount: number;
  /** Number of memories actually stored (after dedup) */
  storedCount: number;
  /** The memory records that were stored */
  records: MemoryRecord[];
  /** Scene names detected during extraction */
  sceneNames: string[];
  /** Last scene name (for continuity in next extraction) */
  lastSceneName?: string;
}

// ============================
// Core function
// ============================

/**
 * Run the full L1 extraction pipeline on conversation messages.
 *
 * @param messages - Filtered conversation messages (from L0 or directly from hook)
 * @param sessionKey - The session key
 * @param baseDir - Base data directory (~/.openclaw/memory-tdai/)
 * @param config - OpenClaw config (for LLM access)
 * @param options - Extraction options
 * @param logger - Optional logger
 */
export interface ExtractL1MemoriesOptions {
  /** Max new messages to send in one extraction call */
  maxMessagesPerExtraction?: number;
  /** Max background messages for context */
  maxBackgroundMessages?: number;
  /** Enable conflict detection */
  enableDedup?: boolean;
  /** Fail closed on dedup/extraction failure instead of storing the batch unchecked */
  dedupFailFast?: boolean;
  /** Max memories extracted per call */
  maxMemoriesPerSession?: number;
  /** LLM model override */
  model?: string;
  /** Previous scene name for continuity */
  previousSceneName?: string;
  /** Prompt family for L1 extraction (default: chat). */
  promptMode?: MemoryPromptMode;
  /** Resolved custom strategy. Undefined preserves the current system prompt exactly. */
  memoryPrompt?: ResolvedMemoryPrompt;
  /** Vector store for cosine similarity candidate recall */
  vectorStore?: IMemoryStore;
  /** Embedding service for computing query vectors */
  embeddingService?: EmbeddingService;
  /** Top-K candidates for conflict recall (default: 5) */
  conflictRecallTopK?: number;
  /** Override embedding timeout for capture-path calls (milliseconds) */
  embeddingTimeoutMs?: number;
  /**
   * Host-neutral LLM runner. When provided, used instead of creating
   * a CleanContextRunner (decouples from OpenClaw runtime).
   */
  llmRunner?: LLMRunner;
}

export interface ExtractL1MemoriesParams {
  messages: ConversationMessage[];
  sessionKey: string;
  sessionId?: string;
  taskId?: string;
  teamId?: string;
  userId?: string;
  agentId?: string;
  baseDir: string;
  config: unknown;
  options?: ExtractL1MemoriesOptions;
  logger?: Logger;
  /** Plugin instance ID for metric reporting (optional — metrics skipped if absent) */
  instanceId?: string;
  /**
   * StorageAdapter for L1 JSONL writes.
   * - service mode: must be provided (CosStorageBackend) — JSONL is the source of
   *   truth for backup/recovery; without storage, writes silently fall back to local
   *   pod fs and are lost on pod restart (CR-2 root cause, fixed 2026-05-19).
   * - standalone mode: caller usually provides LocalStorageBackend; if absent,
   *   writeMemory falls back to fs at `{baseDir}/records/{date}.jsonl`.
   */
  storage?: StorageAdapter;
}

export type PreparedL1Extraction =
  | { status: "done"; result: L1ExtractionResult }
  | {
      status: "ready";
      /** Last scene name detected during extraction (available before commit). */
      lastSceneName?: string;
      /** Perform L1 writes, provenance, and metrics; resolves to the final result. */
      commit: () => Promise<L1ExtractionResult>;
    };

/**
 * Run the full L1 extraction pipeline on conversation messages.
 */
export async function extractL1Memories(params: ExtractL1MemoriesParams): Promise<L1ExtractionResult> {
  const prepared = await prepareL1Extraction(params);
  return prepared.status === "done" ? prepared.result : prepared.commit();
}

/**
 * Prepare L1 extraction + dedup decisions without writing any records.
 * Callers that need batch-wide all-or-nothing behavior can prepare every group
 * first and only call `commit()` once all groups succeeded.
 */
export async function prepareL1Extraction(params: ExtractL1MemoriesParams): Promise<PreparedL1Extraction> {
  const { messages, sessionKey, sessionId, taskId, teamId, userId, agentId, baseDir, config, logger, instanceId: metricInstanceId, storage } = params;
  const options = params.options ?? {};
  const maxNewMessages = options.maxMessagesPerExtraction ?? 10;
  const maxBgMessages = options.maxBackgroundMessages ?? 5;
  const enableDedup = options.enableDedup ?? true;
  const dedupFailFast = options.dedupFailFast === true;
  const maxMemoriesPerSession = options.maxMemoriesPerSession ?? 10;

  if (messages.length === 0) {
    logger?.debug?.(`${TAG} No messages to extract from`);
    return { status: "done", result: { success: true, extractedCount: 0, storedCount: 0, records: [], sceneNames: [] } };
  }

  const l1StartMs = Date.now();

  // Quality gate: filter messages through L1 extraction rules (length, symbols,
  // prompt injection, etc.) before sending to the LLM. L0 deliberately captures
  // everything; the strict filtering happens here at L1 stage.
  const qualifiedMessages = messages.filter((m) => shouldExtractL1(m.content));
  if (qualifiedMessages.length < messages.length) {
    logger?.debug?.(
      `${TAG} L1 quality filter: ${messages.length} → ${qualifiedMessages.length} messages ` +
      `(${messages.length - qualifiedMessages.length} filtered out)`,
    );
  }

  if (qualifiedMessages.length === 0) {
    logger?.debug?.(`${TAG} All messages filtered out by L1 quality gate`);
    return { status: "done", result: { success: true, extractedCount: 0, storedCount: 0, records: [], sceneNames: [] } };
  }

  // Split messages into background (older) + new (recent)
  const newMessages = qualifiedMessages.slice(-maxNewMessages);
  const bgEndIdx = qualifiedMessages.length - newMessages.length;
  const backgroundMessages = bgEndIdx > 0
    ? qualifiedMessages.slice(Math.max(0, bgEndIdx - maxBgMessages), bgEndIdx)
    : [];

  logger?.info(
    `${TAG} extract start: sessionKey=${sessionKey} new=${newMessages.length} background=${backgroundMessages.length} qualified=${qualifiedMessages.length} input=${messages.length}`,
  );

  // Step 1: LLM extraction (scene segmentation + memory extraction)
  //
  // When we end up with 0 memories at any downstream branch we tag one of the
  // reasons defined by `L1EmptyReason` and let the `allExtracted.length === 0`
  // block below emit a single, greppable `l1-empty reason=<label>` line. This
  // is the ops handle we always wished we had — a silent 0-count run should
  // never happen again.
  let scenes: SceneSegment[];
  let earlyEmptyReason: L1EmptyReason | undefined;
  let earlyStructureError: string | undefined;
  try {
    const outcome = await callLlmExtraction({
      newMessages,
      backgroundMessages,
      previousSceneName: options.previousSceneName,
      config,
      logger,
      model: options.model,
      promptMode: options.promptMode,
      memoryPrompt: options.memoryPrompt,
      traceContext: { teamId, userId, agentId, sessionId },
      llmRunner: options.llmRunner,
      instanceId: metricInstanceId,
    });
    scenes = outcome.scenes;
    earlyEmptyReason = outcome.emptyReason;
    earlyStructureError = outcome.structureError;
    logger?.debug?.(`${TAG} LLM detected ${scenes.length} scene(s)`);
  } catch (err) {
    logger?.error(`【P1】${TAG} LLM extraction failed: ${err instanceof Error ? err.message : String(err)}`);
    logger?.warn?.(
      `【P1】${TAG} l1-empty reason=llm_error sessionKey=${sessionKey} msg=${err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200)}`,
    );
    if (dedupFailFast) {
      // Fail closed: do not let the caller advance the L1 cursor past this batch.
      throw new Error(
        `L1 extraction failed (dedupFailFast=true): ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    return { status: "done", result: { success: false, extractedCount: 0, storedCount: 0, records: [], sceneNames: [] } };
  }

  if (dedupFailFast && (earlyEmptyReason === "no_json" || earlyEmptyReason === "parse_fail" || earlyEmptyReason === "not_array")) {
    // Fail closed on malformed extraction output rather than advancing past it.
    logger?.error?.(`【P1】${TAG} LLM extraction response could not be parsed (dedupFailFast=true): reason=${earlyEmptyReason}`);
    throw new Error(`L1 extraction parse failed (dedupFailFast=true): reason=${earlyEmptyReason}`);
  }

  if (dedupFailFast && earlyStructureError) {
    // Parseable JSON with an invalid shape (e.g. [null] or a scene without
    // memories) must not be mistaken for a legitimate empty batch.
    logger?.error?.(`【P1】${TAG} LLM extraction response is structurally invalid (dedupFailFast=true): ${earlyStructureError}`);
    throw new Error(`L1 extraction structure invalid (dedupFailFast=true): ${earlyStructureError}`);
  }

  // Flatten all memories across scenes
  const allExtracted: ExtractedMemory[] = [];
  const sceneNames: string[] = [];
  // 消息 ID → 对话发生时间。仅用本轮的新消息（背景消息已在之前的批次产出过记忆）。
  const messageTime = new Map<string, number>();
  for (const m of newMessages) {
    if (m.id && typeof m.timestamp === "number") messageTime.set(m.id, m.timestamp);
  }

  for (const scene of scenes) {
    sceneNames.push(scene.scene_name);
    for (const mem of scene.memories) {
      const memType = normalizeType(mem.type);
      if (!memType) {
        if (dedupFailFast) {
          throw new Error(`L1 extraction returned invalid memory type "${mem.type}" (dedupFailFast=true)`);
        }
        logger?.warn?.(`${TAG} Skipping memory with invalid type "${mem.type}"`);
        continue;
      }
      const sourceIds = Array.isArray(mem.source_message_ids) ? mem.source_message_ids : [];
      allExtracted.push({
        content: mem.content,
        type: memType,
        priority: typeof mem.priority === "number" ? mem.priority : 50,
        source_message_ids: sourceIds,
        metadata: mem.metadata ?? {},
        scene_name: scene.scene_name,
        event_time: resolveMemoryEventTime(sourceIds, scene.message_ids, messageTime),
      });
    }
  }

  logger?.debug?.(`${TAG} Total extracted memories: ${allExtracted.length} across ${scenes.length} scene(s)`);

  if (allExtracted.length === 0) {
    // ── Diagnostic warn line: one greppable reason so ops can see WHY ──
    // Emitted only on the 0-count path (never on success), so log volume stays
    // low. Reason values are the closed set of `L1EmptyReason` — matches the
    // observability contract callers can build dashboards / alerts on.
    //
    // Priority when both are present:
    //   - `earlyEmptyReason` from parseExtractionResult (parse-side signal)
    //   - `normalized_all_dropped` fallback: parse succeeded with scenes, but
    //     the type-normalization loop above rejected every entry.
    const finalReason: L1EmptyReason | "normalized_all_dropped" =
      earlyEmptyReason ?? (scenes.length > 0 ? "normalized_all_dropped" : "empty_scenes");
    logger?.warn?.(
      `${TAG} l1-empty reason=${finalReason} sessionKey=${sessionKey} scenes=${scenes.length} inputMsgs=${messages.length}`,
    );

    // ── 评测指标：L1 提取率（提取为空的情况） ──
    if (metricInstanceId) {
      try {
        const l0Count = messages.length;
        metricProducer.send({ metric: "l0_input_count", instanceId: metricInstanceId, value: l0Count, source: "core" });
        metricProducer.send({ metric: "l1_extracted_count", instanceId: metricInstanceId, value: 0, source: "core" });
        if (l0Count > 0) {
          metricProducer.send({ metric: "l1_extraction_rate", instanceId: metricInstanceId, value: 0, source: "core" });
        }
      } catch {
        // 静默忽略，不影响业务逻辑
      }
    }
    return {
      status: "done",
      result: {
        success: true,
        extractedCount: 0,
        storedCount: 0,
        records: [],
        sceneNames,
        lastSceneName: sceneNames[sceneNames.length - 1],
      },
    };
  }

  // Limit per session
  let extracted = allExtracted;
  if (extracted.length > maxMemoriesPerSession) {
    logger?.debug?.(`${TAG} Limiting from ${extracted.length} to ${maxMemoriesPerSession} memories per session`);
    extracted = extracted.slice(0, maxMemoriesPerSession);
  }

  // Assign temporary IDs to extracted memories (needed for batch dedup)
  const memoriesWithIds = extracted.map((m) => ({
    ...m,
    record_id: generateMemoryId(),
  }));

  // Step 2: Batch Conflict Detection (no writes yet)
  let decisions: DedupDecision[] | undefined;
  let dedupLatencyMs: number | null = null;
  const generationFinishedAt = Date.now();
  const generationIdentity = buildGenerationLogIdentity(
    "l1",
    generationFinishedAt,
    memoriesWithIds[0]?.record_id,
  );
  const generationPrompt = buildPromptGenerationRef(options.memoryPrompt, "l1");
  const generation = buildGenerationProvenance(generationIdentity, generationPrompt);

  if (enableDedup) {
    try {
      const dedupStartMs = Date.now();
      decisions = await batchDedup({
        memories: memoriesWithIds,
        config,
        logger,
        model: options.model,
        promptMode: options.promptMode,
        vectorStore: options.vectorStore,
        embeddingService: options.embeddingService,
        conflictRecallTopK: options.conflictRecallTopK,
        embeddingTimeoutMs: options.embeddingTimeoutMs,
        llmRunner: options.llmRunner,
        traceContext: { teamId, userId, agentId, sessionId },
        dedupFailFast,
        ...(teamId || userId || agentId || sessionId || taskId ? { filter: { teamId, userId, agentId, sessionId, taskId } } : {}),
      });
      dedupLatencyMs = Date.now() - dedupStartMs;

      // ── 评测指标：去重决策分布 ──
      if (metricInstanceId) {
        try {
          const dedupCounts = { store: 0, update: 0, merge: 0, skip: 0 };
          for (const d of decisions) {
            if (d.action in dedupCounts) {
              dedupCounts[d.action as keyof typeof dedupCounts]++;
            }
          }
          metricProducer.send({ metric: "l1_dedup_store_count", instanceId: metricInstanceId, value: dedupCounts.store, source: "core" });
          metricProducer.send({ metric: "l1_dedup_update_count", instanceId: metricInstanceId, value: dedupCounts.update, source: "core" });
          metricProducer.send({ metric: "l1_dedup_merge_count", instanceId: metricInstanceId, value: dedupCounts.merge, source: "core" });
          metricProducer.send({ metric: "l1_dedup_skip_count", instanceId: metricInstanceId, value: dedupCounts.skip, source: "core" });
        } catch {
          // 静默忽略，不影响业务逻辑
        }
      }
    } catch (err) {
      if (dedupFailFast) {
        // Fail closed: propagate before any write so the caller keeps the cursor.
        logger?.error?.(
          `【P1】${TAG} Batch dedup failed (dedupFailFast=true), abstaining from writes: ${err instanceof Error ? err.message : String(err)}`,
        );
        throw err;
      }
      logger?.warn?.(`【P1】${TAG} Batch dedup failed, storing all as new: ${err instanceof Error ? err.message : String(err)}`);
      decisions = undefined;
    }
  }

  const lastSceneName = sceneNames[sceneNames.length - 1];
  // Capture prepare-phase latency here: commit() runs later (after every group
  // is prepared in fail-fast mode), so measuring there would charge group 1
  // with the other groups' extraction/dedup time.
  const extractionLatencyMs = Date.now() - l1StartMs;

  return {
    status: "ready",
    lastSceneName,
    commit: async () => {
      // Step 3: Write records according to dedup decisions (or legacy store-all fallback).
      let storedRecords: MemoryRecord[];
      if (enableDedup && decisions) {
        storedRecords = await applyDecisions({
          memoriesWithIds,
          decisions,
          baseDir,
          sessionKey,
          sessionId,
          taskId,
          teamId,
          userId,
          agentId,
          logger,
          vectorStore: options.vectorStore,
          embeddingService: options.embeddingService,
          storage,
          failFast: dedupFailFast,
        });
      } else {
        storedRecords = await storeAllDirectly(
          memoriesWithIds,
          baseDir,
          sessionKey,
          sessionId,
          taskId,
          teamId,
          userId,
          agentId,
          logger,
          options.vectorStore,
          options.embeddingService,
          storage,
          dedupFailFast,
        );
      }

      const logStorage = storage ?? new StorageAdapter(new LocalStorageBackend(baseDir));
      const generationLogStore = new MemoryGenerationLogStore(logStorage, metricInstanceId ?? "standalone");
      const generationLog: MemoryGenerationLog = {
        schema_version: 1,
        log_id: generationIdentity.logId,
        generation_id: generationIdentity.generationId,
        instance_id: metricInstanceId ?? "standalone",
        layer: "l1",
        status: "succeeded",
        team_id: teamId,
        agent_id: agentId,
        user_id: userId,
        session_id: sessionId,
        task_id: taskId,
        prompt: generationPrompt,
        anchor_memory_id: storedRecords[0]?.id ?? memoriesWithIds[0]?.record_id,
        input_refs: newMessages.map((message) => ({ layer: "l0", record_id: message.id })),
        output_refs: storedRecords.map((record) => ({ layer: "l1", record_id: record.id })),
        model: options.model,
        prompt_mode: options.promptMode ?? "chat",
        started_at_ms: l1StartMs,
        finished_at_ms: generationFinishedAt,
        latency_ms: generationFinishedAt - l1StartMs,
      };
      await writeGenerationProvenanceBestEffort({
        layer: "l1",
        logger,
        writeLog: () => generationLogStore.write(generationLog, generationIdentity.key),
        writeRefs: options.vectorStore?.upsertMemoryGenerationRefs && storedRecords.length > 0
          ? () => options.vectorStore!.upsertMemoryGenerationRefs!(storedRecords.map((record) => ({
              generation_ref_id: buildMemoryGenerationRefId("l1", record.id),
              layer: "l1" as const,
              memory_id: record.id,
              ...generation,
              created_at_ms: generationFinishedAt,
            })))
          : undefined,
      });

      logger?.info(
        `${TAG} extract complete: sessionKey=${sessionKey} extracted=${extracted.length} stored=${storedRecords.length} dur_ms=${Date.now() - l1StartMs}`,
      );

      // ── l1_extraction metric ──
      if (metricInstanceId && logger) {
        // Build type distribution of stored memories
        const memoriesByType: Record<string, number> = {};
        for (const r of storedRecords) {
          memoriesByType[r.type] = (memoriesByType[r.type] ?? 0) + 1;
        }
        report("l1_extraction", {
          sessionKey,
          inputMessageCount: messages.length,
          memoriesExtracted: extracted.length,
          memoriesStored: storedRecords.length,
          memoriesStoredContent: storedRecords.map((r) => ({
            content: r.content,
            type: r.type,
            scene: r.scene_name ?? null,
          })),
          memoriesByType,
          totalDurationMs: Date.now() - l1StartMs,
          success: true,
          error: null,
        });
      }

      // ── 评测指标：L1 提取率 ──
      if (metricInstanceId) {
        try {
          const l0Count = messages.length;
          const l1Count = extracted.length;
          metricProducer.send({ metric: "l0_input_count", instanceId: metricInstanceId, value: l0Count, source: "core" });
          metricProducer.send({ metric: "l1_extracted_count", instanceId: metricInstanceId, value: l1Count, source: "core" });
          if (l0Count > 0) {
            metricProducer.send({ metric: "l1_extraction_rate", instanceId: metricInstanceId, value: l1Count / l0Count, source: "core" });
          }
        } catch {
          // 静默忽略，不影响业务逻辑
        }
      }

      // ── 评测指标：L1 延迟 ──
      try {
        reportL1LatencyMetrics({
          instanceId: metricInstanceId ?? "",
          extractionLatencyMs,
          dedupLatencyMs,
          hasError: false,
        });
      } catch {
        // 静默忽略
      }

      return {
        success: true,
        extractedCount: extracted.length,
        storedCount: storedRecords.length,
        records: storedRecords,
        sceneNames,
        lastSceneName,
      };
    },
  };
}

// ============================
// LLM call
// ============================

/**
 * Call LLM to extract scene-segmented memories from conversation messages.
 */
async function callLlmExtraction(params: {
  newMessages: ConversationMessage[];
  backgroundMessages: ConversationMessage[];
  previousSceneName?: string;
  config: unknown;
  logger?: Logger;
  model?: string;
  promptMode?: MemoryPromptMode;
  memoryPrompt?: ResolvedMemoryPrompt;
  /** Host-neutral LLM runner — when provided, used instead of CleanContextRunner. */
  llmRunner?: LLMRunner;
  /** langfuse 上报身份四元组（team/user/agent/session）。 */
  traceContext?: TraceContext;
  /** 实例 ID，用于 runner 日志前缀与 telemetry 元数据。 */
  instanceId?: string;
}): Promise<ParseExtractionOutcome> {
  const { newMessages, backgroundMessages, previousSceneName, config, logger, model, promptMode = "chat", memoryPrompt, llmRunner, traceContext, instanceId } = params;

  const baseSystemPrompt = getExtractMemoriesSystemPrompt(promptMode);
  const templateCtx = resolveTemplateContext(memoryPrompt);
  const systemPrompt = composeMemorySystemPrompt(
    templateCtx ? applyL1Template(baseSystemPrompt, templateCtx, promptMode) : baseSystemPrompt,
    memoryPrompt,
  );
  const userPrompt = formatExtractionPrompt({
    newMessages,
    backgroundMessages,
    previousSceneName,
  });

  // [l1-debug] ENTRY — what are we about to ask the LLM to extract?
  logger?.debug?.(
    `${TAG} [l1-debug] ENTRY taskId=l1-extraction, promptMode=${promptMode}, newMsgs=${newMessages.length}, bgMsgs=${backgroundMessages.length}, userPromptLen=${userPrompt.length}, sysPromptLen=${systemPrompt.length}, model=${model ?? "(default)"}, previousSceneName=${previousSceneName ? JSON.stringify(previousSceneName) : "(none)"}, runnerKind=${llmRunner ? "llmRunner" : "CleanContextRunner"}`,
  );

  let result: string;

  // langfuse trace 语义：让此次 L1 抽取在 UI 有稳定 name / 顶级 user/session 列
  // / 可筛选 tags。避免所有记忆抽取都显示为 Unnamed trace。
  const traceParams = buildTraceParams("memory.l1-extract", traceContext);

  if (llmRunner) {
    // Use the host-neutral LLMRunner interface
    result = await llmRunner.run({
      prompt: userPrompt,
      systemPrompt,
      taskId: "l1-extraction",
      instanceId,
      timeoutMs: 180_000,
      ...traceParams,
    });
  } else {
    // Fallback: create CleanContextRunner (OpenClaw path)
    const runner = new CleanContextRunner({
      config,
      modelRef: model,
      enableTools: false,
      logger,
    });

    result = await runner.run({
      prompt: userPrompt,
      systemPrompt,
      taskId: "l1-extraction",
      timeoutMs: 180_000,
      ...traceParams,
    });
  }

  return parseExtractionResult(result, logger);
}

/**
 * Coarse classification for a "why did we get zero memories" diagnostic line.
 * Emitted by `extractL1Memories` when the final memory count is 0, so ops can
 * distinguish "LLM returned garbage" from "LLM legitimately said nothing".
 */
export type L1EmptyReason =
  | "llm_error"      // LLM call raised (thrown by callLlmExtraction)
  | "no_json"        // /\[[\s\S]*\]/ did not match in raw content
  | "parse_fail"     // JSON.parse threw on the extracted substring
  | "not_array"      // parse succeeded but result is not an array
  | "empty_scenes";  // parse succeeded, array had 0 scenes OR all scenes had 0 memories

interface ParseExtractionOutcome {
  scenes: SceneSegment[];
  /** Populated iff we ended with 0 memories across all scenes. */
  emptyReason?: L1EmptyReason;
  /** First structural contract violation found (only acted on under dedupFailFast). */
  structureError?: string;
}

/**
 * Parse the LLM's JSON response into SceneSegment array.
 * Expected format: [{scene_name, message_ids, memories: [...]}]
 *
 * Diagnostics contract:
 *   - Debug-level [l1-debug] lines dump raw content on NO_JSON / PARSE_FAIL
 *     (unchanged from prior behavior).
 *   - The returned `emptyReason` is the CANONICAL machine-readable label —
 *     `extractL1Memories` uses it to emit a single-line `l1-empty` warn when
 *     the final count is 0. See L1EmptyReason for the closed set.
 */
function parseExtractionResult(raw: string, logger?: Logger): ParseExtractionOutcome {
  try {
    // ── Strip inline reasoning wrappers (A₂-style thinking models) ───────
    // A₁ models (minimax-m2.7 / deepseek-v4-pro / o1 / o3 / Claude thinking)
    // put reasoning in a separate `reasoning_content` field, so `content`
    // itself is nothing but pure JSON — the strip below is a no-op.
    //
    // A₂ models (minimax-m3 / ep-2cocgw76 / GLM-4-thinking / qwq-32b / some
    // vLLM-hosted DeepSeek-R1) inline reasoning as `<think>…</think>` inside
    // the main `content`. Their think prose frequently contains stray `[`
    // (message-id dumps, priority tags, and sometimes a full JSON template
    // pre-written for "structure preview"), which fatally derails the greedy
    // `/\[[\s\S]*\]/` array-match below by anchoring it inside the think
    // section. So we peel `<think>` blocks BEFORE the array-match fires.
    //
    // Safeguards:
    //   • non-greedy `*?` + explicit `</think>` requirement — a truncated
    //     (max_tokens cap) think tag falls through as-is instead of eating
    //     the rest of the response.
    //   • `g` flag — rare multi-segment thinking is fully stripped.
    // See docs/design/2026-09-03-l1-thinking-models-compatibility.md.
    //
    // NOTE: strip result goes to a new local (`stripped`) — we preserve the
    // original `raw` so the NO_JSON / PARSE_FAIL dumps below still show
    // exactly what came off the wire. If a future A₂ variant emits a shape
    // this regex misses, ops need the pristine raw to diagnose it.
    const stripped = raw.replace(/<think>[\s\S]*?<\/think>\s*/g, "");

    // Strip markdown code block wrappers if present
    let cleaned = stripped.trim();
    if (cleaned.startsWith("```")) {
      cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```\s*$/, "");
    }

    // Try to extract JSON array
    const arrayMatch = cleaned.match(/\[[\s\S]*\]/);
    if (!arrayMatch) {
      logger?.warn?.(`【P1】${TAG} No JSON array found in extraction response`);
      // [l1-debug] NO_JSON — dump the full ORIGINAL raw (not the stripped
      // version), otherwise a broken <think> variant would leave no trace.
      const rawPreview = raw.slice(0, 2048);
      logger?.warn?.(
        `【P1】${TAG} [l1-debug] NO_JSON taskId=l1-extraction, rawLen=${raw.length}, strippedLen=${stripped.length}, cleanedLen=${cleaned.length}, rawFull=${JSON.stringify(rawPreview)}${raw.length > 2048 ? `…(+${raw.length - 2048})` : ""}`,
      );
      return { scenes: [], emptyReason: "no_json" };
    }

    // Sanitize control characters inside JSON string literals that LLM may produce.
    // Some weaker OpenAI-compatible models occasionally emit bare identifiers for
    // numeric fields (e.g. `"priority": sheet`). Repair only known safe fields and
    // retry once so one bad scalar does not drop the whole extraction result.
    const sanitized = sanitizeJsonForParse(arrayMatch[0]);
    let parsed: unknown[];
    try {
      parsed = JSON.parse(sanitized) as unknown[];
    } catch (err) {
      const repaired = repairExtractionJson(sanitized);
      if (repaired === sanitized) throw err;
      parsed = JSON.parse(repaired) as unknown[];
      logger?.warn?.(`${TAG} Repaired non-strict extraction JSON: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (!Array.isArray(parsed)) {
      logger?.warn?.(`【P1】${TAG} Extraction response is not an array`);
      return { scenes: [], emptyReason: "not_array" };
    }

    const scenes: SceneSegment[] = [];
    let structureError: string | undefined;
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!item || typeof item !== "object") {
        structureError ??= `scene[${i}] is not an object`;
        continue;
      }
      const s = item as Record<string, unknown>;
      if (Array.isArray(item)) {
        structureError ??= `scene[${i}] is not an object`;
      } else if (!Array.isArray(s.memories)) {
        structureError ??= `scene[${i}] missing memories array`;
      } else {
        for (let j = 0; j < s.memories.length; j++) {
          const m = s.memories[j] as Record<string, unknown> | null;
          if (!m || typeof m !== "object" || Array.isArray(m)) {
            structureError ??= `scene[${i}].memories[${j}] is not an object`;
          } else if (typeof m.content !== "string" || m.content.length === 0) {
            structureError ??= `scene[${i}].memories[${j}] missing content`;
          }
        }
      }

      scenes.push({
        scene_name: typeof s.scene_name === "string" ? s.scene_name : "未知情境",
        message_ids: Array.isArray(s.message_ids) ? s.message_ids.map(String) : [],
        memories: Array.isArray(s.memories)
          ? (s.memories as Array<Record<string, unknown>>)
              .filter((m) => m && typeof m === "object" && typeof m.content === "string" && (m.content as string).length > 0)
              .map((m) => ({
                content: String(m.content),
                type: String(m.type ?? "episodic"),
                priority: typeof m.priority === "number" ? m.priority : 50,
                source_message_ids: Array.isArray(m.source_message_ids) ? m.source_message_ids.map(String) : [],
                metadata: (m.metadata && typeof m.metadata === "object" ? m.metadata : {}) as Record<string, unknown>,
              }))
          : [],
      });
    }

    const totalMemories = scenes.reduce((acc, sc) => acc + sc.memories.length, 0);
    return {
      scenes,
      emptyReason: totalMemories === 0 ? "empty_scenes" : undefined,
      structureError,
    };
  } catch (err) {
    logger?.warn?.(`【P1】${TAG} Failed to parse extraction result: ${err instanceof Error ? err.message : String(err)}`);
    logger?.warn?.(
      `【P1】${TAG} [l1-debug] PARSE_FAIL rawLen=${raw.length}, rawFull=${JSON.stringify(raw)}`,
    );
    return { scenes: [], emptyReason: "parse_fail" };
  }
}

function repairExtractionJson(json: string): string {
  return json
    .replace(
      /("priority"\s*:\s*)(?!-?\d+(?:\.\d+)?\s*[,}]|"[^"\\]*(?:\\.[^"\\]*)*"\s*[,}])([\s\S]*?)(?=,\s*"(?:content|type|priority|source_message_ids|metadata)"\s*:|[}\]])/g,
      (_m, prefix: string) => `${prefix}50`,
    )
    .replace(/,\s*([}\]])/g, "$1");
}

// ============================
// Write helpers
// ============================

/**
 * Apply batch dedup decisions — write memories according to their decisions.
 */
async function applyDecisions(params: {
  memoriesWithIds: Array<ExtractedMemory & { record_id: string }>;
  decisions: DedupDecision[];
  baseDir: string;
  sessionKey: string;
  sessionId?: string;
  taskId?: string;
  teamId?: string;
  userId?: string;
  agentId?: string;
  logger?: Logger;
  vectorStore?: IMemoryStore;
  embeddingService?: EmbeddingService;
  storage?: StorageAdapter;
  /** Re-throw write errors instead of swallowing them (fail-fast mode). */
  failFast?: boolean;
}): Promise<MemoryRecord[]> {
  const { memoriesWithIds, decisions, baseDir, sessionKey, sessionId, taskId, teamId, userId, agentId, logger, vectorStore, embeddingService, storage, failFast } = params;
  const storedRecords: MemoryRecord[] = [];

  // Build a map from record_id → decision
  const decisionMap = new Map<string, DedupDecision>();
  for (const d of decisions) {
    decisionMap.set(d.record_id, d);
  }

  for (const memoryWithId of memoriesWithIds) {
    const decision = decisionMap.get(memoryWithId.record_id) ?? {
      record_id: memoryWithId.record_id,
      action: "store" as const,
      target_ids: [],
    };

    try {
      const record = await writeMemory({
        memory: memoryWithId,
        decision,
        baseDir,
        sessionKey,
        sessionId,
        taskId,
        teamId,
        userId,
        agentId,
        logger,
        vectorStore,
        embeddingService,
        storage,
        failFast,
      });

      if (record) {
        storedRecords.push(record);
      }
    } catch (err) {
      logger?.warn?.(
        `【P1】${TAG} Write failed for memory "${memoryWithId.content.slice(0, 50)}...": ${err instanceof Error ? err.message : String(err)}`,
      );
      if (failFast) {
        logger?.error?.(
          `【P1】${TAG} Aborting batch (dedupFailFast=true); records already written before failure: [${storedRecords.map((r) => r.id).join(", ")}]`,
        );
        throw err;
      }
    }
  }

  return storedRecords;
}

/**
 * Store all memories directly (no dedup).
 */
async function storeAllDirectly(
  memoriesWithIds: Array<ExtractedMemory & { record_id: string }>,
  baseDir: string,
  sessionKey: string,
  sessionId: string | undefined,
  taskId: string | undefined,
  teamId?: string,
  userId?: string,
  agentId?: string,
  logger?: Logger,
  vectorStore?: IMemoryStore,
  embeddingService?: EmbeddingService,
  storage?: StorageAdapter,
  failFast = false,
): Promise<MemoryRecord[]> {
  const storedRecords: MemoryRecord[] = [];

  for (const memoryWithId of memoriesWithIds) {
    try {
      const record = await writeMemory({
        memory: memoryWithId,
        decision: {
          record_id: memoryWithId.record_id,
          action: "store",
          target_ids: [],
        },
        baseDir,
        sessionKey,
        sessionId,
        taskId,
        teamId,
        userId,
        agentId,
        logger,
        vectorStore,
        embeddingService,
        storage,
        failFast,
      });
      if (record) {
        storedRecords.push(record);
      }
    } catch (err) {
      logger?.warn?.(
        `【P1】${TAG} Write failed for memory "${memoryWithId.content.slice(0, 50)}...": ${err instanceof Error ? err.message : String(err)}`,
      );
      if (failFast) {
        logger?.error?.(
          `【P1】${TAG} Aborting batch (dedupFailFast=true); records already written before failure: [${storedRecords.map((r) => r.id).join(", ")}]`,
        );
        throw err;
      }
    }
  }

  return storedRecords;
}

// ============================
// Helpers
// ============================

const VALID_TYPES: MemoryType[] = ["persona", "episodic", "instruction", "work_fact", "work_task", "work_method", "work_artifact"];

function normalizeType(raw: string): MemoryType | null {
  const lower = raw.toLowerCase().trim();
  if (VALID_TYPES.includes(lower as MemoryType)) {
    return lower as MemoryType;
  }
  // Handle legacy type names
  if (lower === "episode") return "episodic";
  if (lower === "instruct") return "instruction";
  if (lower === "preference") return "persona"; // fold preference into persona
  return null;
}
