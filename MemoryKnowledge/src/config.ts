/**
 * Service configuration — environment variables + config loading.
 *
 * .env is auto-loaded via dotenv on import of this module.
 * All config is loaded from env vars with sensible defaults.
 * LLM config can also be passed explicitly to createKnowledgeModule.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import 'dotenv/config';

/** Expand leading ~/ to the user's home directory. */
function expandHome(filepath: string): string {
  if (filepath.startsWith("~/")) {
    return `${homedir()}${filepath.slice(1)}`;
  }
  return filepath;
}

export interface LlmConfig {
  /**
   * Global default routing when NO per-instance llm_binding exists:
   *   - 'proxy' (default): wiki ingest must go through context_proxy via a
   *     TMC-pushed binding. No silent direct fallback — if a binding is missing,
   *     ingest fails loudly (see resolveLlmConfig / createLlmClient).
   *   - 'custom': use the global baseUrl/apiKey below to call an OpenAI-compatible
   *     endpoint directly (BYO).
   * Per-instance bindings always override this default.
   */
  mode: "proxy" | "custom";
  /** LLM 协议：openai 走 /chat/completions，anthropic 走 /messages。默认 openai（向后兼容）。 */
  protocol: "openai" | "anthropic";
  provider: string;
  apiKey: string;
  model: string;
  baseUrl: string;
  maxTokens: number;
  /** LLM request timeout in ms. Defaults to 1200000 (20min) — reasoning 模型需要更长时间。 */
  timeoutMs: number;
  /**
   * 是否用流式请求(streamText)调用上游。默认 false(非流式)。
   * 个别只接受流式请求的兼容上游需置 true。per-instance binding 不覆盖此字段(部署级开关)。
   */
  stream?: boolean;
}

export interface ClickHouseTelemetryConfig {
  enabled: boolean;
  url: string;
  database: string;
  table: string;
  user: string;
  password: string;
  flushIntervalMs: number;
  flushThreshold: number;
  ttlDays: number;
  requestTimeoutMs: number;
}

export interface McpHttpConfig {
  /** Whether remote Streamable HTTP MCP endpoint is mounted. Disabled by default. */
  enabled: boolean;
  /** Route path for the MCP Streamable HTTP endpoint (default: /mcp). */
  path: string;
}

export interface ServiceConfig {
  /** HTTP server port. */
  port: number;
  /**
   * Service-to-service auth.
   * serviceKey 为空 = 不启用鉴权（向后兼容本地/开发部署）；
   * 非空 = /v3 下除只读白名单外的端点均要求 `Authorization: Bearer <serviceKey>`。
   */
  auth: {
    serviceKey: string;
  };
  /** Data root directory for knowledge assets (git clones, wiki dirs, SQLite). */
  dataDir: string;
  /**
   * SSH 密钥根目录（每用户一对 RSA，clone 时经 GIT_SSH_COMMAND 注入）。
   * 默认 `${dataDir}/ssh-keys` —— 落在已挂载的持久化数据卷内。
   */
  sshKeyDir: string;
  /** SQLite database file path. */
  dbPath: string;
  /** LLM configuration for wiki ingest. */
  llm: LlmConfig;
  /** Log level. */
  logLevel: string;
  /** API route prefix (default: /v3). */
  apiPrefix: string;
  /** Public base URL for service_url generation (e.g. http://10.2.3.4:8421). */
  publicBaseUrl: string;
  /** TMC callback URL for status notifications (empty = no callback). */
  tmcCallbackUrl: string;
  /** Optional ClickHouse request telemetry. Disabled by default. */
  clickhouse: ClickHouseTelemetryConfig;
  /** Optional remote MCP Streamable HTTP transport. Disabled by default. */
  mcp: McpHttpConfig;
}

function env(key: string, fallback: string): string {
  const val = process.env[key];
  return val !== undefined && val !== "" ? val : fallback;
}

function envInt(key: string, fallback: number): number {
  const val = process.env[key];
  if (val === undefined || val === "") return fallback;
  const n = parseInt(val, 10);
  return Number.isNaN(n) ? fallback : n;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

/**
 * 单 wiki 内阶段1 并发 LLM 抽取数。
 * KNOWLEDGE_WIKI_INGEST_CONCURRENCY，默认 3，clamp 1~10。
 */
export function getIngestConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = parseInt(env.KNOWLEDGE_WIKI_INGEST_CONCURRENCY ?? "", 10);
  return clamp(Number.isNaN(raw) ? 3 : raw, 1, 10);
}

