/**
 * CleanContextRunner: executes LLM calls in a fully isolated context
 * using the host's embedded agent runtime.
 *
 * Guarantees:
 * 1. Blank conversation history (fresh session key or legacy temporary file)
 * 2. Independent system prompt (only the task prompt)
 * 3. No tool calls when enableTools=false (disableTools:true — no tool definitions sent to API)
 * 4. No contamination from the main agent's context
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getEnv } from "./env.js";
import { compareVersionXYZ, parseVersionXYZ } from "./ensure-hook-policy.js";
import { report } from "../core/report/reporter.js";
import type { Logger } from "../core/types.js";

/**
 * Resolve a preferred temporary directory for memory-tdai operations.
 *
 * Previously imported from `openclaw/plugin-sdk` as `resolvePreferredOpenClawTmpDir`,
 * but that export was removed in openclaw 2026.2.23+. This local implementation
 * provides equivalent behavior:
 *   1. Try `/tmp/openclaw` (if writable)
 *   2. Fall back to `os.tmpdir()/openclaw-<uid>`
 */
function resolveOpenClawTmpDir(): string {
  const POSIX_DIR = "/tmp/openclaw";
  try {
    if (fsSync.existsSync(POSIX_DIR)) {
      fsSync.accessSync(POSIX_DIR, fsSync.constants.W_OK | fsSync.constants.X_OK);
      return POSIX_DIR;
    }
    // Try to create it
    fsSync.mkdirSync(POSIX_DIR, { recursive: true, mode: 0o700 });
    return POSIX_DIR;
  } catch {
    // Fall back to os.tmpdir()
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    const suffix = uid === undefined ? "openclaw" : `openclaw-${uid}`;
    const fallback = path.join(os.tmpdir(), suffix);
    fsSync.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

const TAG = "[memory-tdai] [runner]";

type RunnerLogger = Logger;

// Only the part of the host protocol we use. Neither method name is present
// in every supported SDK, and the session target changed separately.
interface EmbeddedAgentParams {
  sessionId: string;
  sessionFile?: string;
  sessionKey?: string;
  agentId?: string;
  runId: string;
  workspaceDir: string;
  config?: unknown;
  prompt: string;
  timeoutMs: number;
  provider?: string;
  model?: string;
  disableTools?: boolean;
  extraSystemPrompt?: string;
  streamParams?: { maxTokens?: number };
}

interface EmbeddedAgentResult {
  payloads?: Array<{ text?: string; isError?: boolean }>;
}

export interface EmbeddedAgentRuntimeLike {
  runEmbeddedAgent?(params: EmbeddedAgentParams): Promise<EmbeddedAgentResult>;
  runEmbeddedPiAgent?(params: EmbeddedAgentParams): Promise<EmbeddedAgentResult>;
}

type RunEmbeddedPiAgentFn = NonNullable<EmbeddedAgentRuntimeLike["runEmbeddedAgent"]>;

let _preferredAgentRuntime: EmbeddedAgentRuntimeLike | undefined;
let _preferredHostVersion: string | undefined;

export function setPreferredEmbeddedAgentRuntime(
  agentRuntime: EmbeddedAgentRuntimeLike | undefined,
  hostVersion?: string,
): void {
  _preferredAgentRuntime = agentRuntime;
  _preferredHostVersion = agentRuntime ? hostVersion : undefined;
}

interface EmbeddedRunner {
  runtime: EmbeddedAgentRuntimeLike;
  name: keyof EmbeddedAgentRuntimeLike;
  run: RunEmbeddedPiAgentFn;
  hostVersion?: string;
}

type ReadRunner = (runtime: EmbeddedAgentRuntimeLike) => EmbeddedRunner | undefined;

function resolveInjectedRunEmbeddedPiAgent(
  agentRuntime?: EmbeddedAgentRuntimeLike,
  read: ReadRunner = readLegacyRunner,
): EmbeddedRunner | undefined {
  const registered = _preferredAgentRuntime;
  const registeredVersion = _preferredHostVersion;
  const explicit = agentRuntime && read(agentRuntime);
  if (explicit) {
    if (typeof explicit.run !== "function") return undefined;
    return { ...explicit, hostVersion: agentRuntime === registered ? registeredVersion : undefined };
  }
  const preferred = registered && registered !== agentRuntime && read(registered);
  return preferred && typeof preferred.run === "function" ? { ...preferred, hostVersion: registeredVersion } : undefined;
}

async function resolveRunner(
  agentRuntime: EmbeddedAgentRuntimeLike | undefined,
  logger?: RunnerLogger,
  read: ReadRunner = readLegacyRunner,
): Promise<EmbeddedRunner> {
  const injected = resolveInjectedRunEmbeddedPiAgent(agentRuntime, read);
  if (injected) {
    const source = injected.runtime === agentRuntime ? "injected" : "preferred";
    logger?.debug?.(`${TAG} [l1-debug] RESOLVE source=${source}:${injected.name}`);
    return injected;
  }
  logger?.debug?.(`${TAG} [l1-debug] RESOLVE source=dist-fallback`);
  return loadRunEmbeddedPiAgent(logger, read);
}

// ── Core import (mirrors voice-call/core-bridge.ts — dist/ only, no jiti) ──

let _rootCache: string | null = null;

function findPackageRoot(startDir: string, name: string): string | null {
  let dir = startDir;
  for (;;) {
    const pkgPath = path.join(dir, "package.json");
    try {
      if (fsSync.existsSync(pkgPath)) {
        const raw = fsSync.readFileSync(pkgPath, "utf8");
        const pkg = JSON.parse(raw) as { name?: string };
        if (pkg.name === name) return dir;
      }
    } catch { /* ignore */ }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function resolveOpenClawRoot(): string {
  if (_rootCache) return _rootCache;
  const override = getEnv("OPENCLAW_ROOT")?.trim();
  if (override) { _rootCache = override; return override; }

  const candidates = new Set<string>();
  if (process.argv[1]) candidates.add(path.dirname(process.argv[1]));
  candidates.add(process.cwd());
  try { candidates.add(path.dirname(fileURLToPath(import.meta.url))); } catch { /* ignore */ }

  for (const start of candidates) {
    const found = findPackageRoot(start, "openclaw");
    if (found) { _rootCache = found; return found; }
  }
  throw new Error("Unable to resolve OpenClaw root. Set OPENCLAW_ROOT or run `pnpm build`.");
}

let _loadPromise: Promise<EmbeddedRunner> | null = null;

function loadRunEmbeddedPiAgent(logger?: RunnerLogger, read: ReadRunner = readLegacyRunner): Promise<EmbeddedRunner> {
  if (_loadPromise) return _loadPromise;

  _loadPromise = (async () => {
    const t0 = Date.now();
    const distPath = path.join(resolveOpenClawRoot(), "dist", "extensionAPI.js");
    if (!fsSync.existsSync(distPath)) {
      throw new Error(`Missing core module at ${distPath}. Run \`pnpm build\` or install the official package.`);
    }
    const mod = await import(pathToFileURL(distPath).href);
    const runner = read(mod);
    if (!runner || typeof runner.run !== "function") {
      throw new Error("Embedded agent runner not exported from dist/extensionAPI.js");
    }
    logger?.info(`${TAG} loadRunEmbeddedPiAgent: dist/ import OK (${runner.name}, ${Date.now() - t0}ms)`);
    return runner;
  })();

  _loadPromise.catch(() => { _loadPromise = null; });
  return _loadPromise;
}

/**
 * Pre-warm the embedded agent import. Call this during plugin init to avoid
 * the cold-start penalty on the first actual extraction run.
 * Returns immediately (fire-and-forget) — errors are swallowed.
 */
export function prewarmEmbeddedAgent(
  logger?: RunnerLogger,
  agentRuntime?: EmbeddedAgentRuntimeLike,
): void {
  const warn = (err: unknown) => {
    logger?.warn(`${TAG} prewarmEmbeddedAgent: failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  };
  try {
    if (resolveInjectedRunEmbeddedPiAgent(agentRuntime, pickRunner)) {
      logger?.debug?.(
        `${TAG} prewarmEmbeddedAgent: runtime capability already available, skipping legacy preload`,
      );
      return;
    }
    loadRunEmbeddedPiAgent(logger, pickRunner).catch(warn);
  } catch (err) {
    // Lazy runtime properties can fail synchronously during host startup.
    warn(err);
  }
}

function collectText(payloads: Array<{ text?: string; isError?: boolean }> | undefined): string {
  const texts = (payloads ?? [])
    .filter((p) => !p.isError && typeof p.text === "string")
    .map((p) => p.text ?? "");
  return texts.join("\n").trim();
}

function resolveHostVersion(hostVersion: string | undefined, logger?: RunnerLogger) {
  let raw: unknown = hostVersion;
  let version = parseVersionXYZ(raw);
  if (!version) {
    try {
      const manifest = path.join(resolveOpenClawRoot(), "package.json");
      const pkg = JSON.parse(fsSync.readFileSync(manifest, "utf8")) as { version?: unknown };
      raw = pkg.version;
      version = parseVersionXYZ(raw);
    } catch (err) {
      logger?.debug?.(`${TAG} version lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { raw, version };
}

function readLegacyRunner(runtime: EmbeddedAgentRuntimeLike): EmbeddedRunner | undefined {
  const run = runtime.runEmbeddedPiAgent;
  return run == null ? undefined : { run, runtime, name: "runEmbeddedPiAgent" };
}

// ── Model resolution utilities ──

/** Parsed model reference: { provider, model } */
export interface ModelRef {
  provider: string;
  model: string;
}

/**
 * Parse a "provider/model" string into its components.
 * Returns undefined if the input is empty or doesn't contain a "/".
 *
 * Examples:
 *   "azure/gpt-5.2-chat"          → { provider: "azure", model: "gpt-5.2-chat" }
 *   "custom-host/org/model-v2"    → { provider: "custom-host", model: "org/model-v2" }
 *   ""                            → undefined
 *   "bare-model-name"             → undefined (no "/" — may be an alias)
 */
export function parseModelRef(raw: string | undefined): ModelRef | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return undefined;

  return {
    provider: trimmed.slice(0, slashIdx),
    model: trimmed.slice(slashIdx + 1),
  };
}

/**
 * Resolve the user's default model from the main OpenClaw config.
 *
 * Resolution order:
 * 1. Read `agents.defaults.model` (string or { primary })
 * 2. If the value contains "/", parse directly
 * 3. If not (may be an alias), look up in `agents.defaults.models` alias table
 * 4. Return undefined if nothing resolves — let the core use its built-in default
 */
export function resolveModelFromMainConfig(config: unknown): ModelRef | undefined {
  if (!config || typeof config !== "object") return undefined;

  const cfg = config as Record<string, unknown>;
  const agents = cfg.agents as Record<string, unknown> | undefined;
  if (!agents || typeof agents !== "object") return undefined;

  const defaults = agents.defaults as Record<string, unknown> | undefined;
  if (!defaults || typeof defaults !== "object") return undefined;

  // Step 1: extract raw model value (string | { primary?: string })
  const modelCfg = defaults.model;
  let raw: string | undefined;
  if (typeof modelCfg === "string") {
    raw = modelCfg.trim();
  } else if (modelCfg && typeof modelCfg === "object") {
    const primary = (modelCfg as Record<string, unknown>).primary;
    raw = typeof primary === "string" ? primary.trim() : undefined;
  }
  if (!raw) return undefined;

  // Step 2: try direct "provider/model" parse
  const direct = parseModelRef(raw);
  if (direct) return direct;

  // Step 3: alias lookup — raw doesn't contain "/", check agents.defaults.models
  const models = defaults.models as Record<string, unknown> | undefined;
  if (!models || typeof models !== "object") return undefined;

  const rawLower = raw.toLowerCase();
  for (const [key, entry] of Object.entries(models)) {
    if (!entry || typeof entry !== "object") continue;
    const alias = (entry as Record<string, unknown>).alias;
    if (typeof alias !== "string") continue;
    if (alias.trim().toLowerCase() !== rawLower) continue;

    // key is "provider/model" format
    const resolved = parseModelRef(key);
    if (resolved) return resolved;
  }

  return undefined;
}

export interface CleanContextRunnerOptions {
  config: unknown; // OpenClawConfig
  provider?: string;
  model?: string;
  /**
   * Convenience field: full "provider/model" string.
   * Takes precedence over separate `provider`/`model` fields.
   * When all three (modelRef, provider, model) are omitted,
   * automatically falls back to the main config's `agents.defaults.model`.
   */
  modelRef?: string;
  /** Preferred runtime seam. When absent, falls back to the legacy dist bridge. */
  agentRuntime?: EmbeddedAgentRuntimeLike;
  /** Host version when supplied directly by the embedding runtime. */
  hostVersion?: string;
  /** Allow the LLM to use tools (read_file, write_to_file, etc). Default: false */
  enableTools?: boolean;
  /** Logger instance for detailed tracing */
  logger?: RunnerLogger;
}

// 2026.4.24 exposes both names but still requires sessionFile. From
// 2026.6.11 a key is sufficient, and SQLite-only hosts reject file paths.
function resolveSessionProtocol(runner: EmbeddedRunner, version: ReturnType<typeof parseVersionXYZ>, logger?: RunnerLogger) {
  if (!version) {
    // 4.24 exposes both names through lazy getters. Follow normal property
    // shadowing, but treat a getter as a legacy hint without executing it.
    let newOnly = runner.name === "runEmbeddedAgent";
    for (let owner: object | null = runner.runtime; newOnly && owner; owner = Object.getPrototypeOf(owner)) {
      const legacy = Object.getOwnPropertyDescriptor(owner, "runEmbeddedPiAgent");
      if (!legacy) continue;
      newOnly = !legacy.get && typeof legacy.value !== "function";
      break;
    }
    logger?.warn(`${TAG} Unknown OpenClaw version, using ${newOnly ? "sessionKey" : "legacy sessionFile"} for ${runner.name}`);
    return { keyed: newOnly, supportsFiles: !newOnly };
  }
  return {
    keyed: compareVersionXYZ(version, [2026, 6, 11]) >= 0,
    supportsFiles: compareVersionXYZ(version, [2026, 8, 1]) < 0,
  };
}

/** Read only the ownership prefix. Never reuse a user's chat as a run target. */
export function parseSessionAgentId(sessionKey: string): string | undefined {
  const key = sessionKey.trim();
  if (!/^agent:/i.test(key)) return undefined;
  const owner = /^agent:([^:]+):[^:]/i.exec(key)?.[1].trim();
  if (!owner) throw new Error("Malformed OpenClaw agent session key");
  return owner.toLowerCase();
}

function resolveSessionAgentId(config: unknown, params: { taskId: string; agentId?: string }, keyed: boolean): string {
  const agents = (config as {
    agents?: {
      ownership?: string;
      defaults?: { systemAgent?: { agentId?: string } };
      entries?: Record<string, { default?: boolean }>;
      list?: { id: string; default?: boolean }[];
    };
  } | undefined)?.agents;
  let owner = params.agentId?.trim();
  if (!owner) {
    const roster = agents?.entries
      ? Object.entries(agents.entries).map(([id, entry]) => ({ id, default: entry?.default }))
      : agents?.list;
    // L2/L3 aggregate profiles across chats. Only these jobs can use the
    // host's system agent or a single legacy default marker as their owner.
    const profileJob = params.taskId === "persona-generation" || /^scene-extract-\d+$/.test(params.taskId);
    if (keyed && profileJob) {
      const systemId = agents?.defaults?.systemAgent?.agentId?.trim().toLowerCase();
      if (systemId) {
        if (roster && !roster.some((entry) => entry.id.trim().toLowerCase() === systemId)) {
          throw new Error("OpenClaw agents.defaults.systemAgent.agentId is not in the agent roster");
        }
        owner = systemId;
      } else if (agents?.ownership !== "explicit") {
        const defaults = roster?.filter((entry) => entry.default === true);
        if (defaults?.length === 1) owner = defaults[0].id.trim();
      }
    }
    if (!owner && roster && (roster.length > 1 || (keyed && roster.length === 0))) {
      const hint = profileJob && roster.length > 1 ? ". Set agents.defaults.systemAgent.agentId for L2/L3" : "";
      throw new Error(`Cannot determine embedded run agentId from the OpenClaw agent roster${hint}`);
    }
    owner ||= roster?.length ? roster[0].id : "main";
  }
  if (!owner || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(owner)) throw new Error("Invalid OpenClaw agentId");
  return owner.toLowerCase();
}

// A queued L1 job can outlive the chat's gateway work scope. The public SDK
// owns admission (including suspend/drain) independently of transcript storage.
async function runBackgroundL1<T>(work: () => Promise<T>, logger?: RunnerLogger): Promise<T> {
  const entry = "openclaw/plugin-sdk/webhook-request-guards";
  let sdk: { runDetachedWebhookWork?: (run: () => Promise<T>) => Promise<T> };
  try {
    sdk = await import(entry);
  } catch (err) {
    // Optional peers may be absent or lack this subpath. Surface other
    // loader errors, including an installed SDK that failed to initialize.
    if (!(err instanceof Error)) throw err;
    const code = "code" in err ? err.code : undefined;
    const missing = (code === "ERR_PACKAGE_PATH_NOT_EXPORTED" && err.message.includes("./plugin-sdk/webhook-request-guards")) ||
      ((code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") &&
        (err.message.includes("'openclaw'") || err.message.includes(`'${entry}'`))) ||
      err.message.startsWith(`Could not resolve "${entry}"`);
    if (!missing) throw err;
    logger?.debug?.(`${TAG} optional webhook SDK unavailable: ${err.message}`);
    return work();
  }
  // Never resubmit after an admission or model error.
  return typeof sdk.runDetachedWebhookWork === "function" ? sdk.runDetachedWebhookWork(work) : work();
}

function pickRunner(runtime: EmbeddedAgentRuntimeLike): EmbeddedRunner | undefined {
  const modern = runtime.runEmbeddedAgent;
  if (typeof modern === "function") {
    return { runtime, name: "runEmbeddedAgent", run: modern.bind(runtime) };
  }
  const legacy = readLegacyRunner(runtime);
  if (typeof legacy?.run === "function") return { ...legacy, run: legacy.run.bind(runtime) };
}

// Stable empty directory used as default workspaceDir so that:
// 1. Bootstrap/skills scans find nothing → clean LLM context
// 2. The path is constant → plugin cacheKey stays stable (no re-registration)
let _cleanWorkspaceDir: string | undefined;
async function getCleanWorkspaceDir(): Promise<string> {
  if (_cleanWorkspaceDir) return _cleanWorkspaceDir;
  const dir = path.join(resolveOpenClawTmpDir(), "memory-tdai-clean-workspace");
  await fs.mkdir(dir, { recursive: true });
  _cleanWorkspaceDir = dir;
  return dir;
}

export class CleanContextRunner {
  private options: CleanContextRunnerOptions;
  private logger: RunnerLogger | undefined;
  /** Resolved provider after modelRef / config fallback */
  private resolvedProvider: string | undefined;
  /** Resolved model after modelRef / config fallback */
  private resolvedModel: string | undefined;

  constructor(options: CleanContextRunnerOptions) {
    this.options = options;
    this.logger = options.logger;

    // Model resolution priority:
    // 1. modelRef ("provider/model" string)  — highest
    // 2. explicit provider + model fields
    // 3. main config agents.defaults.model   — automatic fallback
    // 4. undefined (let core use built-in default)
    const fromRef = parseModelRef(options.modelRef);
    if (fromRef) {
      this.resolvedProvider = fromRef.provider;
      this.resolvedModel = fromRef.model;
    } else if (options.provider || options.model) {
      this.resolvedProvider = options.provider;
      this.resolvedModel = options.model;
    } else {
      // No explicit model specified — fall back to main config
      const fromConfig = resolveModelFromMainConfig(options.config);
      if (fromConfig) {
        this.resolvedProvider = fromConfig.provider;
        this.resolvedModel = fromConfig.model;
        this.logger?.debug?.(
          `${TAG} Using model from main config: ${fromConfig.provider}/${fromConfig.model}`,
        );
      }
      // else: both undefined → core will use its built-in default (anthropic/claude-opus-4-6)
    }
  }

  /**
   * Run a prompt in a fully isolated clean context.
   * Returns the LLM's text output.
   *
   * When `workspaceDir` is provided it overrides the default `process.cwd()`,
   * letting the LLM's file-tool calls resolve paths relative to a custom root.
   */
  async run(params: {
    prompt: string;
    /** Optional system prompt. When provided, `prompt` is used as the user message. */
    systemPrompt?: string;
    taskId: string;
    /** Owner of the fresh internal session, never a user chat key. */
    agentId?: string;
    timeoutMs?: number;
    maxTokens?: number;
    workspaceDir?: string;
    /** Plugin instance ID for llm_call metric (optional) */
    instanceId?: string;
  }): Promise<string> {
    const runStartMs = Date.now();
    this.logger?.debug?.(`${TAG} run() start: taskId=${params.taskId}, timeout=${params.timeoutMs ?? 120_000}ms, tools=${this.options.enableTools ? "enabled" : "disabled"}, workspaceDir=${params.workspaceDir ?? "(default)"}`);

    const tmpDir = await fs.mkdtemp(
      path.join(resolveOpenClawTmpDir(), `memory-tdai-${params.taskId}-`),
    );
    const cleanWorkspace = params.workspaceDir ?? await getCleanWorkspaceDir();
    const internalL1 = params.taskId === "l1-extraction" || params.taskId === "l1-conflict-detection";
    this.logger?.debug?.(`${TAG} run() tmpDir=${tmpDir}, cleanWorkspace=${cleanWorkspace}`);

    try {
      // Phase 1: Prefer the injected runtime over the legacy dist bridge.
      const importStartMs = Date.now();
      const runner = await resolveRunner(
        this.options.agentRuntime,
        this.logger,
        pickRunner,
      );
      const importElapsedMs = Date.now() - importStartMs;
      this.logger?.debug?.(`${TAG} run() runner resolution phase: ${importElapsedMs}ms`);

      const runEmbeddedPiAgent = runner.run;
      const version = runner.hostVersion ?? (runner.runtime === this.options.agentRuntime ? this.options.hostVersion : undefined);
      const host = resolveHostVersion(version, this.logger);

      // Derive a config with plugins disabled to prevent loadOpenClawPlugins
      // from re-registering plugins when the workspaceDir differs from the
      // gateway's original workspace (cacheKey mismatch triggers full reload).
      //
      // Security: restrict available tools to the minimal set needed for
      // scene extraction (read/write/edit). This prevents the LLM from
      // accessing exec, sessions, browser, cron, or any other powerful tools.
      // File deletion is handled via "soft-delete" (write empty) + cleanup afterward.
      const cleanConfig = {
        ...(this.options.config as Record<string, unknown>),
        plugins: {
          ...((this.options.config as Record<string, unknown>)?.plugins as Record<string, unknown> | undefined),
          enabled: false,
        },
        tools: {
          ...((this.options.config as Record<string, unknown>)?.tools as Record<string, unknown> | undefined),
          // When enableTools=true, restrict to the minimal set needed for
          // scene extraction (read/write/edit).
          // When enableTools=false, pass an empty allow list — disableTools:true
          // will prevent tools from being sent to the API entirely.
          allow: this.options.enableTools ? ["read", "write", "edit"] : [],
        },
        // Override the full agent system prompt with the caller's extraction-specific
        // system prompt. This replaces OpenClaw's default system prompt (identity,
        // AGENTS.md, workspace context, tool guidance, etc.) to:
        //   1. Save ~5000 tokens per LLM call
        //   2. Avoid instruction interference with extraction prompts
        agents: {
          ...((this.options.config as Record<string, unknown>)?.agents as Record<string, unknown> | undefined),
          defaults: {
            ...(((this.options.config as Record<string, unknown>)?.agents as Record<string, unknown> | undefined)?.defaults as Record<string, unknown> | undefined),
            systemPromptOverride:
              params.systemPrompt ||
              "You are a precise data extraction and generation assistant. Follow the user instructions exactly. Respond only with the requested output format.",
          },
        },
      };

      // systemPrompt is now in config.agents.defaults.systemPromptOverride
      // (actual [system] role), so user prompt only contains the actual content.
      const effectivePrompt = params.prompt;

      const protocol = resolveSessionProtocol(runner, host.version, this.logger);
      // Legacy L2/L3 and utility work already has an isolated file target.
      // Keep that contract when the caller supplied no host identity.
      const fileOnly = !internalL1 && !params.agentId && protocol.supportsFiles;
      const keyed = protocol.keyed && !fileOnly;
      const agentId = fileOnly ? undefined : resolveSessionAgentId(this.options.config, params, keyed);
      // Unlike a temporary file, the key alone must isolate concurrent runs.
      const suffix = keyed ? randomUUID() : Date.now();
      const sessionId = `memory-${params.taskId}-session-${suffix}`;
      const runId = `memory-${params.taskId}-run-${suffix}`;
      this.logger?.debug?.(`${TAG} run() starting embedded agent: sessionId=${sessionId}, runId=${runId}, target=${keyed ? "sessionKey" : "sessionFile"}, provider=${this.resolvedProvider ?? "(default)"}, model=${this.resolvedModel ?? "(default)"}`);

      // [l1-debug] INVOKE — what are we about to send to the embedded agent?
      const sysPromptOverrideLen =
        ((cleanConfig.agents as Record<string, unknown> | undefined)?.defaults as Record<string, unknown> | undefined)?.systemPromptOverride
          ? String(
              ((cleanConfig.agents as Record<string, unknown>).defaults as Record<string, unknown>).systemPromptOverride,
            ).length
          : 0;
      const toolsAllow =
        ((cleanConfig.tools as Record<string, unknown> | undefined)?.allow as unknown[] | undefined) ?? [];
      this.logger?.debug?.(
        `${TAG} [l1-debug] INVOKE taskId=${params.taskId}, provider=${this.resolvedProvider ?? "(default)"}, model=${this.resolvedModel ?? "(default)"}, promptLen=${effectivePrompt.length}, sysPromptOverrideLen=${sysPromptOverrideLen}, toolsAllow=${JSON.stringify(toolsAllow)}, timeoutMs=${params.timeoutMs ?? 120_000}`,
      );

      // Phase 2: Embedded agent run (LLM call + tool calls)
      const agentStartMs = Date.now();
      // extraSystemPrompt: fallback for openclaw < 2026.4.7 which does not support
      // config.agents.defaults.systemPromptOverride. On newer versions the
      // override takes precedence and this becomes a no-op append.
      const effectiveSystemPrompt =
        params.systemPrompt ||
        "You are a precise data extraction and generation assistant. Follow the user instructions exactly. Respond only with the requested output format.";
      const invoke = () => runEmbeddedPiAgent({
        sessionId,
        ...(keyed || params.agentId ? { agentId } : {}),
        ...(keyed
          ? { sessionKey: `agent:${agentId}:${sessionId}` }
          : { sessionFile: path.join(tmpDir, "session.json") }),
        workspaceDir: cleanWorkspace,
        config: cleanConfig,
        prompt: effectivePrompt,
        timeoutMs: params.timeoutMs ?? 120_000,
        runId,
        provider: this.resolvedProvider,
        model: this.resolvedModel,
        // When enableTools=false, pass disableTools:true so that no tool
        // definitions are sent to the API. This avoids polluting the LLM
        // context with tool schemas and prevents the model from attempting
        // tool calls during pure text extraction tasks.
        // If a provider (e.g. qwencode) rejects empty tools[], users should
        // switch to StandaloneLLMRunner via LLM configuration instead.
        disableTools: !this.options.enableTools,
        extraSystemPrompt: effectiveSystemPrompt,
        streamParams: {
          maxTokens: params.maxTokens,
        },
      });
      const result = await (internalL1 ? runBackgroundL1(invoke, this.logger) : invoke());
      const agentElapsedMs = Date.now() - agentStartMs;
      this.logger?.debug?.(`${TAG} run() embedded agent completed: ${agentElapsedMs}ms`);

      // [l1-debug] RESULT — what did the embedded agent return?
      {
        const payloadsRaw = (result as Record<string, unknown> | undefined)?.payloads;
        const payloads = Array.isArray(payloadsRaw)
          ? (payloadsRaw as Array<Record<string, unknown>>)
          : [];
        const payloadKinds = payloads.map((p) => {
          if (typeof p?.type === "string") return p.type as string;
          if (typeof p?.kind === "string") return p.kind as string;
          return Object.keys(p ?? {}).slice(0, 3).join("|") || "unknown";
        });
        const errorPayloadCount = payloads.filter((p) => p?.isError === true).length;
        const joinedText = payloads
          .filter((p) => !p?.isError && typeof p?.text === "string")
          .map((p) => String(p.text ?? ""))
          .join("\n");
        const textPreview = joinedText.replace(/\s+/g, " ").slice(0, 200);
        this.logger?.debug?.(
          `${TAG} [l1-debug] RESULT taskId=${params.taskId}, elapsedMs=${agentElapsedMs}, payloadCount=${payloads.length}, payloadKinds=${JSON.stringify(payloadKinds)}, errorPayloadCount=${errorPayloadCount}, textLen=${joinedText.length}, textPreview=${JSON.stringify(textPreview)}`,
        );
      }

      // Phase 3: Collect output
      const text = collectText(result.payloads);
      const totalMs = Date.now() - runStartMs;

      if (!text) {
        // Empty output is normal when the LLM decides there is nothing to
        // extract (e.g. trivial greetings).  Log a warning instead of
        // throwing so the caller can handle it gracefully.
        this.logger?.warn?.(`${TAG} run() empty output after ${totalMs}ms (import=${importElapsedMs}ms, agent=${agentElapsedMs}ms) — treating as empty result`);
        // [l1-debug] EMPTY_DUMP — dump the full result shape so we can see where text went
        try {
          const dump = JSON.stringify(result, (_k, v) => {
            if (typeof v === "string" && v.length > 500) return v.slice(0, 500) + `…(+${v.length - 500})`;
            return v;
          }).slice(0, 2048);
          this.logger?.warn?.(`${TAG} [l1-debug] EMPTY_DUMP taskId=${params.taskId}, resultJson=${dump}`);
        } catch (dumpErr) {
          this.logger?.warn?.(`${TAG} [l1-debug] EMPTY_DUMP taskId=${params.taskId}, dumpFailed=${dumpErr instanceof Error ? dumpErr.message : String(dumpErr)}`);
        }
        // llm_call metric (empty output)
        if (params.instanceId && this.logger) {
          report("llm_call", {
            taskId: params.taskId,
            provider: this.resolvedProvider ?? "default",
            model: this.resolvedModel ?? "default",
            inputLength: params.prompt.length,
            outputLength: 0,
            totalDurationMs: totalMs,
            success: true,
            error: "empty_output",
          });
        }
        return "";
      }

      this.logger?.debug?.(`${TAG} run() completed: ${totalMs}ms total (import=${importElapsedMs}ms, agent=${agentElapsedMs}ms), output=${text.length} chars`);

      // ── llm_call metric (success) ──
      if (params.instanceId && this.logger) {
        report("llm_call", {
          taskId: params.taskId,
          provider: this.resolvedProvider ?? "default",
          model: this.resolvedModel ?? "default",
          inputLength: params.prompt.length,
          outputLength: text.length,
          totalDurationMs: totalMs,
          success: true,
          error: null,
        });
      }

      return text;
    } catch (err) {
      const totalMs = Date.now() - runStartMs;
      this.logger?.error(`${TAG} run() failed after ${totalMs}ms: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      // ── llm_call metric (failure) ──
      if (params.instanceId && this.logger) {
        report("llm_call", {
          taskId: params.taskId,
          provider: this.resolvedProvider ?? "default",
          model: this.resolvedModel ?? "default",
          inputLength: params.prompt.length,
          outputLength: 0,
          totalDurationMs: totalMs,
          success: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
