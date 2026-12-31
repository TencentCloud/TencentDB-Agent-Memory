/**
 * Context Injection Module — Public API.
 *
 * This module provides:
 * - Type definitions (AgentContext, InjectionHook, InjectionPoint, etc.)
 * - HookRegistry for registering injection hooks
 * - InjectionPipeline for executing the full injection flow
 * - Protocol adapters (OpenAI, Anthropic)
 * - Context utility functions
 */

// Types
export type {
  AgentContext,
  AgentContextMetadata,
  AgentTool,
  AnchorRelation,
  AnchorTarget,
  CacheStrategy,
  ContextBlock,
  ContextBlockType,
  ContextMessage,
  HookPriority,
  HookRegistry,
  InjectionHook,
  InjectionPoint,
  MessageRole,
  PrewarmInput,
  Protocol,
  SemanticSlot,
} from "./types.js";
export { HOOK_PRIORITY, INJECTION_POINTS } from "./types.js";

// Agent adaptation layer
export type { AgentProfile, PromptSegment, ResolvedAnchor, SegmentKind } from "./agents/interface.js";

// Content provider + generic hook factory
export type { ContextContentProvider, InjectionHookSpec } from "./provider.js";
export { createInjectionHook } from "./provider.js";

// Context utilities
export {
  appendTextToMessage,
  createAgentContext,
  getLastUserMessage,
  getMessageText,
  getSystemMessage,
  isFirstTurn,
  prependTextToMessage,
  textBlock,
  textMessage,
} from "./context.js";

// Registry
export { HookRegistryImpl } from "./registry.js";

// Pipeline
export { InjectionPipeline } from "./pipeline.js";

// Observer (injection pipeline observability)
export type { InjectionObserver, HookResult } from "./observer.js";
export { NoopInjectionObserver, LoggingInjectionObserver } from "./observer.js";

// Prewarm runner
export { prewarmAll } from "./prewarm.js";
export type { PrewarmOptions, PrewarmResult } from "./prewarm.js";

// Adapters
export type { ProtocolAdapter } from "./adapters/interface.js";
export { OpenAIAdapter } from "./adapters/openai.js";
export { AnthropicAdapter } from "./adapters/anthropic.js";

// Injectors
export { SkillInjector } from "./injectors/skill-injector.js";
export { SkillToolsInjector } from "./injectors/skill-tools-injector.js";
export { TdaiL1RecallInjector } from "./injectors/tdai-l1-recall-injector.js";
export { TdaiProfileMemoryInjector } from "./injectors/tdai-profile-memory-injector.js";
export { TdaiToolsInjector } from "./injectors/tdai-tools-injector.js";
export { KnowledgeToolsInjector } from "./injectors/knowledge-tools-injector.js";
export { AssetReflectionInjector, renderAssetReflectionBlock } from "./injectors/asset-reflection-injector.js";

// CodeBuddy
export { isCodeBuddyPrompt, parseCodeBuddySystemPrompt } from "./agents/codebuddy/parser.js";
export { rebuildSystemPrompt, insertBeforeTag, insertAfterTag, appendInsideTag, prependInsideTag } from "./agents/codebuddy/serializer.js";
export { detectUnknownTags, classifyTags } from "./agents/codebuddy/constants.js";
export { CodeBuddyProfile } from "./agents/codebuddy/profile.js";

// Claude Code
export { ClaudeCodeProfile } from "./agents/claude-code/index.js";

// WorkBuddy — independent client (structurally XML-tag, wire protocol OpenAI/Responses).
// Deliberately kept as a distinct namespace with duplicated logic; no cross-imports
// from codebuddy/codex/claude-code.
export {
  WorkbuddyProfile,
  parseWorkbuddySystemPrompt,
  isWorkbuddyPrompt,
  WORKBUDDY_KNOWN_TAGS,
} from "./agents/workbuddy/index.js";

// ── Pipeline Factory ──────────────────────────────────────────────────────────