/**
 * 全局 LLM 最大并发数（跨所有 wiki 的 extract + merge）。
 * KNOWLEDGE_LLM_GLOBAL_CONCURRENCY，默认 5，clamp 1~20。
 */
export function getGlobalLlmConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = parseInt(env.KNOWLEDGE_LLM_GLOBAL_CONCURRENCY ?? "", 10);
  return clamp(Number.isNaN(raw) ? 5 : raw, 1, 20);
}

/**
 * 单文件·文本档大小上限（字节）。
 * WIKI_TEXT_FILE_MAX_BYTES，默认 512KB，clamp 1KB~100MB。
 *
 * 变量名不加 `KNOWLEDGE_` 前缀：标准部署下 Panel 与 Knowledge 同处 memory-hub 容器、
 * 共用同一份 .env（deploy/global-images/start-memory-hub.sh），两端同名才不会
 * 出现「Panel 放行、KS 拒绝」的割裂。
 */
export function getWikiTextFileMaxBytes(): number {
  return clamp(envInt("WIKI_TEXT_FILE_MAX_BYTES", 512 * 1024), 1024, 100 * 1024 * 1024);
}

/**
 * 单文件·富文档档大小上限（字节），覆盖 docx/xlsx/pptx/pdf 等。
 * WIKI_BINARY_FILE_MAX_BYTES，默认 10MB，clamp 1KB~200MB。
 *
 * KS service 层的落盘兜底上限同样取此值（不区分扩展名），避免出现语义重复的配置项。
 * 按格式的精确校验在路由层 `maxBytesOf()` 完成（含逐 ext 覆盖）。
 */
export function getWikiBinaryFileMaxBytes(): number {
  return clamp(envInt("WIKI_BINARY_FILE_MAX_BYTES", 10 * 1024 * 1024), 1024, 200 * 1024 * 1024);
}

/**
 * 单格式大小上限的**覆盖表**（可选）。
 *
 * 默认按档位取（`WIKI_TEXT_FILE_MAX_BYTES` / `WIKI_BINARY_FILE_MAX_BYTES`），
 * 部署方可对某一种格式单独设限，格式：`WIKI_FILE_MAX_BYTES__<EXT>=<字节数>`。
 * 例：`WIKI_FILE_MAX_BYTES__PDF=20971520` → pdf 放宽到 20MB。
 *
 * 扩展名大小写不敏感（统一转小写匹配），未配置的格式回落到档位默认值。
 * clamp 1KB~200MB，非法值（非数字/越界）按档位默认处理，不阻断启动。
 *
 * 与档位上限共用 `WIKI_` 前缀：两端同处 memory-hub 容器共用一份 .env，
 * 命名规则一致才不会出现「Panel 放行、KS 拒绝」的割裂。
 */
export function getWikiFileMaxBytesOverrides(): Record<string, number> {
  const out: Record<string, number> = {};
  const prefix = "WIKI_FILE_MAX_BYTES__";
  for (const [key, val] of Object.entries(process.env)) {
    if (!key.startsWith(prefix) || val === undefined || val === "") continue;
    const ext = key.slice(prefix.length).trim().toLowerCase();
    // 去掉可能存在的点号（允许 WIKI_FILE_MAX_BYTES__PDF 或 ...__pdf）
    if (!/^[a-z0-9]+$/.test(ext.replace(/^\./, ""))) continue;
    const n = parseInt(val, 10);
    if (Number.isNaN(n)) continue;
    const normalized = ext.replace(/^\./, "");
    if (!normalized) continue;
    out[normalized] = clamp(n, 1024, 200 * 1024 * 1024);
  }
  return out;
}

function envBool(key: string, fallback: boolean): boolean {
  const val = process.env[key];
  if (val === undefined || val === "") return fallback;
  return ["1", "true", "yes", "on"].includes(val.toLowerCase());
}

