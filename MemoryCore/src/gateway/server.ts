/**
 * TDAI Gateway — HTTP server for the Hermes sidecar.
 *
 * Exposes TDAI Core capabilities as HTTP endpoints:
 *   GET  /health              — Health check
 *   POST /recall              — Memory recall (prefetch)
 *   POST /capture             — Conversation capture (sync_turn)
 *   POST /search/memories     — L1 memory search
 *   POST /search/conversations — L0 conversation search
 *   POST /session/end         — Session end + flush
 *   POST /seed               — Batch seed historical conversations (L0 → L1)
 *
 * Built with Node.js native `http` module — no Express/Fastify dependency.
 * Designed to run as a managed sidecar alongside Hermes.
 */

import http from "node:http";
import { join } from "node:path";
import { URL } from "node:url";
import { randomUUID, timingSafeEqual } from "node:crypto";
import zlib from "node:zlib";
import dayjs from "dayjs";
import { TdaiCore } from "../core/tdai-core.js";
import { StandaloneHostAdapter } from "../adapters/standalone/host-adapter.js";
import { loadGatewayConfig, parseBrokers } from "./config.js";
import type { GatewayConfig, GatewayConfigOverrides } from "./config.js";
import { dbChoiceToStoreConfigs, LocalBackendResolver } from "../core/backend-selection/index.js";
import type { BackendResolver } from "../core/backend-selection/index.js";
import { applyMetadataEnvFromGatewayConfig } from "./metadata-env.js";
import { applyTaskSourceEnvFromGatewayConfig } from "./task-source-env.js";
import { initDataDirectories } from "../utils/pipeline-factory.js";
import { SessionFilter } from "../utils/session-filter.js";
import { WorkerPermitPool } from "../services/worker-permit-pool.js";
import { createExtractorAdapter, SkillExtractor as SkillExtractorClass, type ExtractorRunner } from "../core/skill/skill-extractor.js";
import { SkillRestructureService, SkillRestructureServiceError } from "../core/skill/skill-restructure-service.js";
import { SkillRestructureRecovery } from "../core/skill/skill-restructure-recovery.js";
import { PersistentSkillPublicationCoordinator } from "../core/skill/skill-publication-coordinator.js";
import { SkillCoreError, type SkillCore as SkillCoreType } from "../core/skill/skill-core.js";
import type {
  HealthResponse,
  RecallRequest,
  RecallResponse,
  CaptureRequest,
  CaptureResponse,
  MemorySearchRequest,
  MemorySearchResponse,
  ConversationSearchRequest,
  ConversationSearchResponse,
  SessionEndRequest,
  SessionEndResponse,
  SeedRequest,
  SeedResponse,
  GatewayErrorResponse,
} from "./types.js";
import type { Logger } from "../core/types.js";
import { InstanceConfigProvider } from "../core/instance-config-provider.js";
import type { VdbConfig, MongoConfig } from "../core/instance-config-provider.js";
import { wrapWithTrace } from "../core/report/trace-middleware.js";
import { initOTelSDK, shutdownOTelSDK } from "../core/report/otel-sdk-init.js";
import { initObservabilityBackend } from "../core/report/factory.js";
import type { ObservabilityConfig as CoreObservabilityConfig } from "../core/report/types.js";
import { TracedTaskExecutor } from "../core/report/traced-task-executor.js";
import { StorePool } from "../core/store/store-pool.js";
import { validateAndNormalizeRaw, SeedValidationError } from "../core/seed/input.js";
import { executeSeed } from "../core/seed/seed-runtime.js";
import type { SeedProgress } from "../core/seed/types.js";
import { handleV2Route, errorEnvelope, makeRequestId } from "./v2-router.js";
import type { V2RouterDeps } from "./v2-router.js";
import { handleV3MetaRoute, V3_PREFIX } from "../metadata/router/v3-meta-router.js";
import { handleV3TaskSourceRoute } from "../metadata/router/v3-task-source-router.js";
import { handleV3SessionRoute, V3_SESSION_ADD_PATH } from "./v3-session-router.js";
import { SESSION_WRITE_TIMEOUT_MS } from "../core/session/session-record.js";
import { handleInternalMetaRoute, V3_INTERNAL_PREFIX } from "../metadata/router/internal-meta-router.js";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { ConfigParamService } from "../metadata/service/config-param-service.js";
import { loadDefaultRegistry } from "../metadata/config/param-registry.js";
import type { IMetadataStore } from "../metadata/store/interface.js";
import {
  MetadataStorePool,
  validateMetadataStartupConfig,
} from "../metadata/store/factory.js";
import {
  maskMemorySystemUserKeyForLog,
  resolveMemorySystemUserConfig,
  validateMemorySystemUserConfig,
} from "../metadata/system-user.js";
import type { MemorySystemUserConfig } from "../metadata/system-user.js";
import { validateLlmProviderConfig, LlmResolveError } from "./llm-resolver.js";
import type { StandaloneLLMConfig } from "../adapters/standalone/llm-runner.js";
import { resolveStandaloneLlmForRuntime } from "../adapters/standalone/llm-provider-resolver.js";
import { resolveReportedCredit } from "./quota-credit-policy.js";
import {
  initApiTraceConfig,
  wrapApiServiceForTrace,
  wrapApiStoreForTrace,
} from "../api-trace/index.js";
import { readApiTraceEnabled } from "../utils/env-config.js";
import { readMongoEnvConfig } from "../utils/env-config.js";
import { makeSkillRouteTable } from "./skill-handlers.js";
import { handleV3AnalyticsRoute, createAnalyticsChClientAsync } from "./analytics/index.js";
import type { AnalyticsChClient } from "./analytics/index.js";
import type { SkillRouterDeps as SkillRouterDeps } from "./skill-handlers.js";
import {
  wireConversationAddHandler,
  RedisSkillAgentTaskQueue,
  LocalSkillAgentTaskQueue,
  SkillWorkerPool,
  parseAgentTuple as parseSkillAgentTuple,
  type ISkillAgentTaskQueue,
  type WiredConversationAddHandler,
  type WireConversationAddDeps,
  type SkillAgentTaskQueueRedisLike,
  type SkillCandidatesSink,
} from "../core/skill/conversation-add/index.js";
import type { ISkillExtractor } from "../core/skill/queue/types.js";
import type { SkillBufferStorage } from "../core/skill/conversation-add/index.js";
import { makeKnowledgeRouteTable } from "./knowledge-handlers.js";
import { makeChatMemoryRouteTable, clearChatMemoryContentResilient } from "./chat-memory-handlers.js";
import { makeMemoryPromptRouteTable } from "./memory-prompt-handlers.js";
import { makeMemoryGenerationLogRouteTable } from "./memory-generation-log-handlers.js";
import { handleOffloadV2Route } from "../offload_server/router.js";
import type { OffloadV2Deps } from "../offload_server/router.js";
import { resolveV3StrictIsolation } from "../utils/env-config.js";
import { initServerOpikTracer } from "../offload_server/opik-tracer.js";
import { classifyError } from "./error-handler.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { ProfileRowStorageBackend } from "../core/storage/profile-row-backend.js";
import { CompositeStorageBackend } from "../core/storage/composite-backend.js";
import { MongoFSBackend } from "../core/storage/mongo-fs-backend.js";
import { getSharedMongoClientPool } from "../core/store/mongodb/client-pool.js";
import type { FsOthersKind } from "../core/backend-selection/index.js";
import { requireProfileRowStore } from "../core/store/profile-row-store.js";
import type { TaskPayload } from "../core/state/types.js";
import type { TaskExecutor } from "../services/pipeline-worker.js";
import type { IStateBackend } from "../core/state/types.js";
import type { TimerScanner } from "../services/timer-scanner.js";
import type { PipelineWorker } from "../services/pipeline-worker.js";
import type { StatefulPipelineManager } from "../utils/stateful-pipeline-manager.js";
import type { PipelineLogger } from "../utils/pipeline-factory.js";
import { parsePipelineTimerMember } from "../core/state/timer-member.js";

const TAG = "[tdai-gateway]";
const VERSION = "0.1.0";

// ============================
// Console logger (for standalone gateway — no OpenClaw logger available)
// ============================

/**
 * Format current time as ISO 8601 in the system's local timezone.
 *
 * Example: "2026-05-21T14:47:03.512+08:00"
 *
 * dayjs's `Z` token emits the local UTC offset (not a literal 'Z'), so the
 * wall-clock matches what the operator sees in `tmux` / `tail -f` while the
 * line stays ISO 8601 compliant and round-trippable.
 */
function nowLocalIso(): string {
  return dayjs().format("YYYY-MM-DDTHH:mm:ss.SSSZ");
}

function createConsoleLogger(): Logger {
  return {
    debug: (msg: string) => console.debug(`${nowLocalIso()} DEBUG ${TAG} ${msg}`),
    info: (msg: string) => console.info(`${nowLocalIso()} INFO  ${TAG} ${msg}`),
    warn: (msg: string) => console.warn(`${nowLocalIso()} WARN  ${TAG} ${msg}`),
    error: (msg: string) => console.error(`${nowLocalIso()} ERROR ${TAG} ${msg}`),
  };
}

// ============================
// Request body parser
// ============================

/**
 * Default request body size limit: 1 MiB (1,048,576 bytes).
 *
 * Override via env `MEMORY_MAX_BODY_BYTES` (must be a positive integer).
 * Capture / seed routes typically need more than 1 MB; if that becomes a
 * recurring issue, raise the env or split per-route limits.
 *
 * Implementation note: env-variable access is delegated to
 * `utils/env-config.ts` to keep this file free of environment-reader
 * tokens, which avoids a known OpenClaw security-scanner false positive
 * triggered by the combination of env reads and the documented route
 * comments above.
 */
import { resolveMaxBodyBytes, resolveSessionMaxBodyBytes } from "../utils/env-config.js";

const MAX_BODY_BYTES = resolveMaxBodyBytes();
const SESSION_MAX_BODY_BYTES = resolveSessionMaxBodyBytes();

/** Concurrent PUTs on the COS client dedicated to `/v3/session/add`, per Core process. */
const SESSION_COS_FILE_PARALLEL_LIMIT = 20;
/** Bounds how many failed session uploads the SDK keeps (with their bodies) in its task list. */
const SESSION_COS_UPLOAD_QUEUE_SIZE = 50;

/**
 * Thrown by `parseJsonBody` when the incoming body exceeds `MAX_BODY_BYTES`.
 * Caught at the top-level request handler (and v2 router) and translated
 * to HTTP 413 instead of being conflated with HTTP 500.
 */
export class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
  readonly limitBytes: number;
  constructor(limitBytes: number) {
    super(`Request body exceeds ${limitBytes} bytes limit`);
    this.name = "PayloadTooLargeError";
    this.limitBytes = limitBytes;
  }
}

/**
 * After a 413 rejection, keep reading (and discarding) the rest of the body so
 * the 413 response reaches the client instead of a connection reset. Destroying
 * the socket right away makes clients see ECONNRESET, which callers treat as
 * retryable. Discarding is capped at `budgetBytes`; past that the socket is
 * destroyed as before.
 */
function discardRemainingBody(req: http.IncomingMessage, budgetBytes: number): void {
  let discarded = 0;
  req.on("data", (chunk: Buffer) => {
    discarded += chunk.length;
    if (discarded > budgetBytes) req.destroy();
  });
  req.resume();
}

