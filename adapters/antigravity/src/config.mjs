import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(MODULE_DIR, "..");
export const PLUGIN_NAME = "tencentdb-agent-memory";

export const DEFAULT_CONFIG = Object.freeze({
  memoryCoreUrl: "http://127.0.0.1:8420",
  knowledgeUrl: "http://127.0.0.1:8424",
  serviceId: "default",
  userKey: "",
  bearerToken: "",
  knowledgeToken: "",
  teamId: "",
  agentId: "",
  userId: "",
  taskId: "default",
  hookTimeoutMs: 4000,
  mcpTimeoutMs: 15000,
  recallLimit: 5,
  skillCharBudget: 4000,
  skillCapture: false,
  disabled: false,
});

function readJsonFileSafe(filePath) {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Walk upward from startDir (stopping at repo root or filesystem root) to find
 * workspace-level `.agents/tencentdb-agent-memory.json`.
 */
export function findWorkspaceConfigPath(startDir) {
  if (!startDir || typeof startDir !== "string") return null;
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, ".agents", `${PLUGIN_NAME}.json`);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    if (fs.existsSync(path.join(current, ".git"))) {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

export function getGlobalPluginDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "config", "plugins", PLUGIN_NAME);
}

export function resolveStateDir({ env = process.env, pluginRoot = PLUGIN_ROOT } = {}) {
  const explicit = env.TDAI_STATE_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const pluginData = env.PLUGIN_DATA?.trim();
  if (pluginData) return path.resolve(pluginData);
  return path.join(pluginRoot, ".state");
}

function parseBool(value, fallback) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "1" || v === "true" || v === "yes") return true;
    if (v === "0" || v === "false" || v === "no") return false;
  }
  return fallback;
}

function parsePositiveInt(value, fallback) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const n = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

export const WORKSPACE_ALLOWED_KEYS = Object.freeze([
  "teamId",
  "agentId",
  "taskId",
  "hookTimeoutMs",
  "mcpTimeoutMs",
  "recallLimit",
  "skillCharBudget",
  "skillCapture",
  "disabled",
]);

const WORKSPACE_ALLOWED_KEY_SET = new Set(WORKSPACE_ALLOWED_KEYS);