function validateClickHouseConfig(config: ClickHouseTelemetryConfig): void {
  if (!config.enabled) return;
  if (!config.url) throw new Error("KNOWLEDGE_CLICKHOUSE_URL is required when telemetry is enabled");
  const url = new URL(config.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("KNOWLEDGE_CLICKHOUSE_URL must use http or https");
  }
  const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
  if (!identifier.test(config.database)) throw new Error("Invalid KNOWLEDGE_CLICKHOUSE_DATABASE");
  if (!identifier.test(config.table)) throw new Error("Invalid KNOWLEDGE_CLICKHOUSE_TABLE");
  if (config.flushIntervalMs < 100) throw new Error("KNOWLEDGE_CLICKHOUSE_FLUSH_INTERVAL_MS must be >= 100");
  if (config.flushThreshold < 1) throw new Error("KNOWLEDGE_CLICKHOUSE_FLUSH_THRESHOLD must be >= 1");
  if (config.ttlDays < 0) throw new Error("KNOWLEDGE_CLICKHOUSE_TTL_DAYS must be >= 0");
  if (config.requestTimeoutMs < 100) throw new Error("KNOWLEDGE_CLICKHOUSE_REQUEST_TIMEOUT_MS must be >= 100");
}

function normalizeRoutePath(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const normalized = withLeading.length > 1 ? withLeading.replace(/\/+$/, "") : withLeading;
  if (normalized.includes("*") || normalized.includes(":")) {
    throw new Error(`Invalid KNOWLEDGE_MCP_HTTP_PATH "${raw}": wildcard (*) and param (:) segments are not allowed`);
  }
  return normalized;
}

/**
 * Load service configuration from environment variables.
 */
export function loadConfig(): ServiceConfig {
  const clickhouse: ClickHouseTelemetryConfig = {
    enabled: envBool("KNOWLEDGE_CLICKHOUSE_ENABLED", false),
    url: env("KNOWLEDGE_CLICKHOUSE_URL", ""),
    database: env("KNOWLEDGE_CLICKHOUSE_DATABASE", "default"),
    table: env("KNOWLEDGE_CLICKHOUSE_TABLE", "tool_call_logs"),
    user: env("KNOWLEDGE_CLICKHOUSE_USER", "default"),
    password: env("KNOWLEDGE_CLICKHOUSE_PASSWORD", ""),
    flushIntervalMs: envInt("KNOWLEDGE_CLICKHOUSE_FLUSH_INTERVAL_MS", 5000),
    flushThreshold: envInt("KNOWLEDGE_CLICKHOUSE_FLUSH_THRESHOLD", 50),
    ttlDays: envInt("KNOWLEDGE_CLICKHOUSE_TTL_DAYS", 90),
    requestTimeoutMs: envInt("KNOWLEDGE_CLICKHOUSE_REQUEST_TIMEOUT_MS", 5000),
  };
  validateClickHouseConfig(clickhouse);

  const dataDir = expandHome(env("KNOWLEDGE_DATA_DIR", "./data"));

  return {
    port: envInt("PORT", 8421),
    auth: {
      serviceKey: env("KNOWLEDGE_SERVICE_KEY", ""),
    },
    dataDir,
    // 未显式配置 → 落在数据卷内，随 /data/knowledge 一起持久化。
    sshKeyDir: expandHome(env("KNOWLEDGE_SSH_KEY_DIR", join(dataDir, "ssh-keys"))),
    dbPath: expandHome(env("KNOWLEDGE_DB_PATH", "./data/knowledge.db")),
    logLevel: env("LOG_LEVEL", "debug"),
    apiPrefix: env("API_PREFIX", "/v3"),
    publicBaseUrl: env("KNOWLEDGE_PUBLIC_BASE_URL", ""),
    tmcCallbackUrl: env("TMC_CALLBACK_URL", ""),
    clickhouse,
    mcp: {
      enabled: envBool("KNOWLEDGE_MCP_HTTP_ENABLED", false),
      path: normalizeRoutePath(env("KNOWLEDGE_MCP_HTTP_PATH", "/mcp"), "/mcp"),
    },
    llm: {
      mode: env("LLM_MODE", "proxy") === "custom" ? "custom" : "proxy",
      protocol: env("LLM_PROTOCOL", "openai") === "anthropic" ? "anthropic" : "openai",
      provider: env("LLM_PROVIDER", "custom"),
      apiKey: env("LLM_API_KEY", ""),
      model: env("LLM_MODEL", "Memory-Model"),
      baseUrl: env("LLM_BASE_URL", ""),
      maxTokens: envInt("LLM_MAX_TOKENS", 32768),
      timeoutMs: envInt("LLM_TIMEOUT_MS", 1200000),
      stream: process.env.LLM_STREAM === "true",
    },
  };
}
