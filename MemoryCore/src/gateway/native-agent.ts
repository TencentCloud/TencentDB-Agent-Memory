import { buildChatMemoryAssetId } from "../metadata/utils/chat-memory-asset.js";
import type { AssetType } from "../metadata/types.js";
import type { QueryBudget } from "../core/tools/l1-candidate-recall.js";
import type { ApiResponseEnvelope, V2AuthContext } from "./v2-schemas.js";
import {
  type RouteHandler, type V2RouterDeps, errorEnvelope, successEnvelope, handleConversationAdd,
  handleAtomicSearch, handleConversationSearch, handleCoreRead, handleScenarioLs, handleScenarioRead,
} from "./v2-router.js";
import { nativeCapture, nativeMemorySource, nativeVisibleAsset, NativeRejected } from "./antigravity.js";

export function createNativeRoutes(): Record<string, RouteHandler> {
  return {
    "/v3/native/antigravity/binding/check": nativeHandler("probe"),
    "/v3/native/antigravity/binding/resolve": nativeHandler("bind"),
    "/v3/native/antigravity/capture/append": nativeHandler("append"),
    "/v3/native/antigravity/skill/flush": nativeHandler("flush"),
    "/v3/native/antigravity/assets/query": nativeHandler("assets"),
    "/v3/native/antigravity/context": nativeHandler("context"),
  };
}

// Resolve the user once per request, before v3 constructs the isolation scope.
// A caller-supplied ID is an assertion, never a source of authority.
export async function authenticateNative(body: unknown, key: string | string[] | undefined,
  auth: V2AuthContext, requestId: string, deps: V2RouterDeps) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: errorEnvelope(400, "INVALID_NATIVE_REQUEST", requestId) };
  }
  const metadata = await deps.getMetadataService?.(auth.serviceId);
  if (!metadata) return { error: errorEnvelope(503, "METADATA_UNAVAILABLE", requestId) };
  const caller = typeof key === "string" && key && await metadata.verifyAuth(key);
  if (!caller || caller.status !== "active") return { error: errorEnvelope(401, "INVALID_USER", requestId) };
  if ("user_id" in body && body.user_id !== undefined && body.user_id !== caller.user_id) {
    return { error: errorEnvelope(403, "NATIVE_IDENTITY_MISMATCH", requestId) };
  }
  if (await metadata.configParams.getEffectiveParam("team_memory", "enabled") !== "1") {
    return { error: errorEnvelope(403, "TEAM_MEMORY_DISABLED", requestId) };
  }
  deps.getMetadataService = async () => metadata;
  return { body: { ...body, user_id: caller.user_id } };
}