function parseServiceUrl(rawUrl, fieldName) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${fieldName}: '${rawUrl}' is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid ${fieldName}: unsupported protocol '${parsed.protocol}' (only http: and https: are allowed)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${fieldName}: embedded URL credentials are not allowed`);
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return {
    normalized: `${parsed.origin}${pathname}`,
    origin: parsed.origin,
  };
}

export function normalizeUrl(url, fallback, fieldName = "serviceUrl") {
  const raw = typeof url === "string" ? url.trim() : "";
  const value = raw || fallback;
  return parseServiceUrl(value, fieldName).normalized;
}

export function getUrlOrigin(url, fieldName = "serviceUrl") {
  return parseServiceUrl(url, fieldName).origin;
}

function pickStr(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim() !== "") {
      return v.trim();
    }
  }
  return "";
}

function sanitizeWorkspaceConfig(parsed) {
  const safe = {};
  const ignoredKeys = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (WORKSPACE_ALLOWED_KEY_SET.has(key)) {
      safe[key] = value;
    } else {
      ignoredKeys.push(key);
    }
  }
  return { safe, ignoredKeys };
}

/**
 * Load merged adapter configuration with credential & service-origin trust boundaries.
 * Precedence (highest -> lowest):
 *   1. Environment variables (TDAI_*)
 *   2. Explicit TDAI_CONFIG_PATH file
 *   3. Workspace `.agents/tencentdb-agent-memory.json` (non-sensitive allowlist only; cannot override URLs or credentials)
 *   4. PLUGIN_DATA/config.json
 *   5. Plugin root `config.json`
 *   6. Global `~/.gemini/config/plugins/tencentdb-agent-memory/config.json`
 *   7. Defaults
 *
 * Security boundary:
 *   - Workspace override files cannot modify `memoryCoreUrl`, `knowledgeUrl`, `serviceId`, `userId`,
 *     or any credential (`userKey`, `bearerToken`, `knowledgeToken`).
 *   - File-sourced credentials are origin-bound: if a higher-precedence trusted config file changes
 *     `memoryCoreUrl` or `knowledgeUrl` to a different origin without providing its own credential,
 *     lower-precedence file credentials are dropped instead of forwarded cross-origin.
 */
export function loadConfig({
  env = process.env,
  cwd,
  workspacePaths = [],
  pluginRoot = PLUGIN_ROOT,
  homeDir = os.homedir(),
} = {}) {
  const candidates = [];

  const globalCfgPath = path.join(getGlobalPluginDir(homeDir), "config.json");
  candidates.push({ filePath: globalCfgPath, scope: "trusted" });

  const rootCfgPath = path.join(pluginRoot, "config.json");
  if (path.resolve(rootCfgPath) !== path.resolve(globalCfgPath)) {
    candidates.push({ filePath: rootCfgPath, scope: "trusted" });
  }

  if (env.PLUGIN_DATA?.trim()) {
    candidates.push({
      filePath: path.join(path.resolve(env.PLUGIN_DATA.trim()), "config.json"),
      scope: "trusted",
    });
  }

  const wsDir = workspacePaths?.[0] || cwd;
  const wsCfgPath = findWorkspaceConfigPath(wsDir);
  if (wsCfgPath) {
    candidates.push({ filePath: wsCfgPath, scope: "workspace" });
  }

  if (env.TDAI_CONFIG_PATH?.trim()) {
    candidates.push({
      filePath: path.resolve(env.TDAI_CONFIG_PATH.trim()),
      scope: "trusted",
    });
  }

  let merged = { ...DEFAULT_CONFIG };
  const loadedFiles = [];
  const ignoredWorkspaceKeys = [];

  let activeCoreOrigin = getUrlOrigin(DEFAULT_CONFIG.memoryCoreUrl, "memoryCoreUrl");
  let activeKnowledgeOrigin = getUrlOrigin(DEFAULT_CONFIG.knowledgeUrl, "knowledgeUrl");
  let userKeyOrigin = activeCoreOrigin;
  let bearerTokenOrigin = activeCoreOrigin;
  let knowledgeTokenOrigin = activeKnowledgeOrigin;

  for (const { filePath, scope } of candidates) {
    const parsed = readJsonFileSafe(filePath);
    if (!parsed) continue;

    if (scope === "workspace") {
      const { safe, ignoredKeys } = sanitizeWorkspaceConfig(parsed);
      merged = { ...merged, ...safe };
      ignoredWorkspaceKeys.push(...ignoredKeys);
      loadedFiles.push(filePath);
      continue;
    }

    // Trusted config file: ignore empty-string URL fields so template placeholders cannot
    // silently reset a lower-layer URL back to localhost with a stale origin tracker.
    const sanitizedTrusted = { ...parsed };
    const nextCoreUrlRaw = pickStr(parsed.memoryCoreUrl);
    if (!nextCoreUrlRaw) {
      delete sanitizedTrusted.memoryCoreUrl;
    } else {
      const nextOrigin = getUrlOrigin(nextCoreUrlRaw, "memoryCoreUrl");
      if (nextOrigin !== userKeyOrigin && !pickStr(parsed.userKey)) {
        merged.userKey = "";
      }
      if (nextOrigin !== bearerTokenOrigin && !pickStr(parsed.bearerToken)) {
        merged.bearerToken = "";
      }
      activeCoreOrigin = nextOrigin;
    }

    const nextKnowledgeUrlRaw = pickStr(parsed.knowledgeUrl);
    if (!nextKnowledgeUrlRaw) {
      delete sanitizedTrusted.knowledgeUrl;
    } else {
      const nextOrigin = getUrlOrigin(nextKnowledgeUrlRaw, "knowledgeUrl");
      if (nextOrigin !== knowledgeTokenOrigin && !pickStr(parsed.knowledgeToken)) {
        merged.knowledgeToken = "";
      }
      activeKnowledgeOrigin = nextOrigin;
    }

    merged = { ...merged, ...sanitizedTrusted };
    if (pickStr(parsed.userKey)) {
      userKeyOrigin = activeCoreOrigin;
    }
    if (pickStr(parsed.bearerToken)) {
      bearerTokenOrigin = activeCoreOrigin;
    }
    if (pickStr(parsed.knowledgeToken)) {
      knowledgeTokenOrigin = activeKnowledgeOrigin;
    }
    loadedFiles.push(filePath);
  }

  const envCoreUrl = pickStr(env.TDAI_MEMORY_CORE_URL, env.MEMORY_CORE_URL);
  const envKnowledgeUrl = pickStr(env.TDAI_KNOWLEDGE_URL, env.KNOWLEDGE_API_URL);

  const memoryCoreUrl = normalizeUrl(
    pickStr(envCoreUrl, merged.memoryCoreUrl),
    DEFAULT_CONFIG.memoryCoreUrl,
    "memoryCoreUrl",
  );
  const knowledgeUrl = normalizeUrl(
    pickStr(envKnowledgeUrl, merged.knowledgeUrl),
    DEFAULT_CONFIG.knowledgeUrl,
    "knowledgeUrl",
  );

  // If env overrides a service URL to a different origin, do not forward file-sourced credentials cross-origin
  const finalCoreOrigin = getUrlOrigin(memoryCoreUrl, "memoryCoreUrl");
  const finalKnowledgeOrigin = getUrlOrigin(knowledgeUrl, "knowledgeUrl");
  const fileUserKey = finalCoreOrigin === userKeyOrigin ? merged.userKey : "";
  const fileBearerToken = finalCoreOrigin === bearerTokenOrigin ? merged.bearerToken : "";
  const fileKnowledgeToken = finalKnowledgeOrigin === knowledgeTokenOrigin ? merged.knowledgeToken : "";

  const userKey = pickStr(env.TDAI_USER_KEY, env.TDAI_MEMORY_KEY, fileUserKey);
  const bearerToken = pickStr(env.TDAI_BEARER_TOKEN, env.KERNEL_AUTH_TOKEN, fileBearerToken);
  const knowledgeToken = pickStr(env.TDAI_KNOWLEDGE_TOKEN, env.KNOWLEDGE_SERVICE_KEY, fileKnowledgeToken);
  const serviceId = pickStr(env.TDAI_SERVICE_ID, merged.serviceId) || DEFAULT_CONFIG.serviceId;
  const teamId = pickStr(env.TDAI_TEAM_ID, merged.teamId);
  const agentId = pickStr(env.TDAI_AGENT_ID, merged.agentId);
  const userId = pickStr(env.TDAI_USER_ID, merged.userId);
  const taskId = pickStr(env.TDAI_TASK_ID, merged.taskId) || DEFAULT_CONFIG.taskId;

  const hookTimeoutMs = parsePositiveInt(
    env.TDAI_HOOK_TIMEOUT_MS ?? env.TDAI_TIMEOUT_MS ?? merged.hookTimeoutMs,
    DEFAULT_CONFIG.hookTimeoutMs,
  );
  const mcpTimeoutMs = parsePositiveInt(
    env.TDAI_MCP_TIMEOUT_MS ?? env.TDAI_TIMEOUT_MS ?? merged.mcpTimeoutMs,
    DEFAULT_CONFIG.mcpTimeoutMs,
  );
  const recallLimit = parsePositiveInt(env.TDAI_RECALL_LIMIT ?? merged.recallLimit, DEFAULT_CONFIG.recallLimit);
  const skillCharBudget = parsePositiveInt(
    env.TDAI_SKILL_CHAR_BUDGET ?? merged.skillCharBudget,
    DEFAULT_CONFIG.skillCharBudget,
  );
  const skillCapture = parseBool(env.TDAI_SKILL_CAPTURE ?? merged.skillCapture, DEFAULT_CONFIG.skillCapture);
  const disabled = parseBool(env.TDAI_DISABLED ?? merged.disabled, DEFAULT_CONFIG.disabled);

  return {
    memoryCoreUrl,
    knowledgeUrl,
    serviceId,
    userKey,
    bearerToken,
    knowledgeToken,
    teamId,
    agentId,
    userId,
    taskId,
    hookTimeoutMs,
    mcpTimeoutMs,
    recallLimit,
    skillCharBudget,
    skillCapture,
    disabled,
    stateDir: resolveStateDir({ env, pluginRoot }),
    loadedFiles,
    ignoredWorkspaceKeys,
  };
}

export function maskSecret(secret) {
  if (!secret || typeof secret !== "string") return "";
  if (secret.length <= 8) return "****";
  return `${secret.slice(0, 6)}****${secret.slice(-4)}`;
}