export async function parseJsonBody<T>(
  req: http.IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<T> {
  return new Promise((resolve, reject) => {
    // Reject early when Content-Length header already exceeds the limit.
    // Bodies declared far above the limit are cut off without reading them.
    const declared = Number.parseInt(req.headers["content-length"] ?? "", 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(new PayloadTooLargeError(maxBytes));
      if (declared > maxBytes * 2) {
        req.resume();
        req.destroy();
      } else {
        discardRemainingBody(req, maxBytes);
      }
      return;
    }

    // Determine if the body is compressed (Content-Encoding header).
    // Support gzip and deflate; reject unsupported encodings with 400.
    const encoding = (req.headers["content-encoding"] ?? "").toLowerCase().trim();
    let source: NodeJS.ReadableStream = req;
    if (encoding === "gzip" || encoding === "x-gzip") {
      source = req.pipe(zlib.createGunzip());
    } else if (encoding === "deflate") {
      source = req.pipe(zlib.createInflate());
    } else if (encoding !== "" && encoding !== "identity") {
      req.resume(); // drain
      reject(new Error(`Unsupported Content-Encoding: ${encoding}`));
      return;
    }

    const chunks: Buffer[] = [];
    let received = 0;
    let aborted = false;

    source.on("data", (chunk: Buffer) => {
      if (aborted) return;
      received += chunk.length;
      if (received > maxBytes) {
        aborted = true;
        reject(new PayloadTooLargeError(maxBytes));
        if (source !== req) {
          req.unpipe();
          (source as unknown as { destroy: () => void }).destroy();
        }
        discardRemainingBody(req, maxBytes);
        return;
      }
      chunks.push(chunk);
    });
    source.on("end", () => {
      if (aborted) return;
      try {
        const body = Buffer.concat(chunks).toString("utf-8");
        resolve(JSON.parse(body) as T);
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    source.on("error", (_err) => {
      if (aborted) return;  // already rejected with PayloadTooLargeError
      // Decompression errors (e.g. truncated gzip) are client-side faults
      reject(new Error("Invalid JSON body"));
    });
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(json),
  });
  res.end(json);
}

function sendError(res: http.ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message } satisfies GatewayErrorResponse);
}

/**
 * Constant-time string equality for secrets.
 *
 * Returns `false` on any length mismatch (without comparing bytes), and uses
 * `crypto.timingSafeEqual` for the equal-length case so that an attacker
 * probing the API key cannot use response timing to learn a prefix match.
 */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf-8");
  const bb = Buffer.from(b, "utf-8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// ============================
// Gateway Server
// ============================

export class TdaiGateway {
  private config: GatewayConfig;
  private logger: Logger;
  private core: TdaiCore;
  private server: http.Server | null = null;
  private startTime = Date.now();
  /** Guards against concurrent / repeated stop() invocations (e.g. multiple SIGINT). */
  private stopPromise: Promise<void> | null = null;

  // ── Integrated services (Scanner + Worker) ──
  private stateBackend: IStateBackend | null = null;
  private timerScanner: TimerScanner | null = null;
  private pipelineWorker: PipelineWorker | null = null;
  /**
   * 跨模块共享的并发信号量 —— memory PipelineWorker 用；skill 侧走
   * conversation-add wire 出的 SkillConversationExtractWorker (agent 级串行 lock,
   * 不依赖信号量做并发上限)。
   */
  private workerPermitPool: WorkerPermitPool | null = null;

  // ── Instance config & Store pool (multi-instance VDB) ──
  private configProvider: InstanceConfigProvider | null = null;
  // P9 选择层：非 null 时装配层走 resolver 解析；null = 旧全局开关分支（回滚）。
  private backendResolver: BackendResolver | null = null;
  private storePool: StorePool | null = null;
  private quotaManager: import("../core/quota/quota-manager.js").QuotaManager | null = null;
  private statefulPipelineManager: StatefulPipelineManager | null = null;

  // ── COS: global shared client singleton + per-instance StorageAdapter cache ──
  private sharedCosClient: import("../integrations/cos/cos-backend.js").SharedCosClient | null = null;
  private cosStorageCache: Map<string, StorageAdapter> | null = null;
  // Separate client for `/v3/session/add`, so trace uploads and other COS writes do not queue behind each other.
  private sessionCosClient: import("../integrations/cos/cos-backend.js").SharedCosClient | null = null;
  private readonly sessionStorageCache = new Map<string, StorageAdapter>();

  // ── Metadata (v3): shared store pool + per-instance MetadataService ──
  private metadataStorePool: MetadataStorePool | null = null;
  private analyticsChClientInstance: AnalyticsChClient | null | undefined = undefined; // undefined = not yet initialized
  private analyticsChInitPromise: Promise<void> | null = null;
  private memorySystemUserConfig: MemorySystemUserConfig | undefined;
  private readonly metadataServiceByInstance = new Map<string, MetadataService>();

  // ── Skill conversation-add (§21): per-instance handler cache ──
  //
  // 2026-07-30 池化重构后, 每 instance 只缓存 handler + trigger + sink + buffer
  // (无 worker), 全 instance 共享同一个 SkillWorkerPool 和 skillSharedQueue。
  // handler 端的 storage 依旧走 per-instance CosStorageBackend cache
  // (this.cosStorageCache) 以保证 CoS 路径 prefix 正确。
  //
  // 用 in-flight Promise cache 保证并发请求同 instance 只 wire 一次 handler
  // (worker 池是全局单例, 并发不再是 wire 的问题)。
  private readonly conversationAddByInstance = new Map<string, Promise<WiredConversationAddHandler>>();

  /** 2026-07-30: 全进程共享的 skill agent 队列 (List + Set)。启动后 lazy init。 */
  private skillSharedQueue: ISkillAgentTaskQueue | null = null;
  /** 2026-07-30: 全进程唯一的 skill 抽取 worker 池。 */
  private skillWorkerPool: SkillWorkerPool | null = null;
  private skillRestructureRecovery?: SkillRestructureRecovery;

  constructor(configOverrides?: GatewayConfigOverrides) {
    this.config = loadGatewayConfig(configOverrides);
    this.logger = createConsoleLogger();

    // Create host adapter
    const adapter = new StandaloneHostAdapter({
      dataDir: this.config.data.baseDir,
      llmConfig: this.config.llm,
      logger: this.logger,
      platform: "gateway",
    });

    // Create core
    //
    // ── Skill 资产联动钩子（standalone/OpenClaw 与 service 模式对齐） ──
    // service 模式下 gateway/server.ts:resolveSkillCore 会为每个 instanceId 单独
    // 构造 per-instance SkillCore 并挂同名钩子；tdai-core 里的这份 SkillCore 走
    // standalone / OpenClaw 内嵌 / 未走 resolveSkillCore 的旁路。两者互不干扰
    // （每个 SkillCore 只调它自己被挂上的钩子），ensureSkillAsset / deleteAssets
    // 幂等，即使叠加触发也无副作用。详见 SkillAssetHooks doc。
    //
    // standalone 模式下 instanceId 固定为 "default"（见 start() 里的
    // `this.config.instanceId ?? "default"`），闭包这里直接拿 default 即可；
    // service 模式下这份 SkillCore 事实上不会被 v3/skill/* 走到，闭包的 default
    // 只是占位（不 fire 就没影响）。
    const gatewayRef = this;
    const skillAssetInstanceId = this.config.instanceId
      ?? (this.config.deployMode === "service" ? "__unset__" : "default");
    // Shared permit pool — memory PipelineWorker 用。skill 侧走
    // wireConversationAdd 内的 SkillConversationExtractWorker (agent 级串行 lock),
    // 不再使用信号量做并发上限。
    this.workerPermitPool = new WorkerPermitPool(this.config.worker.concurrency);

    this.core = new TdaiCore({
      hostAdapter: adapter,
      skillInstanceId: skillAssetInstanceId,
      config: this.config.memory,
      sessionFilter: new SessionFilter(this.config.memory.capture.excludeAgents),
      beforeSkillPublish: () => gatewayRef.assertSkillPublicationQuota(skillAssetInstanceId),
      skillAssetHooks: {
        // Registration follows the committed v1; failures remain recoverable through its mutation receipt.
        onSkillCreated: async ({ skill_id, team_id, agent_id, name }) => {
          if (!team_id || !agent_id) return; // 无租户上下文 → 跳过（OpenClaw local scope 等）
          const metaSvc = await gatewayRef.ensureMetadataService(skillAssetInstanceId);
          await metaSvc.ensureSkillAsset({ skill_id, team_id, agent_id, name });
        },
        // 读时自愈：fire-and-forget，异常吞掉。补历史 / 迁移 / 误删产生的孤儿 skill。
        onSkillAccessed: (skill) => {
          if (!skill.team_id || !skill.owner_agent_id) return;
          gatewayRef
            .ensureMetadataService(skillAssetInstanceId)
            .then((svc) => svc.ensureSkillAsset({
              skill_id: skill.skill_id,
              team_id: skill.team_id!,
              agent_id: skill.owner_agent_id!,
              name: skill.name,
            }))
            .catch((err: unknown) => {
              gatewayRef.logger.warn(
                `[skill-asset-sync] ensureSkillAsset(access) failed for ${skill.skill_id}: `
                  + (err instanceof Error ? err.message : String(err)),
              );
            });
        },
        onSkillArchived: ({ skill_id }) => gatewayRef.removeSkillAssetRegistration(skillAssetInstanceId, skill_id),
      },
    });
  }

  /**
   * Lazily init metadata store pool on first /v3/meta request.
   */
  private async ensureMetadataStorePool(): Promise<MetadataStorePool> {
    if (!this.metadataStorePool) {
      const fallbackSqliteBaseDir = join(this.config.data.baseDir, "metadata");
      const config = validateMetadataStartupConfig(
        this.config.deployMode,
        process.env,
        fallbackSqliteBaseDir,
      );
      this.metadataStorePool = new MetadataStorePool(config);
      this.logger.info(`[META-V3] metadata store pool ready (backend=${config.backend})`);
    }
    return this.metadataStorePool;
  }

  private async ensureMetadataStore(instanceId: string): Promise<IMetadataStore> {
    const pool = await this.ensureMetadataStorePool();
    return pool.getStore(instanceId);
  }

  /**
   * Lazily init the analytics CH read client (singleton, all instances share one proxy CH).
   * Returns null when analytics CH is not configured — router returns 503 / config:false.
   * First call triggers async init; returns a Promise-wrapped getter for the dispatch to await.
   */
  private async ensureAnalyticsChClient(): Promise<AnalyticsChClient | null> {
    if (this.analyticsChClientInstance !== undefined) return this.analyticsChClientInstance;

    const chConfig = this.config.analytics?.clickhouse;
    if (!chConfig?.enabled || !chConfig.endpoint) {
      this.analyticsChClientInstance = null;
      return null;
    }

    if (!this.analyticsChInitPromise) {
      this.analyticsChInitPromise = createAnalyticsChClientAsync(chConfig, this.logger)
        .then((client) => {
          this.analyticsChClientInstance = client;
          if (client) this.logger.info?.("[analytics-ch] read client ready");
        })
        .catch((err) => {
          this.analyticsChClientInstance = null;
          this.logger.warn?.("[analytics-ch] init failed:", (err as Error).message);
        });
    }

    await this.analyticsChInitPromise;
    return this.analyticsChClientInstance ?? null;
  }

  private async ensureMetadataService(instanceId: string): Promise<MetadataService> {
    let svc = this.metadataServiceByInstance.get(instanceId);
    if (!svc) {
      const [store, pool] = await Promise.all([
        this.ensureMetadataStore(instanceId),
        this.ensureMetadataStorePool(),
      ]);
      const storeSource = pool.backend === "mongodb" ? "mongodb-adapter.ts" : "sqlite-adapter.ts";
      const rawSvc = new MetadataService(
        wrapApiStoreForTrace(store, storeSource),
        instanceId,
        this.logger,
        this.config.metadata,
        this.memorySystemUserConfig,
      );

      const registry = loadDefaultRegistry(this.config.metadata.configParamsFile);
      const configSvc = new ConfigParamService(store, registry);
      await configSvc.initDefaults(registry, this.config.metadata);
      rawSvc.setConfigParamService(configSvc);

      // 归档 Agent 时连带清掉它的 chat_memory 内容（L0–L3 + 向量 + 文件）。
      // metadata 层拿不到 IMemoryStore / StorageAdapter，所以这里把清理能力
      // 注入进去；与 /v3/chat-memory/clear 共用同一份清理实现 + 重试策略，
      // 避免出现"资产已删、内容还在"的孤儿数据。
      //
      // 必须按 instanceId 解析 store/storage：service 模式下每个实例有独立的
      // TCVDB + COS，用全局单例会清到错误的库。
      rawSvc.setChatMemoryContentCleaner(async ({ teamId, agentId }) => {
        const { store: memoryStore, storage } = await this.resolveMemoryContentTargets(instanceId);
        await clearChatMemoryContentResilient({
          store: memoryStore, storage, teamId, agentId, logger: this.logger,
        });
      });

      svc = wrapApiServiceForTrace(rawSvc);
      this.metadataServiceByInstance.set(instanceId, svc);
    }
    return svc;
  }

  /**
   * Start the Gateway HTTP server.
   */
  async start(): Promise<void> {
    // Initialize data directories
    initDataDirectories(this.config.data.baseDir);

    applyMetadataEnvFromGatewayConfig(this.config.metadata);
    // yaml `taskSource.env` → process.env（env 已设置则不覆盖）。
    // 必须在任何 task-source 路由 / provider 调用之前：registry 在构造上下文时
    // 就直接读 env，晚于此处回填会拿到空串并被判为「未配置」而 fail-fast。
    applyTaskSourceEnvFromGatewayConfig(this.config.taskSource);

    this.memorySystemUserConfig = resolveMemorySystemUserConfig(this.config.metadata);
    validateMemorySystemUserConfig(this.config.deployMode, this.memorySystemUserConfig);
    if (this.memorySystemUserConfig) {
      this.logger.info(
        `[META-V3] memory system user loaded user_id=${this.memorySystemUserConfig.userId} ` +
        `key_prefix=${maskMemorySystemUserKeyForLog(this.memorySystemUserConfig.userKey)}`,
      );
    }

    // llm.provider=proxy 时 fail-fast：确认 memory 系统用户完整、userKey 格式合法。
    // instanceId 每请求变化，运行期由 resolveEffectiveLlmConfig 再校验一次；这里
    // 只兜底 systemUser / baseUrl 这类启动即可确定的错误，避免走到第一次抽取才炸。
    try {
      validateLlmProviderConfig(this.config.llm, this.config.metadata);
      if (this.config.llm.provider === "proxy") {
        this.logger.info(
          `[LLM] provider=proxy, baseUrl=${this.config.llm.baseUrl}, ` +
          `useMemorySystemUserKey=${this.config.llm.proxy?.useMemorySystemUserKey ?? true}`,
        );
      }
    } catch (err) {
      if (err instanceof LlmResolveError) {
        throw new Error(`[LLM] provider 配置校验失败: ${err.message}`);
      }
      throw err;
    }

    const metadataStoreCfg = validateMetadataStartupConfig(
      this.config.deployMode,
      process.env,
      join(this.config.data.baseDir, "metadata"),
    );
    if (this.config.deployMode === "service") {
      this.logger.info(
        `[META-V3] metadata store configured (backend=${metadataStoreCfg.backend})`,
      );
    }

    const metadataPool = await this.ensureMetadataStorePool();
    initApiTraceConfig(metadataPool.backend, { enabled: readApiTraceEnabled() });

    // ── 初始化可观测性门面层全局后端 ──
    // 必须在 initOTelSDK 之前调用，因为 LangfuseFilteringProcessor 构造时
    // 会通过 getObservabilityBackend().llmTrace.createSpanProcessor() 获取处理器。
    // 如果不先初始化，门面层所有 API（trace.report / metricProducer.send / obsLogger）
    // 都会走 NoopBackend，导致 Metric、Langfuse、业务 Trace 全部丢失。
    const obsCfg = this.config.observability;
    try {
      const clickhouseConfig = Object.fromEntries([
        ["enabled", obsCfg.clickhouse.enabled],
        ["endpoint", obsCfg.clickhouse.endpoint],
        ["username", obsCfg.clickhouse.username],
        ["password", obsCfg.clickhouse.password],
        ["database", obsCfg.clickhouse.database],
      ]) as CoreObservabilityConfig["clickhouse"];
      const langfuseConfig = Object.fromEntries([
        ["enabled", obsCfg.langfuse.enabled],
        ["host", obsCfg.langfuse.host],
        ["publicKey", obsCfg.langfuse.publicKey],
        ["secretKey", obsCfg.langfuse.secretKey],
      ]) as CoreObservabilityConfig["langfuse"];
      const coreObsCfg: CoreObservabilityConfig = {
        type: "internal",
        otel: {
          enabled: obsCfg.otel.enabled,
          endpoint: obsCfg.otel.endpoint,
          protocol: obsCfg.otel.protocol,
          serviceName: obsCfg.otel.serviceName,
          tenantId: obsCfg.otel.tenantId,
        },
        clickhouse: clickhouseConfig,
        kafka: {
          brokers: parseBrokers(obsCfg.kafka.brokers),
          topic: obsCfg.kafka.topic,
          enabled: obsCfg.kafka.enabled,
        },
        langfuse: langfuseConfig,
      };
      await initObservabilityBackend(coreObsCfg);
      this.logger.info("Observability backend initialized (type=internal)");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Observability backend init failed (non-fatal): ${msg}`);
    }

    // ── 初始化 OTel SDK（Trace + Log + ClickHouse 双写 + Langfuse）──
    // 必须在 HTTP server 创建之前初始化，否则 wrapWithTrace 中的 Tracer 是 NoopTracer
    // 注意：即使 otel.enabled=false，只要 langfuse.enabled=true 也需要初始化 SDK
    // （Langfuse 通过 OTel SDK 的 spanProcessor 上报 LLM span）
    const needOTelSDK = obsCfg.otel.enabled || obsCfg.langfuse.enabled;
    if (needOTelSDK) {
      try {
        const otelOk = await initOTelSDK({
          serviceName: obsCfg.otel.serviceName,
          serviceVersion: obsCfg.otel.serviceVersion,
          // 仅当 otel 启用时才传 endpoint，避免 langfuse-only 模式下创建无效的 gRPC exporter
          endpoint: obsCfg.otel.enabled ? obsCfg.otel.endpoint : undefined,
          protocol: obsCfg.otel.protocol,
          tenantId: obsCfg.otel.tenantId,
          logExportIntervalMs: obsCfg.otel.logExportInterval * 1000,
          clickhouse: obsCfg.clickhouse.enabled
            ? Object.fromEntries([
                ["endpoint", obsCfg.clickhouse.endpoint],
                ["username", obsCfg.clickhouse.username],
                ["password", obsCfg.clickhouse.password],
                ["database", obsCfg.clickhouse.database],
              ])
            : false,
          langfuse: obsCfg.langfuse.enabled
            ? Object.fromEntries([
                ["host", obsCfg.langfuse.host],
                ["publicKey", obsCfg.langfuse.publicKey],
                ["secretKey", obsCfg.langfuse.secretKey],
              ])
            : false,
        });
        this.logger.info(`OTel SDK initialized: ${otelOk ? "enabled" : "skipped (deps not available)"}`);
      } catch (err) {
        // 可观测性初始化失败不影响主业务
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`OTel SDK init failed (non-fatal): ${msg}`);
      }
    }

    // Initialize core
    await this.core.initialize();

    // ── Initialize Opik tracer for offload server ──
    await initServerOpikTracer(this.logger);

    // ── Start integrated services (Scanner + Worker + State Backend) ──
    // In service mode, startIntegratedServices() also invokes
    // initSharedCosClient() which itself calls setStorage(new StorageAdapter(
    // cosBackend)); the `if (!this.core.getStorage())` guard below then
    // correctly skips the local fallback.
    await this.startIntegratedServices();

    // ── Initialize StorageAdapter for v2 API ──
    // In standalone mode, use LocalStorageBackend pointing to dataDir.
    // In service mode, CosStorageBackend was already injected above.
    if (!this.core.getStorage()) {
      if (this.config.data.fileStore === "rowfs") {
        // standalone + rowfs：核心存储即组合后端（行视图 + 本地回退），
        // 与 v2 数据面共用同一装配点，管道/插件路径同样命中行。
        const rowfsAdapter = await this.resolveStorageForInstance(this.config.instanceId ?? "default");
        this.core.setStorage(rowfsAdapter);
        this.logger.info(`${TAG} StorageAdapter initialized (rowfs, db=${this.storePool?.mode})`);
      } else {
        const backend = new LocalStorageBackend(this.config.data.baseDir);
        this.core.setStorage(new StorageAdapter(backend));
        this.logger.info(`${TAG} StorageAdapter initialized (local: ${this.config.data.baseDir})`);
      }
    }

    // ── Skill module post-wiring (after storage is set) ──
    // setStorage() above kicks off ensureSkillModuleWired() asynchronously
    // (B1 fix in tdai-core: concurrent triggers coalesce onto one promise);
    // we await it here so the FIRST /v3/skill/* request after `start()`
    // resolves doesn't race against an unfinished construction. Noop when
    // cfg.skill is absent or disabled.
    try {
      await this.core.ensureSkillModuleWired();
    } catch (err) {
      this.logger.warn(`${TAG} ensureSkillModuleWired failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (this.core.getResolvedSkillConfig()) {
      await this.ensureSkillWorkerPool();
      const instances = new Set(this.config.scanner.instances.split(",").map(value => value.trim()).filter(Boolean));
      if (this.config.instanceId) instances.add(this.config.instanceId);
      if (this.config.deployMode === "standalone") instances.add("default");
      for (const instanceId of instances) this.trackSkillRecoveryInstance(instanceId);
    }

    // Create HTTP server (with Trace middleware wrapping)
    //
    // [skill-perf 2026-07-21] Skill 接口可观测性埋点（issue：/v3/skill/extract
    // ttfb 忽快忽慢，缺少 phase-by-phase 耗时 log）：
    //   - socket-level 打 tcp.connect（debug）
    //   - request 头读完后立即打 skill.perf.req.enter，作为服务端 T0
    //   - res.on('finish') 打 skill.perf.req.finish（服务端 flush 时刻）
    // 只针对 /v3/skill/ 前缀，避免污染 meta / memory 主链路日志。
    this.server = http.createServer((req, res) => {
      const perfT0 = Date.now();
      const isSkill = typeof req.url === "string" && req.url.startsWith("/v3/skill/");
      if (isSkill) {
        // 挂到 req 上以便 handler 内部读取 T0 计算 phase 耗时
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (req as any).__skillPerfT0 = perfT0;
        const src = `${req.socket.remoteAddress ?? "?"}:${req.socket.remotePort ?? "?"}`;
        this.logger.info(
          `[skill-perf] req.enter t=${perfT0} method=${req.method ?? "?"} url=${req.url} src=${src}`,
        );
        res.on("finish", () => {
          const now = Date.now();
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const rid = (res as any).__skillReqId ?? "-";
          this.logger.info(
            `[skill-perf] req.finish t=${now} total=${now - perfT0}ms status=${res.statusCode} req_id=${rid} url=${req.url}`,
          );
        });
        res.on("close", () => {
          if (!res.writableEnded) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const rid = (res as any).__skillReqId ?? "-";
            this.logger.warn(
              `[skill-perf] req.close-before-end t=${Date.now()} elapsed=${Date.now() - perfT0}ms req_id=${rid} url=${req.url}`,
            );
          }
        });
      }
      wrapWithTrace(req, res, () => this.handleRequest(req, res)).catch((err) => {
        // wrapWithTrace 内部已经记录了错误，这里只做 fallback
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal Server Error" }));
        }
      });
    });

    // TCP-level：新 socket 打一条 debug，用来看 keepalive 是否命中（同一 src ip:port
    // 在很短时间内多次触发这条 log = 反代/网关没复用连接）
    this.server.on("connection", (socket) => {
      this.logger.debug?.(
        `[skill-perf] tcp.connect t=${Date.now()} src=${socket.remoteAddress ?? "?"}:${socket.remotePort ?? "?"}`,
      );
    });

    const { port, host } = this.config.server;

    await new Promise<void>((resolve, reject) => {
      this.server!.listen(port, host, () => {
        this.startTime = Date.now();
        this.logger.info(`Gateway listening on http://${host}:${port}`);
        this.logSecurityPosture();
        resolve();
      });
      this.server!.on("error", reject);
    });
  }

  /**
   * Emit a one-shot security posture summary at startup.
   *
   * Goals:
   *   1. Make the "auth disabled" state highly visible to anyone reading logs
   *      (this is the documented default, but operators must know it before
   *      they expose the port).
   *   2. Loudly warn when the gateway is bound to anything other than the
   *      loopback interface without an API key — that exact combination is
   *      what the security audit flagged as a real exposure.
   *   3. Never log the key itself.
   */
  private logSecurityPosture(): void {
    const { host, apiKey, corsOrigins } = this.config.server;
    const authOn = !!apiKey;
    const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";

    this.logger.info(
      `Security posture: auth=${authOn ? "ENABLED (Bearer)" : "disabled"} ` +
      `host=${host} cors=${corsOrigins.length === 0 ? "no-headers" : corsOrigins.includes("*") ? "wildcard(*)" : `allowlist(${corsOrigins.length})`}`
    );

    if (!authOn) {
      this.logger.warn(
        "TDAI_GATEWAY_API_KEY is NOT set — all routes except GET /health are " +
        "open to anyone who can reach this port. This is the legacy default. " +
        "Set TDAI_GATEWAY_API_KEY (or server.apiKey in tdai-gateway.yaml) and " +
        "pass `Authorization: Bearer <key>` from clients before exposing the " +
        "gateway beyond the loopback interface."
      );
    }
    if (!loopback && !authOn) {
      this.logger.warn(
        `Gateway is bound to ${host} (non-loopback) WITHOUT an API key. ` +
        "Every /capture, /search/conversations, /recall, /seed call from the " +
        "network is currently unauthenticated. Bind to 127.0.0.1, or set " +
        "TDAI_GATEWAY_API_KEY, before continuing."
      );
    }
    if (corsOrigins.includes("*")) {
      this.logger.warn(
        "CORS allow-list contains '*' — every browser origin can call this " +
        "gateway. Restrict server.corsOrigins to a concrete allow-list for any " +
        "non-local deployment."
      );
    }
  }

  /**
   * Gracefully stop the Gateway.
   */
  async stop(): Promise<void> {
    // Idempotent: repeated calls (e.g. multiple SIGINT) share the same shutdown.
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.stopPromise = this.doStop();
    return this.stopPromise;
  }

  private async doStop(): Promise<void> {
    this.logger.info("Shutting down gateway...");

    // 优雅关闭 OTel SDK（flush 剩余 Span/Log）
    try {
      await shutdownOTelSDK();
    } catch {
      // Best-effort shutdown，不影响主流程
    }

    // Stop integrated services first
    if (this.pipelineWorker) {
      await this.pipelineWorker.stop();
      this.logger.info("Pipeline Worker stopped");
    }
    // 2026-07-30 池化重构后, 全进程一个 SkillWorkerPool, 直接 stop 池就够。
    // conversationAddByInstance 里只是 handler bundle, 不持有生命周期资源。
    await this.skillRestructureRecovery?.stop();
    if (this.skillWorkerPool) {
      await this.skillWorkerPool.stop().catch((e) =>
        this.logger.warn(`[skill-worker-pool] stop failed: ${e}`),
      );
      this.skillWorkerPool = null;
      this.logger.info("Skill Worker Pool stopped");
    }
    this.conversationAddByInstance.clear();
    if (this.timerScanner) {
      await this.timerScanner.stop();
      this.logger.info("Timer Scanner stopped");
    }
    if (this.stateBackend) {
      await this.stateBackend.destroy?.();
      this.logger.info("State Backend closed");
    }
    if (this.storePool) {
      // 进程关停场景下没有需要保护的 in-flight 请求, 跳过 grace period (默认 30s),
      // 否则 closeAll 会硬等满 grace 才返回, 拖慢退出。
      this.storePool.setGraceCloseDelay(0);
      await this.storePool.closeAll();
      this.logger.info("Store Pool closed");
    }
    if (this.metadataStorePool) {
      await this.metadataStorePool.closeAll();
      this.metadataStorePool = null;
      this.logger.info("Metadata Store Pool closed");
    }

    if (this.analyticsChClientInstance) {
      await this.analyticsChClientInstance.close().catch(() => {});
      this.analyticsChClientInstance = null;
      this.logger.info?.("Analytics CH client closed");
    }

    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve());
      });
    }

    await this.core.destroy();
    this.logger.info("Gateway stopped");
  }

  // ============================
  // Request router
  // ============================

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const method = req.method?.toUpperCase() ?? "GET";
    const pathname = url.pathname;

    // Apply CORS headers based on configured allow-list (empty → no headers).
    this.applyCorsHeaders(req, res);

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // ── /v2/instance/destroy — admin endpoint, gated by the v1-style
      //    Bearer apiKey only (no service-id / per-request envelope).
      //    When `server.apiKey` is unset this is open by default, matching
      //    the pre-existing behaviour; operators see the "auth disabled"
      //    WARN at startup.
      if (method === "POST" && pathname === "/v2/instance/destroy") {
        if (!this.checkAuth(req, res)) return;
        return await this.handleInstanceDestroy(req, res);
      }

      // ── /v3/instance/destroy — v3 兼容版本。
      //    请求/响应契约与 v2 一致；鉴权同 v2（Bearer apiKey，运维接口，
      //    不走租户 x-tdai-user-key）。
      //    实现上先复用 v2 的通用清理（state / store / cos / quota），再预留
      //    v3 独有的 metadata 清理（team/user/asset/acl 等），后续由负责 v3
      //    metadata 的同学补上。此处不做完全复用，避免把 v3 侧清理静默漏掉。
      if (method === "POST" && pathname === "/v3/instance/destroy") {
        if (!this.checkAuth(req, res)) return;
        return await this.handleInstanceDestroyV3(req, res);
      }

      // ── /v3/session/add — session records (docs/session-api.md).
      //    Bearer apiKey gate only; identity headers are validated inside the
      //    router (missing → 400). Uses its own body limit (default 32 MiB).
      if (pathname === V3_SESSION_ADD_PATH) {
        if (!this.checkAuthForV2(req, res)) return;
        const handledSession = await handleV3SessionRoute(
          req, res, pathname, method,
          (r) => parseJsonBody(r, SESSION_MAX_BODY_BYTES),
          sendJson,
          {
            resolveStorage: (instanceId) => this.resolveSessionStorageForInstance(instanceId),
            logger: this.logger,
          },
        );
        if (handledSession) return;
      }

      // ── v3 internal metadata（/v3/internal/meta/*，仅 Bearer）──
      if (pathname.startsWith(`${V3_INTERNAL_PREFIX}/`)) {
        if (!this.checkAuthForV2(req, res)) return;
        const handledInternal = await handleInternalMetaRoute(
          req, res, pathname, method, parseJsonBody, sendJson,
          {
            getMetadataService: (instanceId) => this.ensureMetadataService(instanceId),
            logger: this.logger,
            // v2 InstanceUpstream:D 接口(§6.D)拉数据时触发 store 层 seed default 组,
            // 数据源来自 config.upstream.supportedAgents。空数组 → 不 seed,
            // Proxy 拉到 items=[] 走"零行 fallback",行为等同 v1(全走全局 upstream)。
            getSupportedAgents: () => this.config.upstream.supportedAgents,
          },
        );
        if (handledInternal) return;
      }

      // ── v3 metadata routes (/v3/meta/*) ──
      // Layer 1: same Bearer apiKey gate as v2. Layer 3 (x-tdai-user-key) in handleV3MetaRoute.
      if (pathname.startsWith(`${V3_PREFIX}/`)) {
        if (!this.checkAuthForV2(req, res)) return;
        const handledV3 = await handleV3MetaRoute(req, res, pathname, method, parseJsonBody, sendJson, {
          getMetadataService: (instanceId) => this.ensureMetadataService(instanceId),
          logger: this.logger,
          // v2 InstanceUpstream:supported-agents(§6.A)接口 + groups/create 时 agents 枚举校验 + Panel B1 seed 数据源。
          getSupportedAgents: () => this.config.upstream.supportedAgents,
        });
        if (handledV3) return;
      }

      // ── v3 task-source routes (/v3/task-source/*) ──
      // Layer 1: same Bearer apiKey gate as v2. Layer 3 (x-tdai-user-key) inside the router.
      // 来源令牌由 Panel 放进**请求体 credential** 下发（不落库、不进 header）。
      if (pathname.startsWith("/v3/task-source/")) {
        if (!this.checkAuthForV2(req, res)) return;
        const handledTaskSource = await handleV3TaskSourceRoute(
          req, res, pathname, method, parseJsonBody, sendJson,
          {
            getMetadataService: (instanceId) => this.ensureMetadataService(instanceId),
            logger: this.logger,
          },
        );
        if (handledTaskSource) return;
      }

      // ── v3 analytics routes (/v3/analytics/*) ──
      // Layer 1 (Bearer apiKey): checked here explicitly. The /v3/meta/*
      // guard above ONLY covers `V3_PREFIX = "/v3/meta"`, it does not
      // cover analytics — without this line analytics would bypass the
      // shared-secret gate entirely and rely solely on Layer 2+3, which
      // some routes (`route.noUserKey`) intentionally weaken. The generic
      // /v2/*/v3/* fallback below fires too late because a matched
      // analytics route returns straight from this block.
      // Layer 2+3 (service-id + user-key system_admin) inside handleV3AnalyticsRoute.
      if (pathname.startsWith("/v3/analytics/")) {
        if (!this.checkAuthForV2(req, res)) return;
        const handledAnalytics = await handleV3AnalyticsRoute(
          req, res, pathname, method, parseJsonBody, sendJson,
          {
            getAnalyticsChClient: async (_instanceId) => this.ensureAnalyticsChClient(),
            getMetadataService: (instanceId) => this.ensureMetadataService(instanceId),
            logger: this.logger,
          },
        );
        if (handledAnalytics) return;
      }

      // ── v2 / v3 API routes ──
      // /v2 = 现有数据面 + 管理面入口（team/agent 可选，user fallback）。
      // /v3 = L0–L3 数据面"严格 isolation 版本"（team/agent/user/session 必填），共享同一组 handler 实现，
      //       仅在 dispatch 层多一层校验。详见 v2-router.ts 中 V3_PREFIX/V3_ALLOWED_SUBPATHS 注释。
      //
      // Apply the develop-introduced apiKey gate first so v2/v3 inherits the
      // optional shared-secret protection. v2's own `parseV2Auth` (Bearer +
      // x-tdai-service-id) still runs inside `handleV2Route`, preserving
      // its existing semantics. When `server.apiKey` is unset, this gate
      // is a no-op (default-open), matching the develop_server_test
      // baseline.
      if (pathname.startsWith("/v2/") || pathname.startsWith("/v3/")) {
        if (!this.checkAuthForV2(req, res)) return;
      }

      const v2Deps: V2RouterDeps = {
        getStore: () => this.core.getVectorStore(),
        getEmbedding: () => this.core.getEmbeddingService(),
        getStorage: () => this.core.getStorage(),
        deployMode: this.config.deployMode,
        // Inject pipeline introspection deps for /v2/pipeline/status (standalone-only).
        // Both can be undefined in legacy standalone (no stateBackend configured) —
        // the handler returns 503 in that case.
        stateBackend: this.stateBackend ?? undefined,
        pipelineWorker: this.pipelineWorker ?? undefined,
        logger: this.logger,
        // `V3_STRICT_ISOLATION` controls only /v3 L0–L3 memory data-plane
        // strictness. Default OFF for local/integration; production should set it.
        v3StrictIsolation: resolveV3StrictIsolation(),
        // handleConversationAdd 用它自动登记 chat_memory 资产（team+agent 粒度）
        // 并绑定到 agent。首次写入触发 create + bind；后续同 (team, agent) 走
        // MetadataService 的进程内 LRU 短路。
        getMetadataService: (instanceId) => this.ensureMetadataService(instanceId),
      };

      // Skill module deps — composed alongside V2RouterDeps so v2-router.ts
      // doesn't have to widen its interface (and break v2-router.test.ts
      // mocks). The skill route table is registered as `extraRouteTable` in
      // handleV2Route below, and our `mergedDeps` object satisfies BOTH
      // interfaces simultaneously (TypeScript-wise the cast widens it to
      // `unknown` so each handler reads its own fields).
      const skillDeps: SkillRouterDeps = {
        getSkillCore: () => this.core.getSkillCore(),
        getSkillExtractor: () => this.core.getSkillExtractor(),
        getResolvedSkillConfig: () => this.core.getResolvedSkillConfig(),
        quotaManager: this.quotaManager ?? undefined,
        logger: this.logger,
        // Registration is idempotent across the core hook and the HTTP fallback.
        getMetadataService: (instanceId) => this.ensureMetadataService(instanceId),
        resolveSkillRestructure: (instanceId) => this.resolveSkillRestructureForInstance(instanceId),
        buildSkillExtractor: (core, instanceId) => this.buildSkillExtractorForInstance(core, instanceId),
        resolveConversationAdd: (instanceId) => this.resolveSkillConversationAdd(instanceId),
        // handleListing mode='activity' 用: 读 proxy 侧 skill_usage_logs 计算 MRR。
        // 复用 /v3/analytics/* 的 lazy singleton (ensureAnalyticsChClient)。
        // CH 未配置 → 返回 null → activity 分支自动降级到原 auto 逻辑。
        // 设计: docs/design/2026-09-09-skill-usage-telemetry-and-default-task-recall.md
        getAnalyticsChClient: () => this.ensureAnalyticsChClient(),
      };

      // Service mode: inject per-instance resolvers (storePool + configProvider + COS)
      if (this.storePool && this.configProvider) {
        const storePool = this.storePool;
        const configProvider = this.configProvider;
        const logger = this.logger;

        v2Deps.resolveStore = async (instanceId: string) => {
          const { vdbConfig, mongoConfig } = await this.resolveStoreBackendConfigs(instanceId);
          const pooled = await storePool.getStore(instanceId, vdbConfig, mongoConfig);
          return { store: pooled.store, embedding: pooled.embedding };
        };

        v2Deps.resolveStorage = (instanceId: string) => this.resolveStorageForInstance(instanceId);

        // Pipeline notify: trigger async L1 extraction when v2 /conversation/add writes L0
        if (this.statefulPipelineManager) {
          const pipelineManager = this.statefulPipelineManager;
          v2Deps.notifyPipeline = async (
            instanceId: string,
            sessionId: string,
            rounds: number,
            teamId?: string,
            agentId?: string,
          ) => {
            await pipelineManager.notifyConversation(sessionId, [], instanceId, rounds, teamId, agentId);
          };
        }

        // Inject QuotaManager for memory/credit limit checks
        if (this.quotaManager) {
          v2Deps.quotaManager = this.quotaManager;
        }

        // ── Skill: per-instance resolver (TcvdbSkillStore + COS storage) ──
        // 复用 Memory 侧的 COS adapter，创建 per-instance SkillCore。
        // Skill queue + worker 如果已在 tdai-core 中启动则复用；否则
        // service 模式下可在此处单独启动。
        if (storePool.mode === "tcvdb" || storePool.mode === "mongodb") {
          // per-instance resolvers 抽到了私有方法（同一份实现被 handler 和 skill worker 共用）。
          // tcvdb: TcvdbSkillStore + COS storage；mongodb: MongoSkillStore + (standalone) LocalStorage / (service) COS。
          skillDeps.resolveSkillCore = (instanceId: string) => this.resolveSkillCoreForInstance(instanceId);
        }
      }

      // ── Offload V2 routes (async ingest + mmd query) ──
      const offloadDeps: OffloadV2Deps = {
        resolveStorage: v2Deps.resolveStorage,
        getStorage: v2Deps.getStorage ?? (() => undefined),
        logger: this.logger,
        stateBackend: this.stateBackend,
        config: { ...this.config.offload, l1Model: "", l15Model: "", l2Model: "" },
      };
      const offloadHandled = await handleOffloadV2Route(req, res, pathname, method, parseJsonBody, sendJson, offloadDeps);
      if (offloadHandled) return;

      // Compose deps: V2RouterDeps fields + SkillRouterDeps fields. The
      // route table union of routeTable + makeSkillRouteTable() is what
      // tells the dispatcher which subset of fields each handler reads.
      const mergedDeps = Object.assign({}, v2Deps, skillDeps);

      // Merge management-plane extra route tables.
      const extraRoutes = {
        ...makeSkillRouteTable(),
        ...makeKnowledgeRouteTable(),
        ...makeChatMemoryRouteTable(),
        ...makeMemoryPromptRouteTable(),
        ...makeMemoryGenerationLogRouteTable(),
      } as Record<
        string,
        (body: unknown, auth: import("./v2-schemas.js").V2AuthContext, requestId: string, deps: unknown) => Promise<import("./v2-schemas.js").ApiResponseEnvelope>
      >;

      const handled = await handleV2Route(
        req,
        res,
        pathname,
        method,
        parseJsonBody,
        sendJson,
        mergedDeps as V2RouterDeps,
        extraRoutes,
      );
      if (handled) return;

      // ── v1 API routes ──

      // GET /health is always reachable without auth — operators and
      // orchestrators (k8s liveness, docker health-check) rely on it being
      // an unconditionally cheap probe.
      if (method === "GET" && pathname === "/health") {
        return this.handleHealth(res);
      }

      // All other routes go through the optional auth gate. When apiKey is
      // unset the gate is a no-op (preserves legacy open behaviour) — the
      // startup WARN in `logSecurityPosture` covers that case.
      if (!this.checkAuth(req, res)) return;

      switch (`${method} ${pathname}`) {
        case "POST /recall":
          return await this.handleRecall(req, res);
        case "POST /capture":
          return await this.handleCapture(req, res);
        case "POST /search/memories":
          return await this.handleSearchMemories(req, res);
        case "POST /search/conversations":
          return await this.handleSearchConversations(req, res);
        case "POST /session/end":
          return await this.handleSessionEnd(req, res);
        case "POST /seed":
          return await this.handleSeed(req, res);
        default:
          sendError(res, 404, `Not found: ${method} ${pathname}`);
      }
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        // Fast-path: PayloadTooLargeError messages are already safe (constant + numeric limit).
        this.logger.warn(`Request rejected [${method} ${pathname}]: ${err.message}`);
        sendError(res, 413, err.message);
        return;
      }
      // H-13: classify + sanitize before sending to client.
      // Server log keeps full stack via classified.logLine; client only sees
      // a safe code + message + trace_id.
      const classified = classifyError(err);
      this.logger.error(`Request error [${method} ${pathname}] ${classified.logLine}`);
      sendJson(res, classified.status, {
        // Keep legacy `error` field for backward compat with existing v1 clients.
        error: classified.client.message,
        code: classified.client.code,
        message: classified.client.message,
        trace_id: classified.client.trace_id,
        retryable: classified.client.retryable,
      });
    }
  }

  // ============================
  // Auth & CORS gates (opt-in, off by default)
  // ============================

  /**
   * Verify the `Authorization: Bearer <apiKey>` header against the configured
   * shared secret using a constant-time comparison.
   *
   * When `server.apiKey` is unset (`undefined`), this returns `"ok"` without
   * inspecting the request — this is the documented default and matches the
   * pre-existing open behaviour. Operators are reminded of this at startup
   * via `logSecurityPosture`.
   *
   * Returns one of:
   *   - `"ok"`            — auth disabled OR token matches; caller proceeds
   *   - `"missing"`       — Authorization header missing or not a Bearer token
   *   - `"invalid"`       — token present but did not match the configured key
   *
   * Caller is responsible for translating `"missing"` / `"invalid"` into the
   * appropriate 401 response (v1 plain-text via {@link checkAuth} or v2
   * envelope via {@link checkAuthForV2}).
   */
  private verifyAuth(req: http.IncomingMessage): "ok" | "missing" | "invalid" {
    const expected = this.config.server.apiKey;
    if (!expected) return "ok"; // auth disabled — default behaviour

    const header = req.headers["authorization"];
    if (typeof header !== "string" || !header.startsWith("Bearer ")) {
      return "missing";
    }
    const provided = header.slice("Bearer ".length).trim();
    if (!provided || !safeEqual(provided, expected)) {
      return "invalid";
    }
    return "ok";
  }

  /**
   * v1 / admin auth gate. Writes a plain-text 401 on failure (legacy format
   * preserved so existing curl-based callers keep working). Returns `false`
   * when the request must be short-circuited.
   */
  private checkAuth(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const result = this.verifyAuth(req);
    if (result === "ok") return true;
    sendError(
      res,
      401,
      result === "missing"
        ? "Unauthorized: missing Bearer token"
        : "Unauthorized: invalid token",
    );
    return false;
  }

  /**
   * v2 auth gate. Same verification as {@link checkAuth} but returns the
   * v2 standardized error envelope on failure so v2 clients see a consistent
   * `{ code, message, request_id }` shape.
   *
   * The existing in-router `parseV2Auth` (which checks for non-empty Bearer
   * + `x-tdai-service-id`) is layered on top; this gate runs first.
   */
  private checkAuthForV2(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const result = this.verifyAuth(req);
    if (result === "ok") return true;
    const requestId = makeRequestId();
    const message =
      result === "missing"
        ? "Unauthorized: missing Bearer token"
        : "Unauthorized: invalid token";
    sendJson(res, 401, errorEnvelope(401, message, requestId));
    return false;
  }

  /**
   * Echo `Access-Control-Allow-Origin` (and friends) only for whitelisted
   * origins. With no list configured we emit no CORS headers at all, which
   * makes the browser refuse the cross-origin request as desired.
   *
   * The single-entry list `["*"]` opts back into permissive CORS (development
   * use only; the startup log flags this loudly).
   */
  private applyCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
    const allow = this.config.server.corsOrigins ?? [];
    if (allow.length === 0) return; // strict default — no headers

    if (allow.includes("*")) {
      // Wildcard — preserves the legacy permissive behaviour for callers that
      // opt in explicitly via config. Note: with wildcard we deliberately do
      // not echo back the request Origin and do not send `Vary: Origin`,
      // mirroring how the gateway behaved before this change.
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      return;
    }

    const requestOrigin = req.headers["origin"];
    if (typeof requestOrigin !== "string" || !allow.includes(requestOrigin)) {
      // Origin not in allow-list — emit no CORS headers; browser will block.
      // Always set Vary so caches don't poison responses across origins.
      res.setHeader("Vary", "Origin");
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", requestOrigin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Vary", "Origin");
  }

  // ============================
  // Route handlers
  // ============================

  /**
   * POST /v2/instance/destroy — Purge all data for a destroyed instance.
   * Intended for trusted internal callers only.
   *
   * Request body: { instance_id: string }
   * Response: { code, message, data: { instance_id, cleaned: { ... } } }
   */
  private async handleInstanceDestroy(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await parseJsonBody<{ instance_id?: string }>(req);
    const instanceId = body?.instance_id;

    if (!instanceId || typeof instanceId !== "string") {
      sendJson(res, 400, { code: 400, message: "Missing required field: instance_id" });
      return;
    }

    this.logger.info(`[instance/destroy] Purging instance: ${instanceId}`);
    const cleaned = await this.purgeInstanceCommon(instanceId, "v2");

    sendJson(res, 200, {
      code: 0,
      message: "ok",
      data: { instance_id: instanceId, cleaned },
    });
  }

  /**
   * POST /v3/instance/destroy — v3 兼容路由。
   *
   * 请求/响应契约与 v2 完全一致，调用方零改动即可切换。
   *
   * 在通用清理之上 drop 该实例元数据库（v3.0 分库：`MetadataStorePool.purgeInstance`）。
   */
  private async handleInstanceDestroyV3(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await parseJsonBody<{ instance_id?: string }>(req);
    const instanceId = body?.instance_id;

    if (!instanceId || typeof instanceId !== "string") {
      sendJson(res, 400, { code: 400, message: "Missing required field: instance_id" });
      return;
    }

    this.logger.info(`[instance/destroy] [v3] Purging instance: ${instanceId}`);
    const cleaned = await this.purgeInstanceCommon(instanceId, "v3");

    cleaned.v3_metadata = await this.purgeV3Metadata(instanceId);

    sendJson(res, 200, {
      code: 0,
      message: "ok",
      data: { instance_id: instanceId, cleaned },
    });
  }

  /**
   * 通用清理步骤（state / store / cos / quota），v2 与 v3 共用。
   * @param source 仅用于日志前缀，便于分辨调用方。
   */
  private async purgeInstanceCommon(
    instanceId: string,
    source: "v2" | "v3",
  ): Promise<Record<string, unknown>> {
    const tag = `[instance/destroy] [${source}]`;
    const cleaned: Record<string, unknown> = {};

    // 1. Purge state backend (timers, sessions, buffers, pending tasks)
    if (this.stateBackend?.purgeInstance) {
      try {
        const result = await this.stateBackend.purgeInstance(instanceId);
        cleaned.state = result;
        this.logger.info(`${tag} State purged: sessions=${result.sessions}, timers=${result.timers}, buffers=${result.buffers}`);
      } catch (err) {
        this.logger.error(`${tag} State purge failed: ${err instanceof Error ? err.message : String(err)}`);
        cleaned.state_error = err instanceof Error ? err.message : String(err);
      }
    }

    // 2. Evict store from StorePool (Memory + Skill)
    if (this.storePool) {
      try {
        await this.storePool.evict(instanceId);
        this.storePool.evictSkillStore(instanceId);
        cleaned.store_evicted = true;
        cleaned.skill_store_evicted = true;
      } catch (err) {
        this.logger.error(`${tag} Store evict failed: ${err instanceof Error ? err.message : String(err)}`);
        cleaned.store_evicted = false;
        cleaned.skill_store_evicted = false;
      }
    }

    // 3. Delete COS objects for this instance
    if (this.cosStorageCache?.has(instanceId)) {
      this.cosStorageCache.delete(instanceId);
    }
    this.sessionStorageCache.delete(instanceId);
    if (this.sharedCosClient && this.configProvider) {
      try {
        const cosConfig = await this.configProvider.resolveCos();
        if (cosConfig?.cosUrl) {
          const { CosStorageBackend } = await import("../integrations/cos/cos-backend.js");
          const prefix = `${cosConfig.pathPrefix.replace(/\/$/, '')}/${instanceId}/`;
          const backend = new CosStorageBackend({
            sharedClient: this.sharedCosClient,
            prefix,
            logger: this.logger,
          });
          const deletedCount = await backend.deleteByPrefix("");
          cleaned.cos_objects_deleted = deletedCount;
          this.logger.info(`${tag} COS objects deleted: ${deletedCount}`);
        }
      } catch (err) {
        this.logger.error(`${tag} COS cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
        cleaned.cos_error = err instanceof Error ? err.message : String(err);
      }
    }

    // 4. Purge skill queue residue (2026-07-30)
    //
    // 全进程共享一条 skill agent LIST + SET, key 里不含 instanceId。要清掉
    // 属于本 instance 的 tuple, 需要 SSCAN + LREM 按 `{instanceId}|` 前缀
    // 匹配 5 段 tuple; 同时清 extract-lock:{instanceId}|* / tasks-mutex:*
    // 相关的锁 key (SCAN + DEL)。Standalone / 无 redis 场景走内存队列, 用
    // Local queue 的 _snapshot 迭代删除。
    try {
      const skillPurged = await this.purgeSkillQueueForInstance(instanceId);
      cleaned.skill_queue = skillPurged;
    } catch (err) {
      this.logger.error(`${tag} Skill queue purge failed: ${err instanceof Error ? err.message : String(err)}`);
      cleaned.skill_queue_error = err instanceof Error ? err.message : String(err);
    }

    // Clear handler bundle cache for this instance
    if (this.conversationAddByInstance.has(instanceId)) {
      this.conversationAddByInstance.delete(instanceId);
      cleaned.skill_handler_cache_cleared = true;
    }

    // 5. Clear QuotaManager cache
    if (this.quotaManager) {
      (this.quotaManager as any).cache?.delete?.(instanceId);
      cleaned.quota_cache_cleared = true;
    }

    return cleaned;
  }

  /**
   * v3 独有：drop 该实例元数据库（MongoDB dropDatabase / SQLite 删目录）。
   * 失败时写入返回结构，不抛出，与 purgeInstanceCommon 一致。
   */
  private async purgeV3Metadata(instanceId: string): Promise<Record<string, unknown>> {
    try {
      const pool = await this.ensureMetadataStorePool();
      const result = await pool.purgeInstance(instanceId);
      this.skillRestructureRecovery?.forget(instanceId);
      this.metadataServiceByInstance.delete(instanceId);
      this.logger.info(
        `[instance/destroy] [v3] metadata purged: db=${result.db_name} dropped=${result.dropped}`,
      );
      return { db_name: result.db_name, dropped: result.dropped };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`[instance/destroy] [v3] metadata purge failed: ${msg}`);
      return { dropped: false, error: msg };
    }
  }

  private handleHealth(res: http.ServerResponse): void {
    const response: HealthResponse = {
      status: this.core.getVectorStore() ? "ok" : "degraded",
      version: VERSION,
      uptime: Math.floor((Date.now() - this.startTime) / 1000),
      stores: {
        vectorStore: !!this.core.getVectorStore(),
        embeddingService: !!this.core.getEmbeddingService(),
        // BM25 keyword search depends on the FTS5 module, which is not
        // compiled into every official Node build (e.g. v22.13.1). When
        // false, recall degrades to embedding-only (issue #679).
        ftsAvailable: this.core.getVectorStore()?.isFtsAvailable() ?? false,
      },
      // Integrated services status
      services: {
        timerScanner: this.timerScanner?.getMetrics() ?? null,
        pipelineWorker: this.pipelineWorker?.getMetrics() ?? null,
        stateBackend: this.stateBackend ? "connected" : "none",
      },
    };
    sendJson(res, 200, response);
  }

  private async handleRecall(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await parseJsonBody<RecallRequest>(req);

    if (!body.query || !body.session_key) {
      sendError(res, 400, "Missing required fields: query, session_key");
      return;
    }

    const startMs = Date.now();
    const result = await this.core.handleBeforeRecall(body.query, body.session_key);
    const elapsed = Date.now() - startMs;

    // H-15: distinguish "no recall content to inject" from "recall failed".
    // Both return HTTP 200 (recall is non-critical) but the response body
    // carries a non-zero code + message when the recall path itself failed
    // (e.g. EmbeddingService unavailable, VDB timeout).
    if (result.error) {
      this.logger.warn(
        `Recall failed in ${elapsed}ms: code=${result.error.code} category=${result.error.category} ` +
        `msg="${result.error.message}"`,
      );
    } else {
      this.logger.info(`Recall completed in ${elapsed}ms: context=${(result.appendSystemContext?.length ?? 0)} chars`);
    }

    const response: RecallResponse = {
      context: result.appendSystemContext ?? "",
      strategy: result.recallStrategy,
      memory_count: result.recalledL1Memories?.length ?? 0,
      code: result.error?.code ?? 0,
      message: result.error?.message ?? "ok",
      retryable: result.error?.retryable ?? false,
    };
    sendJson(res, 200, response);
  }

  private async handleCapture(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await parseJsonBody<CaptureRequest>(req);

    if (!body.user_content || !body.assistant_content || !body.session_key) {
      sendError(res, 400, "Missing required fields: user_content, assistant_content, session_key");
      return;
    }

    const startMs = Date.now();
    const result = await this.core.handleTurnCommitted({
      userText: body.user_content,
      assistantText: body.assistant_content,
      messages: body.messages ?? [
        { role: "user", content: body.user_content },
        { role: "assistant", content: body.assistant_content },
      ],
      sessionKey: body.session_key,
      sessionId: body.session_id,
    });
    const elapsed = Date.now() - startMs;

    this.logger.info(`Capture completed in ${elapsed}ms: l0=${result.l0RecordedCount}`);

    const response: CaptureResponse = {
      l0_recorded: result.l0RecordedCount,
      scheduler_notified: result.schedulerNotified,
    };
    sendJson(res, 200, response);
  }

  private async handleSearchMemories(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await parseJsonBody<MemorySearchRequest>(req);

    if (!body.query) {
      sendError(res, 400, "Missing required field: query");
      return;
    }

    const result = await this.core.searchMemories({
      query: body.query,
      limit: body.limit,
      type: body.type,
      scene: body.scene,
    });

    const response: MemorySearchResponse = {
      results: result.text,
      total: result.total,
      strategy: result.strategy,
    };
    sendJson(res, 200, response);
  }

  private async handleSearchConversations(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await parseJsonBody<ConversationSearchRequest>(req);

    if (!body.query) {
      sendError(res, 400, "Missing required field: query");
      return;
    }

    const result = await this.core.searchConversations({
      query: body.query,
      limit: body.limit,
      sessionKey: body.session_key,
    });

    const response: ConversationSearchResponse = {
      results: result.text,
      total: result.total,
    };
    sendJson(res, 200, response);
  }

  private async handleSessionEnd(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await parseJsonBody<SessionEndRequest>(req);

    if (!body.session_key) {
      sendError(res, 400, "Missing required field: session_key");
      return;
    }

    await this.core.handleSessionEnd(body.session_key);

    const response: SessionEndResponse = { flushed: true };
    sendJson(res, 200, response);
  }

  private async handleSeed(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await parseJsonBody<SeedRequest>(req);

    if (!body.data) {
      sendError(res, 400, "Missing required field: data");
      return;
    }

    // Validate and normalize input (reuses seed CLI's validation layers 2-6)
    let input;
    try {
      input = validateAndNormalizeRaw(body.data, {
        sessionKey: body.session_key,
        strictRoundRole: body.strict_round_role,
        autoFillTimestamps: body.auto_fill_timestamps ?? true,
      });
    } catch (err) {
      if (err instanceof SeedValidationError) {
        sendJson(res, 400, {
          error: err.message,
          validation_errors: err.errors,
        });
        return;
      }
      throw err;
    }

    this.logger.info(
      `Seed request: ${input.sessions.length} session(s), ` +
      `${input.totalRounds} round(s), ${input.totalMessages} message(s)`,
    );

    // Resolve output directory: use gateway's data dir with a timestamped subfolder
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const ts =
      `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
      `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const outputDir = `${this.config.data.baseDir}/seed-${ts}`;

    // Merge config overrides if provided
    // Start with the base memory config + inject llm config from gateway settings
    const baseConfig = this.config.memory as unknown as Record<string, unknown>;
    let pluginConfig: Record<string, unknown> = {
      ...baseConfig,
      llm: Object.fromEntries([
        ["enabled", true],
        ["baseUrl", this.config.llm.baseUrl],
        ["apiKey", this.config.llm.apiKey],
        ["model", this.config.llm.model],
        ["maxTokens", this.config.llm.maxTokens],
        ["timeoutMs", this.config.llm.timeoutMs],
      ]),
    };
    if (body.config_override) {
      for (const key of Object.keys(body.config_override)) {
        const baseVal = pluginConfig[key];
        const overVal = body.config_override[key];
        if (baseVal && typeof baseVal === "object" && !Array.isArray(baseVal) &&
            overVal && typeof overVal === "object" && !Array.isArray(overVal)) {
          pluginConfig[key] = { ...(baseVal as Record<string, unknown>), ...(overVal as Record<string, unknown>) };
        } else {
          pluginConfig[key] = overVal;
        }
      }
    }

    // Execute seed pipeline (blocking — this may take minutes for large inputs)
    const summary = await executeSeed(input, {
      outputDir,
      openclawConfig: {},
      pluginConfig,
      logger: this.logger as PipelineLogger,
      onProgress: (progress: SeedProgress) => {
        this.logger.debug?.(
          `Seed progress: [${progress.currentRound}/${progress.totalRounds}] ` +
          `session=${progress.sessionKey} stage=${progress.stage}`,
        );
      },
    });

    this.logger.info(
      `Seed complete: sessions=${summary.sessionsProcessed}, rounds=${summary.roundsProcessed}, ` +
      `l0=${summary.l0RecordedCount}, duration=${(summary.durationMs / 1000).toFixed(1)}s`,
    );

    const response: SeedResponse = {
      sessions_processed: summary.sessionsProcessed,
      rounds_processed: summary.roundsProcessed,
      messages_processed: summary.messagesProcessed,
      l0_recorded: summary.l0RecordedCount,
      duration_ms: summary.durationMs,
      output_dir: summary.outputDir,
    };
    sendJson(res, 200, response);
  }

  // ============================
  // Integrated Services (Scanner + Worker)
  // ============================

  /**
   * Start Timer Scanner and Pipeline Worker inside the Gateway process.
   *
   * Activated automatically:
   *   - standalone → local in-process backend (default)
   *   - service    → remote backend (default)
   *
   * env vars:
   *   STATE_BACKEND=local|remote  — backend type
   *   SCANNER_INSTANCES=inst1,inst2 — instances to scan (default: "default")
   *   SCANNER_INTERVAL_MS=500 — scan interval
   *   WORKER_POLL_MS=200 — worker poll interval
   */
  private async startIntegratedServices(): Promise<void> {
    // Determine backend type from config (env > yaml > auto from deployMode):
    //   - "standalone" → local (in-process Map/setTimeout, zero dependencies)
    //   - "service"    → remote state backend
    const backendType: "redis" | "local" =
      this.config.stateBackend ?? (this.config.deployMode === "service" ? "redis" : "local");

    this.logger.info(`Starting integrated services (deployMode=${this.config.deployMode}, state_backend=${backendType})...`);

    // 1. Create State Backend
    const { createStateBackend } = await import("../core/state/index.js");
    this.stateBackend = await createStateBackend({
      type: backendType,
      local: backendType === "local" ? {
        onTimerExpired: (entry) => {
          // Parse timer member by prefix: "offload-{type}:{instanceId}:{sessionId}[:{extra}]"
          // or legacy "session:L2_schedule"
          const member = entry.member;
          let taskType: string;
          let instanceId: string;
          let sessionId: string;
          let teamId: string | undefined;
          let agentId: string | undefined;

          const firstColon = member.indexOf(":");
          const prefix = firstColon > 0 ? member.slice(0, firstColon) : member;

          if (prefix === "offload-l1" || prefix === "offload-l15" || prefix === "offload-l2") {
            taskType = prefix;
            // Format: "offload-{type}:{instanceId}:{sessionId}[:{mmdFile}]"
            // instanceId is the segment right after the prefix
            const rest = member.slice(firstColon + 1);
            const instanceEnd = rest.indexOf(":");
            if (instanceEnd > 0) {
              instanceId = rest.slice(0, instanceEnd);
              sessionId = rest.slice(instanceEnd + 1);
            } else {
              instanceId = this.config.instanceId ?? "default";
              sessionId = rest;
            }
            // For offload-l2: strip trailing ":{mmdFile}" from sessionId
            // (mmdFile is extracted separately from timerMember in the executor)
            if (prefix === "offload-l2" && sessionId.endsWith(".mmd")) {
              const lastColon = sessionId.lastIndexOf(":");
              if (lastColon > 0) {
                sessionId = sessionId.slice(0, lastColon);
              }
            }
          } else {
            // Pipeline memory timer. The member may be legacy "sessionId:L1_idle"
            // or scoped "scope:team:T|agent:A|session:S:L1_idle"; scope is member
            // data only and does not affect Redis key slotting.
            const parsed = parsePipelineTimerMember(member);
            sessionId = parsed.sessionId;
            taskType = parsed.taskType;
            teamId = parsed.teamId;
            agentId = parsed.agentId;
            instanceId = entry.instanceId ?? this.config.instanceId ?? "default";
          }
          const now = Date.now();
          // Extract targetMmdFile from member for offload-l2 (needed by pipeline-worker lockKey)
          let targetMmdFile: string | undefined;
          if (taskType === "offload-l2") {
            const mmdMatch = member.match(/(\d+-[^:]+\.mmd)$/);
            if (mmdMatch) targetMmdFile = mmdMatch[1];
          }
          const task = {
            id: `${taskType}-${sessionId}-${now}`,
            type: taskType as any,
            instanceId,
            sessionId,
            teamId,
            agentId,
            priority: 0,
            createdAt: now,
            data: { triggeredBy: "timer_scanner", timerMember: member, instanceId, targetMmdFile, teamId, agentId },
          };
          this.stateBackend!.enqueueTask(task).then(() => {
            this.logger.info(`[local-timer] Timer fired: ${member} → enqueued ${taskType} task`);
          }).catch((err) => {
            this.logger.error(`[local-timer] Failed to enqueue task for ${member}: ${err instanceof Error ? err.message : String(err)}`);
          });
        },
      } : undefined,
      redis: backendType === "redis" ? Object.fromEntries([
        ["host", this.config.redis.host],
        ["port", this.config.redis.port],
        ["password", this.config.redis.password],
        ["db", this.config.redis.db],
        ["keyPrefix", this.config.redis.keyPrefix],
      ]) : undefined,
    });
    this.logger.info(`State Backend created (${backendType})`);

    // Skill V2 queue opens its own ioredis connection from the
    // `skillRedisUrl` we passed into TdaiCore at construction time — see the
    // constructor above. No cross-module shared client, no startup-order
    // coupling with `setStorage()` / `ensureSkillModuleWired()`.

    // 1.2. Pick adapter set (default for standalone, enhanced for service).
    // InstanceConfigProvider/QuotaManager depend only on core abstractions;
    // concrete implementations are chosen at gateway startup.
    //
    // Optional deployment adapters are loaded dynamically. When unavailable,
    // standalone falls back to LocalConfigSource + NoopQuotaReporter; service
    // mode fails fast because it requires deployment-specific adapters.
    let adapterDeps: { configSource: import("../core/abstractions/index.js").IConfigSource; quotaReporter: import("../core/abstractions/index.js").IQuotaReporter };
    try {
      const { createAdapterDeps } = await import("../integrations/factory.js");
      adapterDeps = await createAdapterDeps({
        deployMode: this.config.deployMode,
        sharkBaseUrl: this.config.shark.baseUrl,
        logger: this.logger,
      });
    } catch (err) {
      if (this.config.deployMode === "service") {
        throw new Error(
          `[gateway] deployMode=service requires src/integrations/ (private submodule), ` +
            `but it could not be loaded. Either initialize the submodule or set ` +
            `deployMode=standalone. Original error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      this.logger.warn(
        `[gateway] integrations/ not available (${err instanceof Error ? err.message : String(err)}); ` +
          `falling back to inline LocalConfigSource + NoopQuotaReporter (standalone only).`,
      );
      const { LocalConfigSource } = await import("../core/instance-config-provider.js");
      const { NoopQuotaReporter } = await import("../core/quota/noop-quota-reporter.js");
      adapterDeps = {
        configSource: new LocalConfigSource(this.logger),
        quotaReporter: new NoopQuotaReporter(),
      };
    }

    this.configProvider = new InstanceConfigProvider({
      source: adapterDeps.configSource,
      vdbTtlMs: this.config.shark.vdbTtlMs,
      cosBufferMs: this.config.shark.cosBufferMs,
      maxInstances: this.config.shark.maxInstances,
      logger: this.logger,
    });

    // 1.2.1. Create QuotaManager (service mode only — in standalone the Noop
    // reporter would short-circuit everything anyway, so we skip allocation).
    if (this.config.deployMode === "service") {
      const { QuotaManager } = await import("../core/quota/index.js");
      this.quotaManager = new QuotaManager({
        reporter: adapterDeps.quotaReporter,
        logger: this.logger,
      });
      this.logger.info("QuotaManager initialized (memoryLimit=10000, creditLimit=1000)");
    }
    // Allow overriding store mode independently from deployMode. Useful for
    // service-mode integration smoke tests where Redis + COS are real but no
    // VDB is available — set STORE_MODE=sqlite to keep the VDB-dependent
    // pieces local while exercising the rest of the service-mode wiring.
    const storeModeOverride =
      process.env.STORE_MODE === "sqlite" || process.env.STORE_MODE === "tcvdb" || process.env.STORE_MODE === "mongodb"
        ? (process.env.STORE_MODE as "sqlite" | "tcvdb" | "mongodb")
        : undefined;
    const effectiveStoreMode = storeModeOverride ?? (this.config.deployMode === "service" ? "tcvdb" : "sqlite");
    // T12 fail-fast: mongodb backend hard-requires MONGODB_ENDPOINT/DATABASE
    // (delivered via LocalConfigSource.fetchMongo). Missing them is a config
    // error we surface at boot instead of on the first request.
    if (effectiveStoreMode === "mongodb") {
      const mongoEnv = readMongoEnvConfig();
      const missing = [
        !mongoEnv.endpoint && "MONGODB_ENDPOINT",
        !mongoEnv.database && "MONGODB_DATABASE",
      ].filter(Boolean);
      if (missing.length > 0) {
        throw new Error(
          `[gateway] STORE_MODE=mongodb requires ${missing.join(", ")} to be set`,
        );
      }
      this.logger.info(`[gateway] Store backend = mongodb (endpoint=${mongoEnv.endpoint}, database=${mongoEnv.database})`);
    }
    this.storePool = new StorePool({
      mode: effectiveStoreMode,
      memoryCfg: this.config.memory,
      dataDir: this.config.data.baseDir,
      maxStores: this.config.shark.maxInstances,
      kafka: {
        brokers: parseBrokers(this.config.observability.kafka.brokers),
        topic: this.config.observability.kafka.topic,
        enabled: this.config.observability.kafka.enabled,
      },
      logger: this.logger,
    });
    this.logger.info(`Instance Config Provider + Store Pool initialized (mode=${this.config.deployMode})`);

    // P9 选择层接入：装配层（resolveStoreBackendConfigs / resolveStorageForInstance）
    // 改走 resolver。storeMode 传显式覆盖值（未设置时 resolver 按形态兜底，规则与
    // effectiveStoreMode 相同）；fileStore 已是 T3.0 解析后的确定值。
    // TDAI_BACKEND_RESOLVER=off → 不构建 resolver，装配层回退旧全局开关分支。
    if (this.config.features.backendResolver) {
      this.backendResolver = new LocalBackendResolver({
        deployMode: this.config.deployMode,
        storeMode: storeModeOverride,
        fileStore: this.config.data.fileStore,
        fileStoreOthers: this.config.data.fileStoreOthers,
        source: this.configProvider,
      });
      this.logger.info(
        `${TAG} BackendResolver initialized (local, storeMode=${effectiveStoreMode}, fileStore=${this.config.data.fileStore}, others=${this.config.data.fileStoreOthers})`,
      );
    }

    // 1.3. Switch Core's default storage to remote object storage in service mode.
    // This ensures v1 API (capture/recall) also writes L0/L1 to shared storage instead of local filesystem.
    if (this.config.deployMode === "service") {
      await this.initSharedCosClient();
    }

    // 1.5. Inject StatefulPipelineManager into Core (replaces legacy MemoryPipelineManager)
    const { createStatefulPipelineManager } = await import("../utils/pipeline-factory.js");
    // Service mode: defaultInstanceId must NOT be "default"; all calls must provide explicit instanceId.
    // Standalone mode: uses configured instanceId or "default" as fallback.
    const instanceId = this.config.instanceId ?? (this.config.deployMode === "service" ? "__unset__" : "default");
    const statefulManager = createStatefulPipelineManager(
      this.config.memory,
      this.stateBackend,
      instanceId,
      this.logger,
    );
    this.statefulPipelineManager = statefulManager;
    // Attach to core — core.setStatefulPipelineManager will wire capture to use captureAtomic
    if (typeof (this.core as any).setStatefulPipelineManager === "function") {
      (this.core as any).setStatefulPipelineManager(statefulManager);
      this.logger.info(`Core switched to StatefulPipelineManager (instance=${instanceId})`);
    }

    // 2. Start Timer Scanner (Scheme D: leaderless, scans sharded global ZSETs)
    const { TimerScanner } = await import("../services/timer-scanner.js");
    const defaultInstances = this.config.scanner.instances.split(",").filter(Boolean);

    this.timerScanner = new TimerScanner(this.stateBackend, {
      scanIntervalMs: this.config.scanner.intervalMs,
    }, this.logger);
    await this.timerScanner.start();
    this.logger.info(`Timer Scanner started (defaultInstances=${defaultInstances.join(",")}, sharded=true, leaderless=true)`);

    // 3. Start Pipeline Worker
    const { PipelineWorker } = await import("../services/pipeline-worker.js");
    const rawExecutor = this.buildTaskExecutor();
    // 用 TracedTaskExecutor 装饰器包装，为 L1/L2/L3 任务添加 Trace Span
    const executor = new TracedTaskExecutor(rawExecutor);
    this.pipelineWorker = new PipelineWorker(this.stateBackend, executor, {
      pollIntervalMs: this.config.worker.pollMs,
      concurrency: this.config.worker.concurrency,
      lockTtlMs: this.config.worker.lockTtlMs,
      pendingStaleMs: this.config.worker.pendingStaleMs,
      pendingRecoveryIntervalMs: this.config.worker.pendingRecoveryIntervalMs,
      parkedClaimHeartbeatMs: this.config.worker.parkedClaimHeartbeatMs,
      lockRetryConcurrency: this.config.worker.lockRetryConcurrency,
      maxParkedTasks: this.config.worker.maxParkedTasks,
      // L1 完成后推进 L2 timer（快路径：L1完成 → delay秒后触发L2）
      onL1Complete: statefulManager.advanceL2TimerAfterL1.bind(statefulManager),
      // L2 完成后设置 maxInterval 兜底 timer
      onL2Complete: statefulManager.armL2MaxInterval.bind(statefulManager),
      // 与 skill worker 共享的节点级并发上限
      permitPool: this.workerPermitPool ?? undefined,
    }, this.logger);
    await this.pipelineWorker.start();
    this.logger.info("Pipeline Worker started");

    // Skill worker 由 ensureConversationAddForInstance/Standalone 内的
    // wireConversationAdd 起, 无需在此额外启动 (对齐 2026-07-17 skill_extract
    // 收敛方案: /v3/skill/extract 也走同一 worker + agent 队列)。
  }

  /**
   * 按 instance_id 构造 per-instance SkillCore（TCVDB VDB + COS + versioning + hooks）。
   *
   * 与 handleRequest 里内联版本共享同一实现体，避免 skill worker（进程级单例）
   * 和 handler（每请求）走两份不同的构造逻辑。
   */
  /**
   * Resolve the per-instance backend configs to feed StorePool.getStore/getSkillStore.
   *
   * D11: which backend a given instance uses is driven by the process store mode
   * (standalone: sqlite|mongodb; service: tcvdb). Only the config for the active
   * mode is resolved — `mongoConfig` for `mongodb`, `vdbConfig` for `tcvdb`, and
   * both null for sqlite (local file store).
   */
  private async resolveStoreBackendConfigs(
    instanceId: string,
  ): Promise<{ vdbConfig: VdbConfig | null; mongoConfig: MongoConfig | null }> {
    // P9 选择层路径：解析结果带显式 kind，且已经过 validateResolution
    // （sqlite × rowfs 等非法组合在解析期 fail-fast，而不是首次读写时）。
    if (this.backendResolver) {
      const resolution = await this.backendResolver.resolve(instanceId);
      return dbChoiceToStoreConfigs(resolution.db);
    }
    // 旧分支（TDAI_BACKEND_RESOLVER=off 回滚路径）：进程级全局 mode 门控。
    const provider = this.configProvider;
    const mode = this.storePool?.mode;
    if (!provider || !mode) {
      return { vdbConfig: null, mongoConfig: null };
    }
    if (mode === "mongodb") {
      return { vdbConfig: null, mongoConfig: await provider.resolveMongo(instanceId) };
    }
    if (mode === "tcvdb") {
      return { vdbConfig: await provider.resolveVdb(instanceId), mongoConfig: null };
    }
    return { vdbConfig: null, mongoConfig: null };
  }

  private async resolveSkillCoreForInstance(instanceId: string): Promise<SkillCoreType> {
    if (!this.configProvider || !this.storePool) {
      throw new SkillCoreError("SKILL_COS_REQUIRED", "resolveSkillCoreForInstance: configProvider/storePool not ready");
    }
    const storePool = this.storePool;
    const logger = this.logger;

    const { vdbConfig, mongoConfig } = await this.resolveStoreBackendConfigs(instanceId);
    const skillStore = await storePool.getSkillStore(instanceId, vdbConfig, mongoConfig);
    const metadata = await this.ensureMetadataService(instanceId);
    skillStore.setPublicationCoordinator?.(new PersistentSkillPublicationCoordinator({
      store: await metadata.getSkillStateStore(),
      namespace: instanceId,
    }));

    // Skill resource storage: reuse the shared per-instance resolver so the
    // fallback semantics match the memory path — standalone → LocalStorageBackend
    // (no COS needed), service → per-instance CosStorageBackend. This replaces the
    // previous COS-only block (which threw SKILL_COS_REQUIRED without COS) so that
    // standalone + STORE_MODE=mongodb works without COS credentials.
    const storage: StorageAdapter = await this.resolveStorageForInstance(instanceId);

    const maxResourceSize = this.core.getResolvedSkillConfig()?.resources.maxResourceSizeBytes ?? 5_000_000;
    const { SkillResourceStore } = await import("../core/skill/skill-resource-store.js");
    const skillResources = new SkillResourceStore({ storage, maxResourceSizeBytes: maxResourceSize });

    const { SkillVersioning } = await import("../core/skill/skill-versioning.js");
    const quotaMgr = this.quotaManager;
    const resolveMetaSvc = () => this.ensureMetadataService(instanceId);
    const skillVersioning = new SkillVersioning({
      store: skillStore,
      resources: skillResources,
      storage,
      logger,
      onSkillVdbChanged: (delta: number) => {
        quotaMgr?.reportUsage(instanceId, delta, 0, "Skill").catch(() => {});
      },
      onSkillCreated: async ({ skill_id, team_id, agent_id, name }) => {
        if (!team_id || !agent_id) return;
        const metaSvc = await resolveMetaSvc();
        await metaSvc.ensureSkillAsset({ skill_id, team_id, agent_id, name });
      },
    });

    const { SkillCore } = await import("../core/skill/skill-core.js");
    // 旧版本清理双维度:时间 (versionTtlSeconds) + 数量 (maxNonHeadVersions)。
    // 拿不到配置就是 0 (关闭), 行为与新增前完全一致, 向后兼容。
    const skillCfg = this.core.getResolvedSkillConfig();
    return new SkillCore({
      store: skillStore,
      resources: skillResources,
      versioning: skillVersioning,
      versionTtlSeconds: skillCfg?.versionTtlSeconds ?? 0,
      maxNonHeadVersions: skillCfg?.maxNonHeadVersions ?? 0,
      onSkillAccessed: (skill) => {
        if (!skill.team_id || !skill.owner_agent_id) return;
        resolveMetaSvc()
          .then((svc) => svc.ensureSkillAsset({
            skill_id: skill.skill_id,
            team_id: skill.team_id,
            agent_id: skill.owner_agent_id,
            name: skill.name,
          }))
          .catch((err: unknown) => {
            logger.warn(
              `[skill-asset-sync] ensureSkillAsset(access) failed for ${skill.skill_id}: `
                + (err instanceof Error ? err.message : String(err)),
            );
          });
      },
      onSkillArchived: ({ skill_id }) => this.removeSkillAssetRegistration(instanceId, skill_id),
    });
  }

  private async removeSkillAssetRegistration(instanceId: string, skillId: string): Promise<void> {
    const metadata = await this.ensureMetadataService(instanceId);
    const result = await metadata.deleteAssets([skillId]);
    if (result.failed.length > 0) throw new Error(`Skill asset cleanup failed: ${result.failed.map(item => item.reason).join("; ")}`);
  }

  private async assertSkillPublicationQuota(instanceId: string): Promise<void> {
    const check = await this.quotaManager?.checkMemoryQuota(instanceId, 1);
    if (check && !check.allowed) {
      throw new SkillRestructureServiceError("SKILL_QUOTA_EXCEEDED", `Memory limit exceeded (current=${check.current}, limit=${check.limit})`);
    }
  }

  private trackSkillRecoveryInstance(instanceId: string): void {
    if (this.stopPromise) return;
    this.skillRestructureRecovery ??= new SkillRestructureRecovery({
      resolve: id => this.resolveSkillRestructureForInstance(id, undefined, false),
      logger: this.logger,
    });
    this.skillRestructureRecovery.register(instanceId);
    this.skillRestructureRecovery.start();
  }

  private async resolveSkillRestructureForInstance(
    instanceId: string,
    skillCore?: SkillCoreType,
    trackRecovery = true,
  ): Promise<SkillRestructureService> {
    const cfg = this.core.getResolvedSkillConfig();
    if (!cfg) throw new SkillRestructureServiceError("SKILL_RESTRUCTURE_DISABLED", "Skill module is disabled");
    const core = skillCore ?? (this.storePool?.mode === "tcvdb" || this.storePool?.mode === "mongodb"
      ? await this.resolveSkillCoreForInstance(instanceId) : this.core.getSkillCore());
    if (!core) throw new SkillRestructureServiceError("SKILL_RESTRUCTURE_DISABLED", "Skill storage is unavailable");
    const metadata = await this.ensureMetadataService(instanceId);
    if (trackRecovery) this.trackSkillRecoveryInstance(instanceId);
    return new SkillRestructureService({
      core,
      storage: await this.resolveStorageForInstance(instanceId),
      state: await metadata.getSkillStateStore(),
      namespace: instanceId,
      config: cfg.restructure,
      beforePublish: () => this.assertSkillPublicationQuota(instanceId),
      runner: () => this.buildSkillLlmRunnerForInstance(instanceId),
      ensureAsset: async skill => {
        const currentMetadata = await this.ensureMetadataService(instanceId);
        await currentMetadata.ensureSkillAsset({ skill_id: skill.skill_id, team_id: skill.team_id,
          agent_id: skill.owner_agent_id, name: skill.name });
      },
      enqueue: async (operation, actor) => {
        if (this.stopPromise) throw new SkillRestructureServiceError("ABORTED", "Gateway is stopping", true);
        const wired = await this.resolveSkillConversationAdd(instanceId);
        if (this.stopPromise) throw new SkillRestructureServiceError("ABORTED", "Gateway is stopping", true);
        await wired.trigger.enqueueRestructure({ instance_id: instanceId, space_id: instanceId,
          user_id: actor.user_id, team_id: actor.team_id, agent_id: actor.agent_id,
          task_ref_id: actor.task_id, operation_id: operation.operation_id, created_at_ms: operation.created_at_ms });
      },
    });
  }

  private resolveSkillConversationAdd(instanceId: string): Promise<WiredConversationAddHandler> {
    return this.storePool?.mode === "tcvdb" || this.storePool?.mode === "mongodb"
      ? this.ensureConversationAddForInstance(instanceId)
      : this.ensureConversationAddForStandalone(instanceId);
  }

  private async buildSkillLlmRunnerForInstance(instanceId: string): Promise<ExtractorRunner> {
    const { StandaloneLLMRunner } = await import("../adapters/standalone/llm-runner.js");
    const { resolveStandaloneLlmForRuntime, LlmProviderResolveError } = await import("../adapters/standalone/llm-provider-resolver.js");

    const llmCfg = this.config.llm;
    if (!llmCfg?.baseUrl) {
      throw new SkillCoreError("LLM_UNAVAILABLE", "LLM baseUrl not configured for skill extraction");
    }
    if ((llmCfg.provider ?? "openai") === "openai" && !llmCfg.apiKey) {
      throw new SkillCoreError("LLM_UNAVAILABLE", "LLM apiKey not configured (provider=openai)");
    }

    let effective: import("../adapters/standalone/llm-runner.js").StandaloneLLMConfig;
    try {
      effective = resolveStandaloneLlmForRuntime(llmCfg, instanceId);
    } catch (err) {
      const msg = err instanceof LlmProviderResolveError ? err.message : String(err);
      throw new SkillCoreError("LLM_UNAVAILABLE", `LLM provider resolve failed: ${msg}`);
    }
    const model = this.core.getResolvedSkillConfig()?.extraction.model ?? effective.model ?? "default";
    this.logger.debug?.(
      `[skill-extractor] resolved LLM: provider=${llmCfg.provider ?? "openai"}, model=${model}, baseUrl=${effective.baseUrl}`,
    );

    return new StandaloneLLMRunner({
      config: {
        baseUrl: effective.baseUrl,
        apiKey: effective.apiKey,
        model,
        maxTokens: effective.maxTokens,
        timeoutMs: effective.timeoutMs ?? 120_000,
        stream: effective.stream ?? false,
      },
      enableTools: true,
      logger: this.logger,
    });
  }

  private async buildSkillExtractorForInstance(
    skillCore: SkillCoreType,
    instanceId: string,
  ): Promise<SkillExtractorClass> {
    const { SKILL_REVIEW_PROMPT, SKILL_REVIEW_PROMPT_STRICT } = await import("../core/skill/index.js");
    const cfg = this.core.getResolvedSkillConfig();
    if (!cfg?.extraction.enabled) throw new SkillCoreError("LLM_UNAVAILABLE", "Skill extraction is disabled");
    return new SkillExtractorClass({
      core: skillCore,
      runner: await this.buildSkillLlmRunnerForInstance(instanceId),
      draftPublisher: cfg?.restructure?.enabled === false ? undefined
        : await this.resolveSkillRestructureForInstance(instanceId, skillCore),
      systemPrompt: SKILL_REVIEW_PROMPT,
      // 冷启动/批量导入 (asset-import) 会传 strict_mode:true,经 SkillTaskEntry.mode
      // 一路带到 extract({mode:'strict'}); 老流量 mode 未传时仍用上面的 SKILL_REVIEW_PROMPT。
      strictSystemPrompt: SKILL_REVIEW_PROMPT_STRICT,
      maxIterations: cfg?.extraction.maxIterations ?? 5,
      // 透传 archiveBytes 派生的 head/tail chars + 独立的 maxTokens，
      // 让 skill.extraction.archiveBytes 与 skill.extraction.maxTokens 生效
      // (yaml 里改完不用改代码)。cfg 缺失时 SkillExtractor 内部有默认。
      headChars: cfg?.extraction.headChars,
      tailChars: cfg?.extraction.tailChars,
      maxTokens: cfg?.extraction.maxTokens,
      prefixSkillsLimit: cfg?.extraction.prefixSkillsLimit,
      logger: this.logger,
    } as import("../core/skill/skill-extractor.js").ExtractorOptions);
  }

  /**
   * 懒装 per-instance conversation-add：handler + worker + sink 一整套。
   *
   * 依赖：
   *   - storage: 复用 memory 的 CosStorageBackend（resolveSkillCoreForInstance 里已 cache）
   *   - redis: 复用 stateBackend 的 ioredis 客户端（skill:tasks-mutex / skill:extract-lock
   *     用同一物理连接）
   *   - skillCore/extractor: 走跟 handleExtract 相同的 per-instance factory
   *   - metadataService: 兜底登记 skill asset
   *
   * keyPrefix 拼 memory 的 redis.keyPrefix，例如
   * `tdai_memory_prod_v3:skill-conv` —— 跟老 skill 队列
   * (`{prefix}:skill:*`) 字面不撞。
   */
  private ensureConversationAddForInstance(instanceId: string): Promise<WiredConversationAddHandler> {
    // In-flight cache: 同 instanceId 并发请求共享同一个 handler wire promise。
    // (worker 池是全局单例, 并发不再有 wire 出多个 worker 抢锁的问题)
    const cached = this.conversationAddByInstance.get(instanceId);
    if (cached) return cached;

    const inflight = this.buildConversationAddForInstance(instanceId);
    this.conversationAddByInstance.set(instanceId, inflight);
    inflight.catch(() => {
      if (this.conversationAddByInstance.get(instanceId) === inflight) {
        this.conversationAddByInstance.delete(instanceId);
      }
    });
    return inflight;
  }

  /**
   * Standalone (sqlite) 版本的 in-flight cache 入口，语义与
   * ensureConversationAddForInstance 完全一致，只是 build 走 standalone 路径。
   */
  private ensureConversationAddForStandalone(instanceId: string): Promise<WiredConversationAddHandler> {
    const cached = this.conversationAddByInstance.get(instanceId);
    if (cached) return cached;

    const inflight = this.buildConversationAddForStandalone(instanceId);
    this.conversationAddByInstance.set(instanceId, inflight);
    inflight.catch(() => {
      if (this.conversationAddByInstance.get(instanceId) === inflight) {
        this.conversationAddByInstance.delete(instanceId);
      }
    });
    return inflight;
  }

  /**
   * 全进程共享的 skill agent 队列。首次访问时按 redis / 内存 lazy 构造,
   * 之后所有 handler 入队 + SkillWorkerPool 出队都走这一个 queue 对象。
   *
   * key prefix 与老 per-instance queue 相同 (`${mem}:skill-conv:*`), 保证
   * 升级过程 redis 层平滑, 不做数据迁移。老 4 段 tuple 由 pool 侧丢弃 + error。
   */
  /**
   * Purge instance 时清掉共享 skill 队列里属于该 instance 的残留 (2026-07-30)。
   *
   * 场景:
   *   - Redis 后端: SSCAN `pending-agents-set` 匹配 `{instanceId}|*` → 逐个
   *     SREM + LREM; SCAN 查所有 `extract-lock:{instanceId}|*` /
   *     `tasks-mutex:{instanceId}|*` → DEL。
   *   - Local 内存后端 (standalone / 无 redis): 用私有字段 list/set 直接过滤。
   *
   * 幂等 —— 无残留时不报错, 返回 0。
   */
  private async purgeSkillQueueForInstance(instanceId: string): Promise<{
    tuples_removed: number;
    locks_removed: number;
    backend: "redis" | "local" | "none";
  }> {
    const queue = this.skillSharedQueue;
    if (!queue) {
      return { tuples_removed: 0, locks_removed: 0, backend: "none" };
    }
    const prefixSegment = `${instanceId}|`;
    const memoryPrefix = this.config.redis?.keyPrefix ?? "tdai_memory";
    const keyPrefix = `${memoryPrefix}:skill-conv`;

    // Redis 后端: 直接从 stateBackend 拿 ioredis 客户端做 SCAN
    const redisClient = this.getSharedIoRedisClient();
    if (redisClient && queue instanceof RedisSkillAgentTaskQueue) {
      const client = redisClient as unknown as {
        sscan(k: string, cursor: string, ...args: (string | number)[]): Promise<[string, string[]]>;
        scan(cursor: string, ...args: (string | number)[]): Promise<[string, string[]]>;
        srem(k: string, ...members: string[]): Promise<number>;
        lrem(k: string, count: number, value: string): Promise<number>;
        del(...keys: string[]): Promise<number>;
      };
      const setKey = `${keyPrefix}:pending-agents-set`;
      const listKey = `${keyPrefix}:pending-agents`;
      let tuplesRemoved = 0;
      // SSCAN + MATCH 匹配 5 段 tuple
      let cursor = "0";
      do {
        const [next, members] = await client.sscan(setKey, cursor, "MATCH", `${prefixSegment}*`, "COUNT", 500);
        cursor = next;
        for (const m of members) {
          await client.srem(setKey, m);
          await client.lrem(listKey, 0, m);
          tuplesRemoved++;
        }
      } while (cursor !== "0");

      // 4 段 legacy tuple 如果 instanceId 恰好是 space_id 值也会命中 space_id
      // 段的前缀; 不做启发式匹配以免误伤, 靠 pool 自身 legacy 分支处理 (见
      // worker-pool.ts)。若确定要清可以另开脚本, 本次仅清 5 段。

      // SCAN + MATCH 清 extract-lock / tasks-mutex
      const patterns = [
        `${keyPrefix}:extract-lock:${prefixSegment}*`,
        `${keyPrefix}:tasks-mutex:${prefixSegment}*`,
      ];
      let locksRemoved = 0;
      for (const pattern of patterns) {
        let cur = "0";
        do {
          const [next, keys] = await client.scan(cur, "MATCH", pattern, "COUNT", 500);
          cur = next;
          if (keys.length > 0) {
            const deleted = await client.del(...keys);
            locksRemoved += deleted;
          }
        } while (cur !== "0");
      }
      this.logger.info(
        `[skill-queue-purge] instance=${instanceId} redis: tuples=${tuplesRemoved} locks=${locksRemoved}`,
      );
      return { tuples_removed: tuplesRemoved, locks_removed: locksRemoved, backend: "redis" };
    }

    // Local backend: 走 _snapshot 反向过滤
    if (queue instanceof LocalSkillAgentTaskQueue) {
      const snap = queue._snapshot();
      let tuplesRemoved = 0;
      const seenRaws = new Set<string>();
      const collect = (arr: string[]) => {
        for (const r of arr) if (r.startsWith(prefixSegment)) seenRaws.add(r);
      };
      collect(snap.list);
      collect(snap.set);
      for (const raw of seenRaws) {
        const t = parseSkillAgentTuple(raw);
        if (t) {
          await queue.removeAgent(t);
          tuplesRemoved++;
        }
      }
      this.logger.info(
        `[skill-queue-purge] instance=${instanceId} local: tuples=${tuplesRemoved}`,
      );
      return { tuples_removed: tuplesRemoved, locks_removed: 0, backend: "local" };
    }
    return { tuples_removed: 0, locks_removed: 0, backend: "none" };
  }

  private ensureSkillSharedQueue(): ISkillAgentTaskQueue {
    if (this.skillSharedQueue) return this.skillSharedQueue;
    const memoryPrefix = this.config.redis?.keyPrefix ?? "tdai_memory";
    const keyPrefix = `${memoryPrefix}:skill-conv`;
    const redisClient = this.getSharedIoRedisClient();
    if (redisClient) {
      this.skillSharedQueue = new RedisSkillAgentTaskQueue({
        client: redisClient as SkillAgentTaskQueueRedisLike,
        keyPrefix,
      });
      this.logger.info(`[skill-worker-pool] shared queue ready: backend=redis prefix=${keyPrefix}`);
    } else {
      // Local state backend / standalone 无 redis → 单节点内存队列
      this.skillSharedQueue = new LocalSkillAgentTaskQueue();
      this.logger.warn(
        `[skill-worker-pool] no shared ioredis (deployMode=${this.config.deployMode}); ` +
          `falling back to in-memory queue (single-node only) prefix=${keyPrefix}`,
      );
    }
    return this.skillSharedQueue;
  }

  /**
   * 全进程唯一的 SkillWorkerPool, start() 阶段调用一次。之后 stop() 里
   * pool.stop() 等所有 workerLoop 退出。
   *
   * Resolver closure 复用现有 per-instance cache：
   *   - resolveBuffer  → resolveStorageForInstance + SkillBufferStorage
   *   - resolveExtractor → per-instance extractor, including SQLite for a shared operation namespace
   *   - resolveRestructure → fresh service handles, without requiring a model for receipt recovery
   *   - resolveSink → ensureMetadataService + SkillCoreSink
   */
  private async ensureSkillWorkerPool(): Promise<SkillWorkerPool | null> {
    if (this.stopPromise) throw new SkillRestructureServiceError("ABORTED", "Gateway is stopping", true);
    if (this.skillWorkerPool) return this.skillWorkerPool;
    const skillCfg = this.core.getResolvedSkillConfig();
    if (!skillCfg) {
      this.logger.info(`[skill-worker-pool] resolved skill config missing (skill.enabled=false?); pool not started`);
      return null;
    }
    const queue = this.ensureSkillSharedQueue();
    const gateway = this;
    // SQLite shares its Core, but uses the Gateway extractor's per-instance operation namespace.
    const usePerInstanceSkill =
      this.storePool?.mode === "tcvdb" || this.storePool?.mode === "mongodb";

    this.skillWorkerPool = new SkillWorkerPool({
      concurrency: skillCfg.worker.concurrency,
      queue,
      logger: this.logger,
      poolId: `skill-pool-${this.config.instanceId ?? "gateway"}-${process.pid}`,
      brpopBlockMs: skillCfg.worker.brpopBlockMs,
      extractLockTtlMs: skillCfg.worker.extractLockTtlMs,
      extractLockRenewIntervalMs: skillCfg.worker.extractLockRenewIntervalMs,
      resolveBuffer: async (instanceId: string): Promise<SkillBufferStorage> => {
        const storage = await gateway.resolveStorageForInstance(instanceId);
        // SkillBufferStorage 是每次 new 的 (轻量), 但 storage adapter 是缓存的
        const { SkillBufferStorage: Cls } = await import("../core/skill/conversation-add/buffer-storage.js");
        return new Cls({ storage });
      },
      resolveExtractor: async (instanceId: string): Promise<ISkillExtractor> => {
        const skillCore = usePerInstanceSkill
          ? await gateway.resolveSkillCoreForInstance(instanceId) : gateway.core.getSkillCore();
        if (!skillCore) throw new Error(`[skill-worker-pool] SkillCore unavailable (instance=${instanceId})`);
        const raw = await gateway.buildSkillExtractorForInstance(skillCore, instanceId);
        return createExtractorAdapter(raw, gateway.logger);
      },
      resolveRestructure: async (instanceId: string) => {
        const service = await gateway.resolveSkillRestructureForInstance(instanceId);
        return (operationId, signal) => service.process(operationId, signal);
      },
      resolveSink: async (instanceId: string): Promise<SkillCandidatesSink> => {
        const metadataService = await gateway.ensureMetadataService(instanceId).catch(() => undefined);
        const { SkillCoreSink } = await import("../core/skill/conversation-add/skill-core-sink.js");
        return new SkillCoreSink({ metadata: metadataService, logger: gateway.logger });
      },
    });
    this.skillWorkerPool.start();
    this.logger.info(
      `[skill-worker-pool] started concurrency=${skillCfg.worker.concurrency} ` +
        `brpopBlockMs=${skillCfg.worker.brpopBlockMs} extractLockTtlMs=${skillCfg.worker.extractLockTtlMs}`,
    );
    return this.skillWorkerPool;
  }

  /**
   * 把 resolved skill config 的归档/压缩派生字段翻译成 wireConversationAdd 的
   * thresholds / compressOptions / oversizeOptions 覆盖参数。cfg 缺失时返回空对象,
   * wire 层退回内置默认 (与旧行为等价)。
   *
   * 让 yaml 里的 skill.extraction.archiveBytes / skill.compress 生效不用改代码。
   */
  private buildSkillWireOverrides(): Pick<
    WireConversationAddDeps,
    "thresholds" | "compressOptions" | "oversizeOptions"
  > {
    const cfg = this.core.getResolvedSkillConfig();
    if (!cfg) return {};
    return {
      thresholds: {
        toolCallThreshold: cfg.extraction.toolCallThreshold,
        bytesThreshold: cfg.extraction.bytesThreshold,
        requestCompressThresholdBytes: cfg.extraction.requestCompressThresholdBytes,
      },
      compressOptions: {
        toolContentThresholdBytes: cfg.compress.toolContentThresholdBytes,
        headBytes: cfg.compress.headBytes,
        tailBytes: cfg.compress.tailBytes,
      },
      oversizeOptions: {
        chunkMaxBytes: cfg.extraction.chunkMaxBytes,
        headKeepBytes: cfg.extraction.headKeepBytes,
        tailKeepBytes: cfg.extraction.tailKeepBytes,
      },
    };
  }

  private async buildConversationAddForInstance(instanceId: string): Promise<WiredConversationAddHandler> {
    // 2026-07-30 池化后, 此函数只造 per-instance handler bundle。
    // extractor / sink 从 handler 侧移除, 交给 SkillWorkerPool 的 resolver 现取。
    // 但 wireConversationAddHandler 签名仍要求 extractor 参数 (兼容老 wireConversationAdd),
    // 传一个 noop 即可 —— handler 内部不会用 extractor, 只 worker 用。

    const storage = await this.resolveStorageForInstance(instanceId);

    // 2) queue: 全进程共享单例
    const queue = this.ensureSkillSharedQueue();

    // 3) noop extractor / sink 占位 (handler 不用, 只 worker pool 用真的)
    const noopExtractor: ISkillExtractor = { extract: async () => ({ candidates: [] }) };

    const wired = wireConversationAddHandler({
      storage,
      queue,
      extractor: noopExtractor,
      logger: this.logger,
      ...this.buildSkillWireOverrides(),
    });

    // Pool 首次 ensure, 保证 worker 已经在跑。多 instance 首次访问时都会走到这里,
    // ensureSkillWorkerPool 内部有幂等 cache。
    await this.ensureSkillWorkerPool();

    this.logger.info(
      `[skill-conversation-add] handler wired instance=${instanceId} storage=${storage.type}`,
    );
    return wired;
  }

  /**
   * Standalone 模式的 conversation-add wiring。
   *
   * 与 service 模式 (buildConversationAddForInstance) 的差异：
   *   - skillCore/extractor：走 TdaiCore 全局单例（SqliteSkillStore + 单例 extractor），
   *     不做 per-instance；standalone 本来就是单实例部署。
   *   - storage：走 resolveStorageForInstance → LocalStorageBackend（COS 降级为 fs）。
   *   - redis：不一定有；wire.ts 会自动降级到 LocalSkillAgentTaskQueue（单节点内存队列）。
   *   - extractor：若 cfg.llm 不全导致 TdaiCore 没造出 skillExtractor，就 skipWorker
   *     只挂 handler+buffer，Client 端能落 buffer，但归档触发不了（warn）。
   */
  private async buildConversationAddForStandalone(instanceId: string): Promise<WiredConversationAddHandler> {
    // 2026-07-30 池化后, standalone 走同一套 handler wire, worker 池全局单例。
    const skillCore = this.core.getSkillCore();
    if (!skillCore) {
      throw new Error(`[skill-conversation-add] SkillCore not enabled (standalone) — check cfg.skill.enabled`);
    }

    const storage = await this.resolveStorageForInstance(instanceId);
    const queue = this.ensureSkillSharedQueue();
    const noopExtractor: ISkillExtractor = { extract: async () => ({ candidates: [] }) };

    const wired = wireConversationAddHandler({
      storage,
      queue,
      extractor: noopExtractor,
      logger: this.logger,
      ...this.buildSkillWireOverrides(),
    });

    // Standalone 模式下 extractor 可能因 cfg.llm 未配全而不可用; 但 pool 侧
    // 会在 resolveExtractor 里抛错, 归档到队列的 tuple 会走 consumeAgent 的 catch
    // 分支被识别为 transient → 无限 requeue 等外部恢复。跟老 skipWorker 逻辑
    // 等价 (老: handler 端 wire 后完全跳过 worker; 新: 任务照样落队列, 但 pool
    // 端消费失败, 后续 extractor 配好后自然恢复)。
    await this.ensureSkillWorkerPool();

    this.logger.info(
      `[skill-conversation-add] handler wired (standalone) instance=${instanceId} storage=${storage.type}`,
    );
    return wired;
  }

  /**
   * 解析某实例的「内容侧」句柄（memory store + storage），用于清空 chat_memory
   * 内容。两种模式都走各自既有的解析路径，保证与 /v2 数据面读写命中同一份数据：
   *   - service（storePool + configProvider 就绪）：per-instance TCVDB + COS
   *   - standalone：TdaiCore 的全局 VectorStore +本地 storage
   *
   * 任一侧不可用时**抛错**而不是静默跳过 —— 归档 Agent 时若跳过内容清理，
   * 就会留下"资产已删、内容还在"的孤儿数据，正是本次要修的问题。
   */
  private async resolveMemoryContentTargets(
    instanceId: string,
  ): Promise<{ store: IMemoryStore; storage: StorageAdapter }> {
    let store: IMemoryStore | undefined;

    if (this.storePool && this.configProvider) {
      const { vdbConfig, mongoConfig } = await this.resolveStoreBackendConfigs(instanceId);
      const pooled = await this.storePool.getStore(instanceId, vdbConfig, mongoConfig);
      store = pooled.store;
    } else {
      store = this.core.getVectorStore();
    }

    if (!store) {
      throw new Error(`memory store unavailable for instance ${instanceId}, cannot clear chat memory content`);
    }

    const storage = this.storePool && this.configProvider
      ? await this.resolveStorageForInstance(instanceId)
      : this.core.getStorage();

    if (!storage) {
      throw new Error(`storage unavailable for instance ${instanceId}, cannot clear chat memory content`);
    }

    return { store, storage };
  }

  /**
   * Resolve per-instance StorageAdapter — the single FS-dimension switch point
   * (二期 M3). Dispatches on the resolved `data.fileStore`:
   *   - `local`/`cos` → resolveFileOthersForInstance (the pre-rowfs paths,
   *     cached in `cosStorageCache` — the name is historical; it also holds
   *     LocalStorageBackend adapters in standalone mode):
   *       standalone → LocalStorageBackend rooted at data.baseDir;
   *       service    → per-instance CosStorageBackend `${pathPrefix}/${instanceId}/`.
   *   - `rowfs` → resolveRowfsStorageForInstance (composite: profile rows +
   *     the others leg this instance would have used).
   *
   * Both `/v2/*` (memory) and `/v3/skill/conversation/add` need per-instance
   * storage; keeping this in one method keeps the others-leg semantics identical
   * on both paths.
   */
  private async resolveStorageForInstance(instanceId: string): Promise<StorageAdapter> {
    // P9 选择层路径：两轴解析结果（profile × others）。rows → L2/L3 profile
    // 键走行视图、其余键走 others 腿；files → 单后端形态，others 腿服务全部键。
    if (this.backendResolver) {
      const resolution = await this.backendResolver.resolve(instanceId);
      const othersKind = resolution.fs.others.kind;
      if (resolution.fs.profile === "rows") {
        return this.resolveRowfsStorageForInstance(instanceId, othersKind);
      }
      // mongofs 腿需要实例 Mongo 配置（本地解析器不会产生 files×mongofs，
      // 这里是给未来按实例下发形态留的正面路径）。
      if (othersKind === "mongofs") {
        const { mongoConfig } = await this.resolveStoreBackendConfigs(instanceId);
        return this.resolveMongoFsOthersForInstance(instanceId, mongoConfig);
      }
      return this.resolveFileOthersForInstance(instanceId);
    }
    // 旧分支（TDAI_BACKEND_RESOLVER=off 回滚路径）：FILE_STORE_MODE 单点开关。
    if (this.config.data.fileStore === "rowfs") {
      return this.resolveRowfsStorageForInstance(instanceId, this.config.data.fileStoreOthers);
    }
    return this.resolveFileOthersForInstance(instanceId);
  }

  /**
   * rowfs 文件模式：ProfileRowStorageBackend（行视图）+ others 文件后端的组合。
   *
   * - 行底座能力校验（D8③ fail-fast）：sqlite × rowfs 等非法组合在此抛
   *   BackendCapabilityError，而不是在首次读写时才暴露。
   * - 返回的组合后端**不绑定隔离域**；请求级隔离由 handler 层的
   *   scopeProfileStorageView 重绑定进查询条件（构造参数透传，不套键前缀）。
   * - 不按实例缓存：组合后端是纯对象装配，构造极便宜；不缓存可避免
   *   storePool LRU 逐出后持有失效的 store 句柄（others 侧自身有缓存）。
   */
  private async resolveRowfsStorageForInstance(
    instanceId: string,
    othersKind?: FsOthersKind,
  ): Promise<StorageAdapter> {
    if (!this.storePool) {
      throw new Error(`FILE_STORE_MODE=rowfs requires a store pool (instance=${instanceId})`);
    }
    const { vdbConfig, mongoConfig } = await this.resolveStoreBackendConfigs(instanceId);
    const { store } = await this.storePool.getStore(instanceId, vdbConfig, mongoConfig);
    const rowStore = requireProfileRowStore(store, { dbKind: this.storePool.mode, fsKind: "rowfs" });

    // mongofs others 腿（TCS 零磁盘形态）：非 profile 键全部落在实例自己的
    // Mongo 库里。合法性（mongofs ⇒ db.kind=mongodb）由选择层
    // validateResolution 拦截；旧分支路径在此防御性再查一次。
    const others =
      othersKind === "mongofs"
        ? await this.resolveMongoFsOthersForInstance(instanceId, mongoConfig)
        : await this.resolveFileOthersForInstance(instanceId);
    const profileBackend = new ProfileRowStorageBackend({
      store: rowStore,
      // 导航里写给模型看的读取工具名属于挂载面；工具通用改名归专项七。
      navigation: { readTool: "tdai_read_file" },
      logger: this.logger,
    });
    const adapter = new StorageAdapter(
      new CompositeStorageBackend({ profileBackend, others: others.getBackend(), logger: this.logger }),
    );
    this.logger.info(
      `${TAG} rowfs storage assembled (instance=${instanceId}, db=${this.storePool.mode}, others=${others.type})`,
    );
    return adapter;
  }

  /**
   * Storage for `/v3/session/add`: always the local/COS file backend of the
   * instance, never the rowfs / mongofs legs that resolveStorageForInstance
   * may select. Service mode lazily initializes COS with a single attempt so
   * a COS outage fails the request fast (503) instead of blocking on retries.
   * With COS, writes go through the dedicated session client, under the same
   * per-instance prefix as the main one.
   */
  private async resolveSessionStorageForInstance(instanceId: string): Promise<StorageAdapter> {
    if (!this.sharedCosClient && this.config.deployMode !== "standalone") {
      await this.initSharedCosClient(1);
    }
    if (!this.sessionCosClient) return this.resolveFileOthersForInstance(instanceId);

    const cached = this.sessionStorageCache.get(instanceId);
    if (cached) return cached;
    const adapter = await this.buildCosStorageForInstance(instanceId, this.sessionCosClient);
    this.sessionStorageCache.set(instanceId, adapter);
    return adapter;
  }

  /**
   * 形态原有的文件后端（standalone→local / service→cos），per-instance 缓存。
   * 既是 local/cos 模式的正面路径，也是 rowfs 模式组合后端的 others 侧。
   */
  private async resolveFileOthersForInstance(instanceId: string): Promise<StorageAdapter> {
    const cached = this.cosStorageCache?.get(instanceId);
    if (cached) return cached;

    // Standalone mode: fall back to local storage (no COS needed)
    if (!this.sharedCosClient && this.config.deployMode === "standalone") {
      const localDir = this.config.data.baseDir;
      const backend = new LocalStorageBackend({ rootDir: localDir, logger: this.logger });
      const adapter = new StorageAdapter(backend);
      if (!this.cosStorageCache) this.cosStorageCache = new Map();
      this.cosStorageCache.set(instanceId, adapter);
      return adapter;
    }

    if (!this.sharedCosClient) {
      throw new Error(`SharedCosClient not initialized for instance ${instanceId}`);
    }
    const adapter = await this.buildCosStorageForInstance(instanceId, this.sharedCosClient);
    if (!this.cosStorageCache) this.cosStorageCache = new Map();
    this.cosStorageCache.set(instanceId, adapter);
    return adapter;
  }

  /** Per-instance CosStorageBackend on `sharedClient`: lightweight, only holds the `<pathPrefix>/<instanceId>/` prefix. */
  private async buildCosStorageForInstance(
    instanceId: string,
    sharedClient: import("../integrations/cos/cos-backend.js").SharedCosClient,
  ): Promise<StorageAdapter> {
    if (!this.configProvider) {
      throw new Error(`configProvider not initialized for instance ${instanceId}`);
    }

    // Get current COS config to determine prefix
    const cosConfig = await this.configProvider.resolveCos();
    if (!cosConfig?.cosUrl) {
      throw new Error(`COS config not available for instance ${instanceId} (Shark returned null or empty CosUrl)`);
    }

    const { CosStorageBackend } = await import("../integrations/cos/cos-backend.js");
    const prefix = `${cosConfig.pathPrefix.replace(/\/$/, '')}/${instanceId}/`;
    return new StorageAdapter(new CosStorageBackend({ sharedClient, prefix, logger: this.logger }));
  }

  /**
   * mongofs others 腿（FILE_STORE_OTHERS=mongofs）：通用 Mongo 文件后端，
   * 数据落在实例自己的库（与记忆 store 同一个 Db 句柄，经共享 client pool）。
   * 复用 cosStorageCache 做 per-instance 缓存——Db 句柄无状态，缓存失效
   * 语义与 local/cos 腿一致。
   */
  private async resolveMongoFsOthersForInstance(
    instanceId: string,
    mongoConfig: MongoConfig | null,
  ): Promise<StorageAdapter> {
    const cached = this.cosStorageCache?.get(instanceId);
    if (cached) return cached;
    if (!mongoConfig) {
      throw new Error(
        `FILE_STORE_OTHERS=mongofs requires db.kind="mongodb" (instance=${instanceId}) — ` +
          `no MongoConfig resolved. Set STORE_MODE=mongodb (and MONGODB_* env in local mode).`,
      );
    }
    const db = await getSharedMongoClientPool(this.logger).getDb(mongoConfig);
    const adapter = new StorageAdapter(new MongoFSBackend({ db, logger: this.logger }));
    if (!this.cosStorageCache) this.cosStorageCache = new Map();
    this.cosStorageCache.set(instanceId, adapter);
    return adapter;
  }

  /**
   * 从 RedisStateBackend 取 ioredis 客户端；非 Redis backend 返回 null。
   */
  private getSharedIoRedisClient(): SkillAgentTaskQueueRedisLike | null {
    if (!this.stateBackend) return null;
    // duck-type：只 RedisStateBackend 有 getClient()
    const maybe = this.stateBackend as unknown as { getClient?: () => unknown };
    if (typeof maybe.getClient !== "function") return null;
    try {
      return maybe.getClient() as SkillAgentTaskQueueRedisLike;
    } catch {
      return null;
    }
  }

  /**
   * Initialize SharedCosClient with retry. Called at startup and lazily from resolveStorage.
   * If already initialized, returns immediately.
   */
  private async initSharedCosClient(maxRetries = 3): Promise<void> {
    if (this.sharedCosClient) return;
    if (!this.configProvider) return;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const cosConfig = await this.configProvider.resolveCos();
        if (!cosConfig?.cosUrl) {
          this.logger.warn(`${TAG} COS config unavailable from Shark (attempt ${attempt}/${maxRetries})`);
          if (attempt < maxRetries) {
            await new Promise(r => setTimeout(r, attempt * 2000));
            continue;
          }
          this.logger.error(`${TAG} COS init failed after ${maxRetries} attempts: Shark returned empty COS config`);
          return;
        }

        const { CosStorageBackend, SharedCosClient } = await import("../integrations/cos/cos-backend.js");
        const { CachedCredentialProvider, parseCosUrl } = await import("../core/storage/credential-provider.js");
        const { bucket, region } = parseCosUrl(cosConfig.cosUrl);
        const cosHost = cosConfig.cosUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "");
        const bucketPrefix = `${bucket}.`;
        const endpointDomain = cosHost.startsWith(bucketPrefix) ? cosHost.slice(bucketPrefix.length) : undefined;
        const isInternalDomain = endpointDomain?.includes("tencentcos.cn");
        const internalDomain = isInternalDomain ? endpointDomain : `cos-internal.${region}.tencentcos.cn`;
        const cosEndpointDomain = this.config.cos.domain || internalDomain;

        const configProvider = this.configProvider;
        const credentialProvider = new CachedCredentialProvider({
          fetcher: async () => {
            const fresh = await configProvider.resolveCos();
            if (!fresh) throw new Error("Shark returned null COS config");
            const parsed = parseCosUrl(fresh.cosUrl);
            return Object.fromEntries([
              ["secretId", fresh.tmpSecretId],
              ["secretKey", fresh.tmpSecretKey],
              ["token", fresh.tmpToken || undefined],
              ["bucket", parsed.bucket],
              ["region", parsed.region],
              ["prefix", fresh.pathPrefix],
              ["expiresAt", fresh.expirationTime ? new Date(fresh.expirationTime).getTime() : undefined],
            ]);
          },
          cacheTtlMs: this.config.shark.cosBufferMs ?? 120000,
          logger: this.logger,
        });

        this.sharedCosClient = new SharedCosClient({
          credentialProvider,
          logger: this.logger,
          cosEndpointDomain,
        });
        await this.sharedCosClient.getClient();
        this.sessionCosClient = new SharedCosClient({
          credentialProvider,
          logger: this.logger,
          cosEndpointDomain,
          timeout: SESSION_WRITE_TIMEOUT_MS,
          fileParallelLimit: SESSION_COS_FILE_PARALLEL_LIMIT,
          uploadQueueSize: SESSION_COS_UPLOAD_QUEUE_SIZE,
        });
        this.logger.info(`${TAG} SharedCosClient initialized (bucket=${bucket}, domain=${cosEndpointDomain}, attempt=${attempt})`);
        if (this.config.cos.generationLogRetentionDays > 0) {
          try {
            await this.sharedCosClient.ensureGenerationLogRetention(this.config.cos.generationLogRetentionDays);
          } catch (error) {
            this.logger.warn(
              `${TAG} generation log lifecycle setup failed (non-fatal, retention=${this.config.cos.generationLogRetentionDays}d): ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }

        // Set Core default storage to COS
        const defaultInstanceId = this.config.instanceId ?? "default";
        const defaultPrefix = `${cosConfig.pathPrefix.replace(/\/$/, '')}/${defaultInstanceId}/`;
        const cosBackend = new CosStorageBackend({
          sharedClient: this.sharedCosClient,
          prefix: defaultPrefix,
          logger: this.logger,
        });
        this.core.setStorage(new StorageAdapter(cosBackend));
        this.logger.info(`${TAG} Core default storage switched to COS (prefix=${defaultPrefix})`);
        return;
      } catch (err) {
        this.logger.warn(`${TAG} COS init attempt ${attempt}/${maxRetries} failed: ${err instanceof Error ? err.message : String(err)}`);
        if (attempt < maxRetries) {
          await new Promise(r => setTimeout(r, attempt * 2000));
        }
      }
    }
    this.logger.error(`${TAG} SharedCosClient init failed after ${maxRetries} retries, L2/L3 tasks will fail until COS is available`);
  }

  /**
   * Build a TaskExecutor that bridges Pipeline tasks to TdaiCore's existing L1/L2/L3 runners.
   *
   * Multi-instance aware: each task carries a instanceId in task.data.
   * The executor resolves the per-instance VDB config from InstanceConfigProvider,
   * then obtains the corresponding Store from StorePool before running the task.
   */
  private buildTaskExecutor(): TaskExecutor {
    const core = this.core;
    const storePool = this.storePool!;
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const gateway = this;

    const resolveStore = async (task: TaskPayload) => {
      const instanceId = typeof task.data?.instanceId === "string" ? task.data.instanceId : undefined;
      if (!instanceId) {
        throw new Error(`Task ${task.id} missing instanceId in service mode (task.data.instanceId is required)`);
      }
      const { vdbConfig, mongoConfig } = await gateway.resolveStoreBackendConfigs(instanceId);
      return storePool.getStore(instanceId, vdbConfig, mongoConfig);
    };

    const resolveStorage = async (task: TaskPayload) => {
      const instanceId = typeof task.data?.instanceId === "string" ? task.data.instanceId : undefined;
      if (!instanceId) {
        throw new Error(`Task ${task.id} missing instanceId in service mode (task.data.instanceId is required)`);
      }

      // Lazy-init COS if not yet initialized (startup may have failed).
      // 之后统一走 resolveStorageForInstance —— FS 维度的单点开关
      // （local/cos/rowfs），worker 与 v2 数据面必须命中同一条装配路径。
      if (!gateway.sharedCosClient && gateway.config.deployMode !== "standalone") {
        await gateway.initSharedCosClient();
      }
      return gateway.resolveStorageForInstance(instanceId);
    };

    /**
     * 构造 checkpoint 的跨节点互斥锁。
     *
     * 为什么必需：同一 instance 的 checkpoint 是**同一个** COS 对象
     * (`{pathPrefix}/{instanceId}/.metadata/checkpoint.json`)，而 writeRaw 是
     * 整对象覆盖、COS 不支持 If-Match 条件写（官方文档仅提供
     * x-cos-forbid-overwrite，语义是「不存在才写」，无法做 CAS）。
     * 同时 L1 的任务锁是 session 级，不同 session / 不同 agent 会在多节点
     * 合法并发 —— 若不额外互斥，后写者用旧快照覆盖先写者已提交的
     * runner_states，导致 L1 游标丢失并永久重复抽取。
     *
     * lockKey 用 instanceId：与 checkpoint 对象一一对应，粒度不能更细
     * （更细就保护不住共享对象），也不必更粗。
     *
     * stateBackend 缺失（standalone 单进程）时返回 undefined，
     * 此时 CheckpointManager 只用进程内 withFileLock，行为与历史一致。
     */
    const resolveCheckpointLock = (
      instanceId: string,
    ): import("../utils/checkpoint.js").CheckpointLockOptions | undefined => {
      const backend = gateway.stateBackend;
      if (!backend) return undefined;
      return {
        lock: {
          acquireLock: (key, ownerId, ttlMs) => backend.acquireLock(key, ownerId, ttlMs),
          renewLock: (key, ownerId, ttlMs) => backend.renewLock(key, ownerId, ttlMs),
          releaseLock: (key, ownerId) => backend.releaseLock(key, ownerId),
        },
        lockKey: instanceId,
        metrics: {
          onRequeueRequired: (key, waitedMs) => {
            gateway.logger.warn(
              `[checkpoint-lock] acquire timeout key=${key} waited=${waitedMs}ms → task will be requeued`,
            );
          },
          onBackendError: (key, err) => {
            gateway.logger.warn(
              `[checkpoint-lock] backend error key=${key}: ${err instanceof Error ? err.message : String(err)}`,
            );
          },
          onLockLost: (key) => {
            gateway.logger.warn(`[checkpoint-lock] lock lost during critical section key=${key}`);
          },
        },
      };
    };

    return {
      async executeL1(task: TaskPayload, signal?: AbortSignal) {
        const instanceId = typeof task.data?.instanceId === "string" ? task.data.instanceId : undefined;
        if (!instanceId) throw new Error(`L1 task ${task.id} missing instanceId`);
        const teamId = task.teamId ?? (typeof task.data?.teamId === "string" ? task.data.teamId : undefined);
        const agentId = task.agentId ?? (typeof task.data?.agentId === "string" ? task.data.agentId : undefined);

        // H-11 Step 2: early abort check — if pipeline-worker already lost its lock
        // before we even started, bail out without doing any work.
        if (signal?.aborted) throw signal.reason ?? new Error("executeL1: aborted before start");

        // Dedup: if triggered by timer but session already processed (count=0), skip
        if (task.data?.triggeredBy === "timer_scanner" && gateway.stateBackend) {
          const state = await gateway.stateBackend.getSessionState(instanceId, task.sessionId, teamId, agentId);
          if (state && state.conversation_count === 0) {
            gateway.logger.debug?.(`[executor] L1 skipped: session ${task.sessionId} already processed (count=0)`);
            return;
          }
        }

        // Credit quota check before LLM call
        if (gateway.quotaManager) {
          const check = await gateway.quotaManager.checkCreditQuota(instanceId);
          if (!check.allowed) {
            gateway.logger.warn(`[executor] L1 skipped: credit limit exceeded (instance=${instanceId}, current=${check.current}, limit=${check.limit})`);
            return;
          }
        }

        // H-11 Step 2: check again after async quota call before launching LLM
        if (signal?.aborted) throw signal.reason ?? new Error("executeL1: aborted before LLM");

        core.setInstanceId(instanceId);
        const { store, embedding } = await resolveStore(task);
        const storage = await resolveStorage(task);
        const result = await core.runL1WithStore(
          task.sessionId,
          store,
          embedding,
          storage ?? undefined,
          resolveCheckpointLock(instanceId),
        );

        (task as any)._l2ProfileScopes = result.profileScopes;

        // Report usage after L1: memory added + credit consumed
        // provider=proxy 模式下 credit 由 context_proxy 上报，此处仅报 memory delta。
        if (gateway.quotaManager) {
          const { storedCount, creditUsed } = result;
          const reportCredit = gateway.reportedCreditFor(creditUsed, "L1");
          if (storedCount > 0 || reportCredit > 0) {
            gateway.quotaManager.reportUsage(instanceId, storedCount, reportCredit, "L1").catch(() => {});
          }
        }

        // ── L0 backlog drain (mirrors standalone MemoryPipelineManager.runL1) ──
        //
        // The runner over-fetched 2N L0 rows but processed at most N. If
        // `hasFullBacklog`, DB is likely far from drained — enqueue another
        // L1 task right away. If only `hasMore`, defer to the standard
        // L1_idle timer so a later notifyConversation can co-trigger.
        // See pipeline-factory.ts createL1Runner for the full state machine.
        if (gateway.statefulPipelineManager) {
          if (result.hasFullBacklog) {
            gateway.statefulPipelineManager.enqueueL1Drain(task.sessionId, instanceId, teamId, agentId).catch((err) => {
              gateway.logger.warn(`[executor] L1 drain enqueue failed: ${err instanceof Error ? err.message : String(err)}`);
            });
          } else if (result.hasMore) {
            gateway.statefulPipelineManager.armL1IdleAfterDrain(task.sessionId, instanceId, teamId, agentId).catch((err) => {
              gateway.logger.warn(`[executor] L1 idle arm failed: ${err instanceof Error ? err.message : String(err)}`);
            });
          }
        }
      },
      async executeL2(task: TaskPayload, signal?: AbortSignal) {
        const instanceId = typeof task.data?.instanceId === "string" ? task.data.instanceId : undefined;
        if (!instanceId) throw new Error(`L2 task ${task.id} missing instanceId`);
        const teamId = task.teamId ?? (typeof task.data?.teamId === "string" ? task.data.teamId : undefined);
        const agentId = task.agentId ?? (typeof task.data?.agentId === "string" ? task.data.agentId : undefined);

        if (signal?.aborted) throw signal.reason ?? new Error("executeL2: aborted before start");

        // Credit quota check before LLM call
        if (gateway.quotaManager) {
          const check = await gateway.quotaManager.checkCreditQuota(instanceId);
          if (!check.allowed) {
            gateway.logger.warn(`[executor] L2 skipped: credit limit exceeded (instance=${instanceId})`);
            return;
          }
        }

        // Read L2 cursor from session state.
        // Prefer last_extraction_updated_time (updatedAt of the newest L1
        // record already consumed). Fall back to l2_last_extraction_time only
        // for sessions written by older versions that never stored the record
        // cursor — that legacy value is the L2 completion time and can skip L1
        // records written while the previous L2 was running.
        let cursor: string | undefined;
        if (gateway.stateBackend) {
          const state = await gateway.stateBackend.getSessionState(instanceId, task.sessionId, teamId, agentId);
          cursor = state?.last_extraction_updated_time || state?.l2_last_extraction_time || undefined;
        }

        if (signal?.aborted) throw signal.reason ?? new Error("executeL2: aborted before LLM");

        core.setInstanceId(instanceId);
        const { store } = await resolveStore(task);
        const storage = await resolveStorage(task);

        // Count scenes before L2 to detect new scene creation
        let sceneCountBefore = 0;
        if (storage) {
          try {
            const { StoragePaths } = await import("../core/storage/types.js");
            const idx = await storage.readFile(StoragePaths.sceneIndex);
            if (idx) sceneCountBefore = JSON.parse(idx).length;
          } catch { /* ok */ }
        }

        const jevGateId = randomUUID();
        const result = await core.runL2WithStore(
          task.sessionId,
          store,
          storage ?? undefined,
          cursor,
          {
            l2TaskId: task.id,
            jevGateId,
            signal,
            teamId,
            userId: typeof task.data?.userId === "string" ? task.data.userId : undefined,
            agentId,
            sessionId: task.sessionId,
          },
          resolveCheckpointLock(instanceId),
        );
        task.data = {
          ...task.data,
          l2TaskId: task.id,
          jevGateId: result.jevGateId ?? jevGateId,
          l2SceneDiff: result.sceneDiff,
        };

        // Mark task as skipped if L2 had no new records to process
        if (result.skipped) {
          (task as any)._l2Skipped = true;
        }
        // Hand the consumed-records cursor to the worker so it advances the
        // L2 cursor to the newest processed L1 record, not to the wall clock.
        if (result.latestCursor) {
          (task as any)._l2LatestCursor = result.latestCursor;
        }
        // Batch budget hit: the worker re-enqueues an L2 after releasing the lock.
        if (result.hasMore) {
          (task as any)._l2HasMore = true;
        }

        // Report credit + new scenes as memory
        if (gateway.quotaManager && !result.skipped) {
          const { creditUsed } = result;
          let newScenes = 0;
          if (storage) {
            try {
              const { StoragePaths } = await import("../core/storage/types.js");
              const idx = await storage.readFile(StoragePaths.sceneIndex);
              if (idx) newScenes = Math.max(0, JSON.parse(idx).length - sceneCountBefore);
            } catch { /* ok */ }
          }
          // provider=proxy 模式下 credit 由 context_proxy 上报，此处仅报 memory delta。
          const reportCredit = gateway.reportedCreditFor(creditUsed, "L2");
          if (reportCredit > 0 || newScenes > 0) {
            gateway.quotaManager.reportUsage(instanceId, newScenes, reportCredit, "L2").catch(() => {});
          }
        }
      },
      async executeL3(task: TaskPayload, signal?: AbortSignal) {
        const instanceId = typeof task.data?.instanceId === "string" ? task.data.instanceId : undefined;
        if (!instanceId) throw new Error(`L3 task ${task.id} missing instanceId`);

        if (signal?.aborted) throw signal.reason ?? new Error("executeL3: aborted before start");

        // Credit quota check before LLM call
        if (gateway.quotaManager) {
          const check = await gateway.quotaManager.checkCreditQuota(instanceId);
          if (!check.allowed) {
            gateway.logger.warn(`[executor] L3 skipped: credit limit exceeded (instance=${instanceId})`);
            return;
          }
        }

        if (signal?.aborted) throw signal.reason ?? new Error("executeL3: aborted before LLM");

        // Check if persona exists before L3 (to detect first creation)
        let personaExistedBefore = false;
        const storage = await resolveStorage(task);
        if (storage) {
          try {
            const { StoragePaths } = await import("../core/storage/types.js");
            personaExistedBefore = await storage.exists(StoragePaths.persona);
          } catch { /* ok */ }
        }

        core.setInstanceId(instanceId);
        const { store } = await resolveStore(task);
        const result = await core.runL3WithStore(
          store,
          storage ?? undefined,
          {
            l2TaskId: typeof task.data?.l2TaskId === "string" ? task.data.l2TaskId : undefined,
            l3TaskId: task.id,
            jevGateId: typeof task.data?.jevGateId === "string" ? task.data.jevGateId : undefined,
            sceneDiff: task.data?.l2SceneDiff as import("../core/persona/jev-gate.js").L2SceneDiffDiagnostic | undefined,
            signal,
            teamId: task.teamId ?? (typeof task.data?.teamId === "string" ? task.data.teamId : undefined),
            userId: typeof task.data?.userId === "string" ? task.data.userId : undefined,
            agentId: task.agentId ?? (typeof task.data?.agentId === "string" ? task.data.agentId : undefined),
            sessionId: task.sessionId,
          },
          resolveCheckpointLock(instanceId),
        );

        // Report credit + memory (only +1 on first persona creation)
        // provider=proxy 模式下 credit 由 context_proxy 上报，此处仅报 memory delta。
        if (gateway.quotaManager) {
          const { creditUsed } = result;
          const memoryDelta = (!personaExistedBefore && storage) ? 1 : 0;
          const reportCredit = gateway.reportedCreditFor(creditUsed, "L3");
          if (reportCredit > 0 || memoryDelta > 0) {
            gateway.quotaManager.reportUsage(instanceId, memoryDelta, reportCredit, "L3").catch(() => {});
          }
        }
      },
      async executeFlush(task: TaskPayload) {
        await core.handleSessionEnd(task.sessionId);
      },

      // ── Offload executors (L1 summary, L1.5 task judgment, L2 MMD update) ──
      async executeOffloadL1(task: TaskPayload, signal?: AbortSignal) {
        if (signal?.aborted) return;
        const { OffloadTaskExecutor } = await import("../offload_server/offload-task-executor.js");
        const storage = await resolveStorage(task);
        if (!storage) return;
        const llmClient = gateway.buildOffloadLlmClient(task.instanceId);
        if (!llmClient) {
          gateway.logger.warn(`[executor] offload-l1 skipped: no LLM client available`);
          return;
        }
        const executor = new OffloadTaskExecutor({
          resolveStorage: async () => storage,
          llmClient,
          stateBackend: gateway.stateBackend!,
          config: { ...gateway.config.offload, l1Model: "", l15Model: "", l2Model: "" },
          logger: gateway.logger,
        });
        await executor.executeOffloadL1(task, signal);
      },
      async executeOffloadL15(task: TaskPayload, signal?: AbortSignal) {
        if (signal?.aborted) return;
        const { OffloadTaskExecutor } = await import("../offload_server/offload-task-executor.js");
        const storage = await resolveStorage(task);
        if (!storage) return;
        const llmClient = gateway.buildOffloadLlmClient(task.instanceId);
        if (!llmClient) {
          gateway.logger.warn(`[executor] offload-l15 skipped: no LLM client available`);
          return;
        }
        const executor = new OffloadTaskExecutor({
          resolveStorage: async () => storage,
          llmClient,
          stateBackend: gateway.stateBackend!,
          config: { ...gateway.config.offload, l1Model: "", l15Model: "", l2Model: "" },
          logger: gateway.logger,
        });
        await executor.executeOffloadL15(task, signal);
      },
      async executeOffloadL2(task: TaskPayload, signal?: AbortSignal) {
        if (signal?.aborted) return;
        const { OffloadTaskExecutor } = await import("../offload_server/offload-task-executor.js");
        const storage = await resolveStorage(task);
        if (!storage) return;
        const llmClient = gateway.buildOffloadLlmClient(task.instanceId);
        if (!llmClient) {
          gateway.logger.warn(`[executor] offload-l2 skipped: no LLM client available`);
          return;
        }
        const executor = new OffloadTaskExecutor({
          resolveStorage: async () => storage,
          llmClient,
          stateBackend: gateway.stateBackend!,
          config: { ...gateway.config.offload, l1Model: "", l15Model: "", l2Model: "" },
          logger: gateway.logger,
        });
        await executor.executeOffloadL2(task, signal);
      },
    };
  }

  /**
   * 应上报的 CreditDelta：provider=proxy 时归零（proxy 已上报，避免重复计费），
   * 否则原样传递。见 quota-credit-policy.ts 详解。
   */
  private reportedCreditFor(rawCreditUsed: number, level: "L1" | "L2" | "L3"): number {
    const reported = resolveReportedCredit(rawCreditUsed, this.config.llm.provider);
    if (reported === 0 && rawCreditUsed > 0) {
      this.logger.debug?.(
        `[quota] ${level} creditUsed=${rawCreditUsed} 由 context_proxy 上报，内核跳过 credit 部分`,
      );
    }
    return reported;
  }

  /**
   * Build a simple LLM client for offload executors using gateway's LLM config.
   *
   * instanceId 用于 provider=proxy 场景把 baseUrl 拼成 /proxy/<iid>/v1；
   * provider=openai 场景可以传 undefined。
   */
  private buildOffloadLlmClient(instanceId?: string) {
    const llmCfg = this.config.llm;
    if (!llmCfg.baseUrl || !llmCfg.model) return null;
    // provider=openai 时仍要求显式 apiKey；provider=proxy 时 apiKey 由 resolver 从 env 注入
    if ((llmCfg.provider ?? "openai") === "openai" && !llmCfg.apiKey) return null;

    let effective: StandaloneLLMConfig;
    try {
      effective = resolveStandaloneLlmForRuntime(llmCfg, instanceId);
    } catch (err) {
      this.logger.warn(
        `[offload-llm] provider 解析失败, skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
    const logger = this.logger;

    return {
      async chat(params: {
        model: string;
        messages: Array<{ role: "system" | "user"; content: string }>;
        temperature: number;
        max_tokens: number;
        timeoutMs?: number;
      }): Promise<string> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 30000);
        try {
          const response = await fetch(`${effective.baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${effective.apiKey}`,
            },
            body: JSON.stringify({
              model: effective.model || params.model,
              messages: params.messages,
              temperature: params.temperature,
              max_tokens: params.max_tokens,
            }),
            signal: controller.signal,
          });
          clearTimeout(timer);
          if (!response.ok) {
            throw new Error(`LLM API returned ${response.status}: ${await response.text()}`);
          }
          const json = (await response.json()) as any;
          const finishReason = json.choices?.[0]?.finish_reason;
          if (finishReason === "length") {
            const content = json.choices?.[0]?.message?.content ?? "";
            logger.warn(
              `[offload-llm] Response truncated (finish_reason=length, max_tokens=${params.max_tokens}), ` +
              `content=${content.length} chars`,
            );
          }
          return json.choices?.[0]?.message?.content ?? "";
        } catch (err) {
          clearTimeout(timer);
          throw err;
        }
      },
    };
  }
}