import fs from "node:fs";
import os from "node:os";
import type { ProxyConfig, SelectionConfig } from "../types.js";
import { DEFAULT_CONFIG } from "../config.js";
import { ClientToolDelivery } from "../skill/selection/delivery/client-tool.js";
import { InjectionPipeline } from "./pipeline.js";
import { HookRegistryImpl } from "./registry.js";
import { OpenAIAdapter } from "./adapters/openai.js";
import { AnthropicAdapter } from "./adapters/anthropic.js";
import { SkillInjector } from "./injectors/skill-injector.js";
import { SkillToolsInjector } from "./injectors/skill-tools-injector.js";
import { TdaiProfileMemoryInjector } from "./injectors/tdai-profile-memory-injector.js";
import { TdaiToolsInjector } from "./injectors/tdai-tools-injector.js";
import { KnowledgeToolsInjector } from "./injectors/knowledge-tools-injector.js";
import { AssetReflectionInjector } from "./injectors/asset-reflection-injector.js";
import type { ProtocolAdapter } from "./adapters/interface.js";
import type { AgentProfile } from "./agents/interface.js";
import { CodeBuddyProfile } from "./agents/codebuddy/profile.js";
import { ClaudeCodeProfile } from "./agents/claude-code/index.js";
import { WorkbuddyProfile } from "./agents/workbuddy/profile.js";
import { PiProfile } from "./agents/pi/index.js";
import { getHookCacheRepo, setHookCacheRepo, type HookCacheRepo } from "../db/hookCacheRepo.js";
import { getSessionRepo, setSessionRepo, type SessionRepo } from "../db/sessionRepo.js";
import { getRedisClient } from "../db/redis-client.js";
import { RedisSessionRepo } from "../db/redis-session-repo.js";
import { RedisHookCacheRepo } from "../db/redis-hook-cache-repo.js";
import { RedisBindingRepo } from "../db/binding-repo.js";
import { KvSessionRepo } from "../db/kv-session-repo.js";
import { KvHookCacheRepo } from "../db/kv-hook-cache-repo.js";
import { KvBindingRepo } from "../db/kv-binding-repo.js";
import { getProxyStorage, getEffectiveBackend } from "../storage/factory.js";
import { FsStorage } from "../storage/fs-storage.js";
import { getSessionStore } from "../session/store.js";
import type { HookRegistry, PrewarmInput } from "./types.js";
import { prewarmAll, type PrewarmOptions, type PrewarmResult } from "./prewarm.js";
import { LoggingInjectionObserver, NoopInjectionObserver, LangfuseInjectionObserver } from "./observer.js";

// ... (rest)

interface PipelineBundle {
  pipeline: InjectionPipeline;
  registry: HookRegistry;
  hookCacheRepo?: HookCacheRepo;
  /** skill 选择启用且策略可用时的交付器（与 pipeline 同生命周期）。 */
  clientToolDelivery?: ClientToolDelivery;
}

let cachedBundle: PipelineBundle | null = null;
let cachedConfigHash = "";

/**
 * Try to activate ProxyStorage (Kv*Repo) if `storage.enabled`.
 *
 * When active, replaces the RedisSessionRepo / RedisHookCacheRepo /
 * RedisBindingRepo entirely with their Kv* equivalents.
 *
 * Returns true iff ProxyStorage repos were installed (Redis path bypassed).
 */