async function optionalNativeRead<T>(read: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([read, timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function nativeHandler(operation: "probe" | "bind" | "append" | "context" | "assets" | "flush"): RouteHandler {
  return async (body, auth, requestId, deps) => {
    const metadata = await deps.getMetadataService?.(auth.serviceId);
    if (!metadata) return errorEnvelope(503, "Metadata unavailable", requestId);
    const input = (body ?? {}) as Record<string, unknown>;
    const enabled = (type: AssetType) => metadata.configParams.isAssetTypeEnabledForUser(input.user_id as string, type);
    const disabled = () => errorEnvelope(403, "ASSET_TYPE_DISABLED", requestId);
    if (operation === "append" || operation === "flush") {
      const skill = operation === "flush" || input.channel === "skill";
      if (!await enabled(skill ? "skill" : "chat_memory")) return disabled();
      if (skill && deps.isNativeSkillAvailable?.() === false) {
        return errorEnvelope(503, "SKILL_SHARED_QUEUE_REQUIRED", requestId);
      }
    }
    const stateless = operation === "assets" && input.session_id === undefined;
    const access = stateless ? "probe" :
      operation === "context" || operation === "assets" || operation === "flush" ? "check" : operation;
    const outcome = await nativeCapture(access,
      body, deps.nativeReceiptRetentionDays, auth.serviceId, requestId, metadata, async (event) => {
      const { user_id, team_id, agent_id, task_id, session_id } = input;
      const target = { user_id, team_id, agent_id, task_id, session_id };
      if (input.channel === "skill") {
        const id = [input.session_id, event.step, event.fragment].join(":");
        const messages = event.role === "tool_pair" ? [
          { role: "tool_call", tool_name: event.tool_name, tool_call_id: id, content: event.content },
          { role: "tool_result", tool_name: event.tool_name, tool_call_id: id, content: event.result },
        ] : [{ role: event.role, content: event.content }];
        const saved = await deps.appendNativeSkill?.({ ...target, space_id: auth.serviceId, messages }, auth, requestId);
        if (!saved || saved.code === 404 || saved.code === 50301) throw new NativeRejected(503, "SKILL_UNAVAILABLE");
        if (saved.code === 40001) throw new NativeRejected(400, "INVALID_SKILL_MESSAGE");
        if (saved.code !== 0 || !saved.data) throw new Error("Skill append unconfirmed");
        return saved.data as Record<string, unknown>;
      }
      const result = await handleConversationAdd({
        ...target, messages: [{ role: event.role, content: event.content }],
      }, auth, requestId, deps);
      if (result.code === 4291) throw new NativeRejected(4291, "MEMORY_LIMIT_EXCEEDED");
      if (result.code === 400 || result.code === 422) throw new NativeRejected(result.code, "INVALID_CHAT_MESSAGE");
      if (result.code === 503) throw new NativeRejected(503, "STORE_UNAVAILABLE");
      const data = result.data as { accepted_ids?: string[] } | undefined;
      if (result.code !== 0 || data?.accepted_ids?.length !== 1) throw new Error("Native L0 write unconfirmed");
      return data.accepted_ids[0];
    });
    if (outcome.code !== 0) return outcome;
    if (operation === "flush") {
      if (!deps.flushNativeSkill) return errorEnvelope(503, "SKILL_UNAVAILABLE", requestId);
      if (input.reason !== undefined && (typeof input.reason !== "string" || input.reason.length > 2000)) {
        return errorEnvelope(400, "INVALID_FLUSH_REASON", requestId);
      }
      const result = await deps.flushNativeSkill({
        space_id: auth.serviceId, user_id: input.user_id, team_id: input.team_id,
        agent_id: input.agent_id, session_id: input.session_id, task_id: input.task_id, reason: input.reason,
      }, auth, requestId);
      if (result.code === 0) return result;
      return errorEnvelope(result.code === 50301 ? 503 : 502, "SKILL_ARCHIVE_FAILED", requestId);
    }
    const readAssetPage = async (limit: number, offset: number) => {
      const types: AssetType[] = ["chat_memory", "skill", "llm_wiki", "code_graph"];
      const allowed = await Promise.all(types.map(enabled));
      const asset_types = types.filter((_, i) => allowed[i]);
      if (!asset_types.length) return { items: [], total: 0, limit, offset };
      const page = await metadata.listAgentFixedAssetsWithDetail({
        asset_types,
        agent_id: input.agent_id as string, apply_visibility_filter: true, touch_usage: false, limit, offset,
      });
      return { items: page.items, total: page.total, limit, offset };
    };
    if (operation === "assets") {
      const { operation: action, limit = 20, offset = 0 } = input;
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
          typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
        return errorEnvelope(400, "INVALID_PAGINATION", requestId);
      }
      let source = deps;
      let asset;
      if (input.asset_id !== undefined) {
        asset = typeof input.asset_id === "string" && await nativeVisibleAsset(metadata, input.agent_id as string, input.asset_id);
        if (!asset) return errorEnvelope(403, "ASSET_NOT_BOUND", requestId);
        if (!await enabled(asset.asset_type)) return disabled();
        if (action === "asset.inspect") return successEnvelope({ asset_id: asset.asset_id, asset_type: asset.asset_type }, requestId);
        if (asset.asset_type !== "chat_memory") return errorEnvelope(400, "EXPECTED_CHAT_MEMORY", requestId);
        const scope = await nativeMemorySource(metadata, input.agent_id as string, input.team_id as string, asset.asset_id, asset);
        if (!scope) return errorEnvelope(403, "ASSET_NOT_BOUND", requestId);
        // Naming the agent's own fixed asset must not widen a task-scoped search.
        // Only borrowed memory belongs to a different task namespace.
        if (scope.agentId !== input.agent_id) {
          source = { ...deps, requestIsolation: { ...scope, sessionId: deps.requestIsolation!.sessionId } };
        }
      }
      if (action === "assets.list") return successEnvelope(await readAssetPage(limit, offset), requestId);
      if (!asset && !await enabled("chat_memory")) return disabled();
      if (action === "memory.find") return handleAtomicSearch({ query: input.query, limit }, auth, requestId, source);
      if (action === "chat.find") return handleConversationSearch({ query: input.query, limit }, auth, requestId, source);
      if (action === "scene.read") {
        if (typeof input.path !== "string" || !/^[\p{L}\p{N}_./ -]+$/u.test(input.path) ||
            input.path.split("/").some(part => !part || part === ".." || part === ".")) return errorEnvelope(400, "INVALID_PATH", requestId);
        return handleScenarioRead({ path: input.path }, auth, requestId, source);
      }
      return errorEnvelope(400, "UNSUPPORTED_ASSET_OPERATION", requestId);
    }
    if (operation !== "context") return outcome;
    if (input.phase !== undefined && input.phase !== "turn" && input.phase !== "startup") {
      return errorEnvelope(400, "INVALID_CONTEXT_PHASE", requestId);
    }

    if (!await enabled("chat_memory")) {
      if (input.include_assets !== true) return disabled();
      return successEnvelope({ asset_page: await readAssetPage(100, 0) }, requestId);
    }
    const startup = input.phase === "startup";
    const cap = startup ? 5000 : 3500;
    const requested = input.read_timeout_ms;
    if (requested !== undefined && (typeof requested !== "number" || !Number.isSafeInteger(requested) || requested < 1)) {
      return errorEnvelope(400, "INVALID_READ_TIMEOUT", requestId);
    }
    const timeoutMs = Math.min(cap, typeof requested === "number" ? requested : startup ? 2000 : 1400);
    const deadline = performance.now() + timeoutMs;
    const remaining = () => Math.max(0, Math.floor(deadline - performance.now()));
    // Allow a completed FTS query to be serialized before the outer deadline.
    // All partitions of this single query can reuse the same embedding.
    const controller = new AbortController();
    const budget: QueryBudget = { signal: controller.signal };
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs - Math.min(150, timeoutMs / 4)));
    const agentId = input.agent_id as string;
    const teamId = input.team_id as string;
    const self = buildChatMemoryAssetId(teamId, agentId);

    async function readContext(source: V2RouterDeps): Promise<ApiResponseEnvelope> {
      if (!startup) {
        return handleAtomicSearch({ query: input.query, limit: 4 }, auth, requestId, source, budget);
      }
      const [profile, scenarios] = await Promise.all([
        handleCoreRead({}, auth, requestId, source), handleScenarioLs({}, auth, requestId, source),
      ]);
      if (profile.code !== 0) return profile;
      if (scenarios.code !== 0) return scenarios;
      return successEnvelope({ profile: profile.data, scenarios: scenarios.data }, requestId);
    }

    const catalog = input.include_assets === true
      ? optionalNativeRead(readAssetPage(100, 0), remaining()) : Promise.resolve(null);
    async function sharedIds(): Promise<string[]> {
      // Prefer a complete catalog, otherwise filter in storage so hundreds of
      // unrelated Skills cannot crowd shared memory out of automatic recall.
      const first = await catalog;
      const ids = new Set<string>();
      for (let offset = 0; remaining() > 0; offset += 100) {
        const page = first && first.total <= first.limit ? first :
          await metadata!.listAgentFixedAssetsWithDetail({
            agent_id: agentId, asset_types: ["chat_memory"], apply_visibility_filter: true,
            touch_usage: false, limit: 100, offset,
          });
        for (const row of page.items) {
          if (row.asset_type === "chat_memory" && row.asset_id !== self) ids.add(row.asset_id);
          if (ids.size === 2) break;
        }
        if (ids.size === 2 || offset + 100 >= page.total) break;
      }
      return [...ids];
    }
    async function sharedContext() {
      const ids = await optionalNativeRead(sharedIds(), remaining());
      if (!ids || !remaining()) return [];
      const sources = await Promise.all(ids.map((assetId) => optionalNativeRead((async () => {
        const scope = await nativeMemorySource(metadata!, agentId, teamId, assetId);
        if (!scope || scope.agentId === agentId || !remaining()) return null;
        // The caller's task scopes its own memory only, just as in explicit asset reads.
        const source = { ...deps, requestIsolation: { ...scope, sessionId: deps.requestIsolation!.sessionId } };
        const response = await readContext(source);
        if (response.code !== 0) return null;
        return { asset_id: assetId, agent_id: scope.agentId, ...(response.data as object) };
      })(), remaining())));
      return sources.filter((source) => source !== null);
    }
    try {
      const [context, assetPage, shared] = await Promise.all([
        optionalNativeRead(readContext(deps), remaining()), catalog, sharedContext(),
      ]);
      if (context && context.code !== 0) return context;
      if (!context && !assetPage && !shared.length) return errorEnvelope(503, "CONTEXT_UNAVAILABLE", requestId);
      return successEnvelope({
        ...(context?.data as object),
        ...(input.include_assets === true ? { asset_page: assetPage } : {}),
        ...(shared.length ? { shared } : {}),
        ...(context ? {} : { context_unavailable: true }),
        ...(budget.signal.aborted && !startup ? { search_degraded: true } : {}),
      }, requestId);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
}
