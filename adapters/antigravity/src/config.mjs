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

function normalizeUrl(url, fallback) {
  const raw = typeof url === "string" ? url.trim() : "";
  const value = raw || fallback;
  return value.replace(/\/+$/, "");
}

function pickStr(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim() !== "") {
      return v.trim();
    }
  }
  return "";
}

/**
 * Load merged adapter configuration.
 * Precedence (highest -> lowest):
 *   1. Environment variables (TDAI_*)
 *   2. Explicit TDAI_CONFIG_PATH file
 *   3. Workspace `.agents/tencentdb-agent-memory.json`
 *   4. PLUGIN_DATA/config.json
 *   5. Plugin root `config.json`
 *   6. Global `~/.gemini/config/plugins/tencentdb-agent-memory/config.json`
 *   7. Defaults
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
  candidates.push(globalCfgPath);

  const rootCfgPath = path.join(pluginRoot, "config.json");
  if (path.resolve(rootCfgPath) !== path.resolve(globalCfgPath)) {
    candidates.push(rootCfgPath);
  }

  if (env.PLUGIN_DATA?.trim()) {
    candidates.push(path.join(path.resolve(env.PLUGIN_DATA.trim()), "config.json"));
  }

  const wsDir = workspacePaths?.[0] || cwd;
  const wsCfgPath = findWorkspaceConfigPath(wsDir);
  if (wsCfgPath) {
    candidates.push(wsCfgPath);
  }

  if (env.TDAI_CONFIG_PATH?.trim()) {
    candidates.push(path.resolve(env.TDAI_CONFIG_PATH.trim()));
  }

  let merged = { ...DEFAULT_CONFIG };
  const loadedFiles = [];

  for (const filePath of candidates) {
    const parsed = readJsonFileSafe(filePath);
    if (parsed) {
      merged = { ...merged, ...parsed };
      loadedFiles.push(filePath);
    }
  }

  const memoryCoreUrl = normalizeUrl(
    pickStr(env.TDAI_MEMORY_CORE_URL, env.MEMORY_CORE_URL, merged.memoryCoreUrl),
    DEFAULT_CONFIG.memoryCoreUrl,
  );
  const knowledgeUrl = normalizeUrl(
    pickStr(env.TDAI_KNOWLEDGE_URL, env.KNOWLEDGE_API_URL, merged.knowledgeUrl),
    DEFAULT_CONFIG.knowledgeUrl,
  );

  const userKey = pickStr(env.TDAI_USER_KEY, env.TDAI_MEMORY_KEY, merged.userKey);
  const bearerToken = pickStr(env.TDAI_BEARER_TOKEN, env.KERNEL_AUTH_TOKEN, merged.bearerToken);
  const knowledgeToken = pickStr(env.TDAI_KNOWLEDGE_TOKEN, env.KNOWLEDGE_SERVICE_KEY, merged.knowledgeToken);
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
  };
}

export function maskSecret(secret) {
  if (!secret || typeof secret !== "string") return "";
  if (secret.length <= 8) return "****";
  return `${secret.slice(0, 6)}****${secret.slice(-4)}`;
}