export function tryActivateStorage(config: ProxyConfig): boolean {
  if (!config.storage?.enabled) return false;
  try {
    const storage = getProxyStorage(config.storage);
    setSessionRepo(new KvSessionRepo(storage));
    setHookCacheRepo(new KvHookCacheRepo(storage));
    const store = getSessionStore();
    store.setBindingRepo(new KvBindingRepo(storage));
    const eff = getEffectiveBackend();
    console.log(
      `[injection] activated ProxyStorage (requested=${eff.requested}, effective=${eff.effective})`,
    );
    return true;
  } catch (err) {
    console.warn(
      "[injection] ProxyStorage init failed, falling back to Redis/SQLite:",
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

/** Try to activate Redis repos. Called once at pipeline build time, also exported for early activation. */
export function tryActivateRedis(config: ProxyConfig): boolean {
  if (!config.redis?.enabled) return false;
  try {
    const redis = getRedisClient(config.redis);
    if (!redis) return false;

    const ttl = config.redis.injectionTtlSeconds;
    setSessionRepo(new RedisSessionRepo(redis, ttl));
    setHookCacheRepo(new RedisHookCacheRepo(redis, ttl));
    const store = getSessionStore();
    store.setBindingRepo(new RedisBindingRepo(redis));
    console.log("[injection] activated Redis storage");
    return true;
  } catch (err) {
    console.warn("[injection] Redis unavailable, falling back to SQLite:", err instanceof Error ? err.message : String(err));
    return false;
  }
}

/**
 * session binding 必须始终持久化，不存在纯内存运行模式。
 *
 * 如果 storage 和 redis 都未激活（bindingRepo 仍为 undefined），
 * 用 fs 自动创建一个 KvBindingRepo 兜底。
 *
 * 默认路径: ~/.memory-tencentdb/proxy-state/ （与 MemoryCore 的
 * ~/.memory-tencentdb/memory-tdai/ 同级，保持项目数据聚拢）。
 * 可通过 config.storage.fs.fsRoot 或环境变量 PROXY_DATA_DIR 覆盖。
 *
 * 降级机制: fs 创建失败（权限不足、磁盘满等）→ 打 warn 回退到内存逻辑，
 * 不阻断 proxy 启动。用户可在线使用但 proxy 重启后需重新 session-init。
 */
export function ensureBindingRepoPersistent(config: ProxyConfig): void {
  const store = getSessionStore();
  if (store.getBindingRepo()) return; // 已有（storage/redis 激活过了）

  const home = process.env.HOME || process.env.USERPROFILE || "/tmp";
  const defaultFsRoot = `${home}/.memory-tencentdb/proxy-state`;
  const fsRoot = process.env.PROXY_DATA_DIR || config.storage?.fs?.fsRoot || defaultFsRoot;

  try {
    const fsStorage = new FsStorage(fsRoot);
    store.setBindingRepo(new KvBindingRepo(fsStorage));
    console.log(`[injection] bindingRepo fallback → fs (${fsRoot})`);
  } catch (err) {
    // 降级: fs 不可用时回退到内存逻辑，不阻断启动。
    // proxy 可正常运行，但重启后 binding 丢失 → 用户需重新 session-init。
    console.warn(
      `[injection] fs bindingRepo at ${fsRoot} failed: ${(err as Error).message}. ` +
      `Falling back to in-memory — session bindings will NOT persist across restarts.`,
    );
  }
}

/** Resolve `HookCacheRepo`. `getHookCacheRepo()` self-degrades to a NullRepo
 *  when better-sqlite3 is absent, so callers always receive a usable instance. */
function tryLoadHookCacheRepo(): HookCacheRepo | undefined {
  try {
    return getHookCacheRepo();
  } catch (err) {
    console.warn(
      "[injection] hook-cache repo unavailable, hooks will run without caching:",
      err instanceof Error ? err.message : String(err),
    );
    return undefined;
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Detect whether the proxy process runs inside a container.
 *
 * Checks Docker `/.dockerenv`, Podman `/run/.containerenv`, systemd's
 * `/run/systemd/container`, `KUBERNETES_SERVICE_HOST` (Kubernetes cgroup v2),
 * and runtime names in `/proc/1/cgroup` (docker|kubepods|containerd|libpod|lxc).
 * Hosts without these markers return false.
 */
function isRunningInContainer(): boolean {
  if (isRegularFile("/.dockerenv") || isRegularFile("/run/.containerenv")) return true;
  if ((process.env.KUBERNETES_SERVICE_HOST ?? "").trim().length > 0) return true;
  if (isRegularFile("/run/systemd/container")) {
    try {
      if (fs.readFileSync("/run/systemd/container", "utf8").trim().length > 0) return true;
    } catch {
      // Ignore unreadable marker and keep probing other markers.
    }
  }
  try {
    const cgroup = fs.readFileSync("/proc/1/cgroup", "utf8");
    return /docker|kubepods|containerd|libpod|lxc/.test(cgroup);
  } catch {
    return false;
  }
}

interface FallbackProxyBaseUrl {
  url: string;
  usedContainerLoopback: boolean;
}

/**
 * Resolve the fallback proxy base URL when `injection.externalGatewayUrl` is unset.
 *
 * Inside a container, wildcard/loopback bind hosts resolve to loopback for the
 * matching address family (`127.0.0.1` for IPv4, `[::1]` for IPv6) instead of
 * enumerating NICs: container bridge IPs (e.g. 172.19.0.4) are unreachable from
 * clients outside the container. Bare-metal keeps the first non-internal IPv4
 * behavior for IPv4 wildcards, and maps IPv6 wildcards/loopback to `[::1]` so
 * the URL works even with `net.ipv6.bindv6only=1`.
 */
function resolveFallbackProxyBaseUrl(server: { host: string; port: number }): FallbackProxyBaseUrl {
  let bareHost = server.host.trim().replace(/^\[(.*)\]$/, "$1");
  if (bareHost.includes(":")) {
    try {
      const canonical = new URL(`http://[${bareHost}]/`).hostname;
      bareHost = canonical.startsWith("[") && canonical.endsWith("]") ? canonical.slice(1, -1) : canonical;
    } catch {
      // Keep raw host when WHATWG URL parsing rejects it.
    }
  }
  if (bareHost === "") bareHost = "0.0.0.0";
  let hostIp = bareHost;
  let usedContainerLoopback = false;
  const isIPv4WildcardOrLoopback = bareHost === "0.0.0.0" || bareHost === "127.0.0.1";
  const isIPv6WildcardOrLoopback = bareHost === "::" || bareHost === "::1";
  if (isIPv4WildcardOrLoopback || isIPv6WildcardOrLoopback) {
    if (isRunningInContainer()) {
      hostIp = isIPv6WildcardOrLoopback ? "::1" : "127.0.0.1";
      usedContainerLoopback = true;
    } else if (isIPv6WildcardOrLoopback) {
      hostIp = "::1";
    } else {
      const interfaces = os.networkInterfaces();
      let foundIp = "";
      for (const name of Object.keys(interfaces)) {
        const iface = interfaces[name];
        if (!iface) continue;
        for (const entry of iface) {
          if (entry.family === "IPv4" && !entry.internal) {
            foundIp = entry.address;
            break;
          }
        }
        if (foundIp) break;
      }
      hostIp = foundIp || "127.0.0.1";
    }
  }
  const urlHost = hostIp.includes(":") ? `[${hostIp}]` : hostIp;
  return { url: `http://${urlHost}:${server.port}`, usedContainerLoopback };
}

function buildPipelineBundle(config: ProxyConfig): PipelineBundle {
  const registry = new HookRegistryImpl();
  const adapters = new Map<string, ProtocolAdapter>();
  adapters.set("openai", new OpenAIAdapter());
  adapters.set("anthropic", new AnthropicAdapter());

  // Register configured injectors. Each injector reads its own kernel config
  // (`coreSkill`, `tdai`, ...); there is no shared external endpoint anymore.
  const injectors = config.injection?.injectors ?? [];
  let clientToolDelivery: ClientToolDelivery | undefined;

  // Skill 链路 —— selection.enabled 决定注册 legacy 的「目录 + 工具说明」还是
  // 「proxy 侧策略选择 + 客户端加载」。两条链路都需要 proxyBaseUrl（后者用于
  // 下发给客户端的加载命令地址，必须跨节点稳定）。
  const skillSelection = config.skillRuntime?.selection;
  const skillSelectionEnabled = skillSelection?.enabled === true;
  const needsSkillToolsUrl = injectors.includes("skill");

  // proxyBaseUrl 在 skill-tools-injector 和 tdai-tools-injector 之间共享。
  //
  // ⚠️ 多节点部署必须显式配 `injection.externalGatewayUrl`（gateway 对外域名，
  // 例如 https://gateway.example.com）—— 否则每个 pod 会把
  // 自己的 host:port 嵌进 `<skill_tools>` / `<tdai_memory_tools>` 文本，
  // pods 互相覆盖 hook cache，同时上游 KV cache 每次 miss。
  //
  // 未配时 fallback 到本机 host:port（仅单节点 / 本地开发场景可用），启动时 warn 一次。
  let proxyBaseUrl: string | undefined;
  if (needsSkillToolsUrl || (injectors.includes("tdai-memory") && config.tdai.enabled)) {
    const externalBase = config.injection?.externalGatewayUrl;
    if (externalBase && externalBase.length > 0) {
      proxyBaseUrl = externalBase.replace(/\/$/, "");
      console.log(`[injection] proxyBaseUrl (from injection.externalGatewayUrl) = ${proxyBaseUrl}`);
    } else {
      const resolved = resolveFallbackProxyBaseUrl(config.server);
      proxyBaseUrl = resolved.url;
      const containerHint = resolved.usedContainerLoopback
        ? ` Running in a container: container bridge IPs are unreachable from clients outside this container; ` +
          `this loopback address requires port publishing/forwarding for those clients.`
        : "";
      console.warn(
        `[injection] injection.externalGatewayUrl not set — falling back to ${proxyBaseUrl}. ` +
        `Clients call this URL directly, so it must be reachable from where clients run.${containerHint} ` +
        `Sibling-container, remote, and multi-node clients should set injection.externalGatewayUrl to the shared gateway domain ` +
        `(e.g. https://gateway.example.com); multi-node deployments also suffer hook cache thrashing + upstream KV-cache misses.`,
      );
    }
  }

  if (injectors.includes("skill")) {
    // ── 两种 skill 链路互斥 ────────────────────────────────────────────────
    //
    // legacy (默认, selection.enabled=false): `<available_skills>` 目录 +
    //   `<skill_tools>` curl 说明, 由主模型自己判断并 curl skill_view 加载。
    //
    // selection (enabled=true 且策略可用): 不注入目录、不注入工具说明; 在新用户轮次
    //   由 handler 调交付器选 0..1 个 skill，直接返回 tool_use 让客户端加载。
    //
    // ⚠️ 必须是「不注册」而不是「让旧 injector 返回空」——SkillInjector /
    // SkillToolsInjector 的 cacheStrategy 是 session_init, pipeline 命中缓存时
    // 直接读缓存、根本不会调 execute(), 返回空拦不住已缓存的工具说明。
    //
    // 策略不可用（如未配 apiKey）时在**构建期**回退 legacy：bundle 按配置 hash 缓存，
    // 同一份配置始终走同一条链路，不会出现运行期在两条链路间来回切换（破坏前缀缓存）。
    // 运行期的单次失败（超时 / 非法响应）仍按「本轮不加载」处理，不回退。
    let selectionActive = false;
    if (skillSelectionEnabled && skillSelection) {
      // 未注册的策略名在这里抛错 —— 配置错误应在启动期暴露。
      const delivery = new ClientToolDelivery({
        selection: skillSelection,
        strategies: (config.selection ?? DEFAULT_CONFIG.selection!).strategies,
        coreSkill: config.coreSkill,
        defaultTaskId: config.sessionInit?.defaultTaskId,
        proxyBaseUrl: proxyBaseUrl!,
      });
      if (delivery.service.strategy.isUsable()) {
        clientToolDelivery = delivery;
        selectionActive = true;
        console.log(
          `[injection] skill selection enabled strategy=${skillSelection.strategy} `
            + `candidates<=${skillSelection.maxCandidates} — legacy skill catalog/tools injectors disabled`,
        );
      } else {
        console.warn(
          `[injection] skillRuntime.selection.strategy=${skillSelection.strategy} is not configured `
            + "(e.g. missing API key) — falling back to legacy skill catalog/tools injectors.",
        );
      }
    }

    if (!selectionActive) {
      // RAG-driven `<cloud_skills>` block. Calls /v3/skill/search at prewarm time.
      // When coreSkill is unconfigured (no serviceToken), the searchSkills call
      // will fail and the injector silently degrades to no <cloud_skills> block.
      //
      // `defaultTaskId` (from sessionInit config, defaults to "default") is passed
      // through so the injector can detect the virtual default-task fallback and
      // switch to activity-based recall. When absent (deployment 关闭了默认 task),
      // activity 模式 gate 永远为 false, listing 走原 BM25 逻辑 —— 完全向后兼容。
      // 设计: docs/design/2026-09-09-skill-usage-telemetry-and-default-task-recall.md
      registry.register(
        new SkillInjector({
          coreSkill: config.coreSkill,
          defaultTaskId: config.sessionInit?.defaultTaskId,
        }),
      );

      // Always inject the curl-recipe `<skill_tools>` block alongside the
      // dynamic `<cloud_skills>` block. Even when there are no skills to
      // recommend, the LLM still needs to know how to create / search them.
      const allowLlmWrite = config.skillRuntime?.allowLlmWrite ?? false;
      registry.register(new SkillToolsInjector({ proxyBaseUrl: proxyBaseUrl!, allowLlmWrite }));
    }
  }

  if (injectors.includes("knowledge")) {
    // Knowledge tools injector — fetches team knowledge from kernel and
    // renders <knowledge_tools> prompt block with two-step self-discovery flow.
    // Independent `knowledge:` config (endpoint can diverge from skill).
    if (shouldRegisterKnowledgeInjector(config)) {
      registry.register(new KnowledgeToolsInjector({
        coreSkill: config.knowledge,
      }));
    }
  }

  if (injectors.includes("tdai-memory") && config.tdai.enabled && config.tdai.memory.enabled && config.tdai.memory.inject) {
    // Base TdaiClient config. `TdaiProfileMemoryInjector` rebuilds a per-request
    // TdaiClient with `serviceId := session.space_id || baseConfig.serviceId`
    // so writes/recalls hit the correct kernel tenant (was hard-coded to
    // `config.tdai.serviceId` before; broke multi-tenant tests).
    const tdaiBaseConfig = {
      enabled: config.tdai.enabled && config.tdai.memory.enabled,
      endpoint: config.tdai.endpoint,
      apiKey: config.tdai.apiKey,
      serviceId: config.tdai.serviceId,
      writeL0: config.tdai.memory.writeL0,
      recallL1: config.tdai.memory.recallL1,
      injectL2L3: config.tdai.memory.injectL2L3,
      l1Limit: config.tdai.memory.l1Limit,
      l2Limit: config.tdai.memory.l2Limit,
      timeoutMs: config.tdai.memory.timeoutMs,
    };
    // fixed-asset-agents（self + 借入≤2）通过内核 MetadataClient 获取；
    // 内核不可达时 injector 自动降级为"只查当前 agent 的记忆"。
    if (config.tdai.memory.injectL2L3) {
      registry.register(new TdaiProfileMemoryInjector(tdaiBaseConfig, config.coreSkill));
    }
    // 注意：L0/L1 不再每轮自动召回注入到 user prompt（会破坏 KV/prompt cache）。
    // 改为只在 system prompt 暴露只读工具（见 TdaiToolsInjector），借助 system
    // prompt cache 复用。L1 recall injector 已下线，recallL1 配置保留但不再注册。
    // 配套 profile-memory-injector：L2 仅注入 path 索引；LLM 通过 Bash curl
    // <proxy>/memory-bridge/v3/* 调用只读工具。proxy 自动注入身份。
    // proxyBaseUrl 复用 skill-tools-injector 算出来的（同一 host:port）。
    if (typeof proxyBaseUrl !== "undefined") {
      registry.register(new TdaiToolsInjector({ proxyBaseUrl }));
    }
  }

  // ── Asset Reflection (内部效果评估) ─────────────────────────────────────
  // 默认开启（markerOptIn=true）—— 未配置 assetReflection 的 pod 也 register
  // 本 injector。register 只是加进 registry，marker 未命中时 execute() 直接
  // 返回 []，正常请求 prompt 完全不变；只有请求 URL 带 `/analyse` marker
  // 才真 emit 块。Tag 列表由本节点上"实际 register 了的资产 injector"派生，
  // 避免让 LLM 反思一个本节点根本没接入的资产。
  //
  // 显式配 markerOptIn=false 时 injector 不 register，且 server.ts 顶部 gate
  // 会把任何带 `/analyse/` 段的请求 404 拒。
  if (config.injection?.assetReflection?.markerOptIn) {
    const registeredIds = new Set(registry.getAll().map((h) => h.id));
    const activeAssetTags: string[] = [];
    // Skill 家族：SkillInjector 出 <available_skills>，SkillToolsInjector 出 <skill_tools>；
    // 两个 injector 一起启用（见上文 `if (injectors.includes("skill"))`），任一存在都算 skill 资产命中。
    if (registeredIds.has("skill-injector") || registeredIds.has("skill-tools-injector")) {
      activeAssetTags.push("skill_tools");
      activeAssetTags.push("available_skills");
    }
    if (registeredIds.has("tdai-memory-tools-injector")) {
      activeAssetTags.push("tdai_memory_tools");
    }
    if (registeredIds.has("knowledge-tools-injector")) {
      activeAssetTags.push("knowledge_tools");
    }
    if (activeAssetTags.length > 0) {
      registry.register(new AssetReflectionInjector({ activeAssetTags }));
      console.log(`[injection] asset-reflection registered, tags=[${activeAssetTags.join(",")}]`);
    } else {
      console.log(`[injection] asset-reflection markerOptIn=true 但本节点无资产 injector，跳过 register`);
    }
  }

  // Activate storage backend if configured (before loading repos).
  // ProxyStorage (COS/SQLite/FS/Memory) takes precedence when storage.enabled;
  // otherwise fall back to the original Redis path.
  if (!tryActivateStorage(config)) {
    tryActivateRedis(config);
  }

  // session binding 必须始终持久化 — 不存在纯内存模式。
  // 如果 storage 和 redis 都未激活，用 fs 作为 bindingRepo 兜底。
  ensureBindingRepoPersistent(config);

  const hookCacheRepo = tryLoadHookCacheRepo();

  // Observer: prefer Langfuse (injection spans under LLM trace) when enabled;
  // fall back to structured logging when log level ≤ info; else noop.
  const observer = config.langfuse?.enabled
    ? new LangfuseInjectionObserver()
    : (config.log?.level === "debug" || config.log?.level === "info")
      ? new LoggingInjectionObserver()
      : new NoopInjectionObserver();

  const pipeline = new InjectionPipeline(registry, adapters, {
    hookCacheRepo,
    // Agent profile registry — lookup by URL path prefix (agentSource).
    // Adding a new agent only adds a line here. The legacy detectAgent
    // (content-scanning) is kept as fallback for un-prefixed paths.
    agentProfiles: new Map<string, AgentProfile>([
      ["codebuddy", new CodeBuddyProfile()],
      ["claude-code", new ClaudeCodeProfile()],
      ["workbuddy", new WorkbuddyProfile()],
      ["pi", new PiProfile()],
      // ["cursor", new CursorProfile()],
    ]),
    // Legacy fallback: scan system prompt content (for backward compat).
    detectAgent: (() => {
      const agentProfiles: AgentProfile[] = [
        new CodeBuddyProfile(),
        new ClaudeCodeProfile(),
        new WorkbuddyProfile(),
      ];
      return (systemText: string) =>
        agentProfiles.find((p) => p.detect(systemText)) ?? null;
    })(),
  }, observer);

  return { pipeline, registry, hookCacheRepo, clientToolDelivery };
}

/** 把各策略参数里的 apiKey 替换为 `<set>` / ""，用于 hash，不泄露明文。 */
function redactSelectionSecrets(selection: SelectionConfig | undefined): unknown {
  if (!selection) return undefined;
  const strategies: Record<string, unknown> = {};
  for (const [name, params] of Object.entries(selection.strategies ?? {})) {
    const p = (params ?? {}) as unknown as Record<string, unknown>;
    strategies[name] = "apiKey" in p ? { ...p, apiKey: p.apiKey ? "<set>" : "" } : p;
  }
  return { strategies };
}

function getOrBuildBundle(config: ProxyConfig): PipelineBundle {
  const configHash = JSON.stringify({
    injection: config.injection,
    tdai: config.tdai,
    coreSkill: config.coreSkill,
    knowledge: config.knowledge,
    // skillRuntime 决定注册 legacy 还是 selection 的 skill injector（以及
    // allowLlmWrite 影响 <skill_tools> 内容），必须参与 hash —— 否则改了
    // selection.enabled 仍会命中旧 bundle，注册的 injector 与配置不一致。
    // 策略密钥以 set/unset 参与（仍能反映「配上密钥」这一变化），不放明文。
    skillRuntime: config.skillRuntime,
    selection: redactSelectionSecrets(config.selection),
    server: config.server,
  });
  if (cachedBundle && cachedConfigHash === configHash) {
    return cachedBundle;
  }
  cachedBundle = buildPipelineBundle(config);
  cachedConfigHash = configHash;
  return cachedBundle;
}

/**
 * Get or create an InjectionPipeline configured from ProxyConfig.
 * The pipeline is cached and reused for the lifetime of the config.
 */
export function getInjectionPipeline(config: ProxyConfig): InjectionPipeline {
  return getOrBuildBundle(config).pipeline;
}

/**
 * skill 选择启用且策略可用时返回交付器，否则 null（含 injection 未启用 /
 * 未配置 skill injector / 策略不可用而回退 legacy）。与 pipeline 共用同一份 bundle 缓存。
 */
export function getClientToolDelivery(config: ProxyConfig): ClientToolDelivery | null {
  if (!config.injection?.enabled || !(config.injection.injectors ?? []).includes("skill")) return null;
  if (!config.skillRuntime?.selection?.enabled) return null;
  return getOrBuildBundle(config).clientToolDelivery ?? null;
}

/**
 * Drive `prewarmAll` against the same HookRegistry / HookCacheRepo used by
 * the live pipeline. Intended for the session_init hot path: call this once
 * per session immediately after the control plane returns `sessionInfo`.
 *
 * Errors are NEVER thrown — caller can safely `await` without try/catch.
 */
export async function prewarmFromConfig(
  config: ProxyConfig,
  input: PrewarmInput,
  opts?: PrewarmOptions,
): Promise<PrewarmResult> {
  const bundle = getOrBuildBundle(config);
  // No persistence layer or no hooks declaring strategy → noop with empty result.
  if (!bundle.hookCacheRepo) {
    return { cachedHookIds: [], skipped: [], durationMs: 0 };
  }
  try {
    return await prewarmAll(bundle.registry, bundle.hookCacheRepo, input, opts);
  } catch (err) {
    console.warn(
      "[hook-cache] prewarmFromConfig swallowed error:",
      err instanceof Error ? err.message : String(err),
    );
    return { cachedHookIds: [], skipped: [], durationMs: 0 };
  }
}

/**
 * Pure predicate: should the knowledge-tools injector be registered?
 * Exposed for unit tests (registry itself is not publicly introspectable).
 *
 * Conditions (all must hold):
 *   1. `injection.injectors` includes "knowledge"
 *   2. `knowledge.enabled` is true
 *   3. `knowledge.serviceToken` is non-empty
 */
export function shouldRegisterKnowledgeInjector(config: ProxyConfig): boolean {
  return config.injection.injectors.includes("knowledge")
    && config.knowledge.enabled
    && !!config.knowledge.serviceToken;
}

/** Test-only: drop the cached pipeline so the next call rebuilds from config. */
export function __resetInjectionPipelineForTests(): void {
  cachedBundle = null;
  cachedConfigHash = "";
}