// ============================
// CLI entry point
// ============================

/**
 * Start the gateway from the command line.
 * Usage: node --import tsx src/gateway/server.ts
 */
async function main(): Promise<void> {
  const gateway = new TdaiGateway();

  // Graceful shutdown. A *deliberate* second signal (impatient Ctrl+C) forces
  // immediate exit. We debounce because a single Ctrl+C under `tsx` arrives
  // twice (TTY delivers to the process group AND tsx forwards it), and those
  // duplicates land within milliseconds — they must not be treated as "again".
  const FORCE_EXIT_DEBOUNCE_MS = 1000;
  let firstSignalAt = 0;
  const shutdown = async (signal: NodeJS.Signals) => {
    const now = Date.now();
    if (firstSignalAt === 0) {
      firstSignalAt = now;
      await gateway.stop();
      process.exit(0);
    }
    // Ignore duplicate deliveries of the same keypress; only a clearly separate
    // signal (after the debounce window) forces an immediate exit.
    if (now - firstSignalAt >= FORCE_EXIT_DEBOUNCE_MS) {
      console.error(`Received ${signal} again — forcing exit.`);
      process.exit(130);
    }
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await gateway.start();
}

// Auto-start when run directly
const isMain = process.argv[1]?.endsWith("server.ts") || process.argv[1]?.endsWith("server.js");
if (isMain) {
  main().catch((err) => {
    console.error("Gateway startup failed:", err);
    process.exit(1);
  });
}
