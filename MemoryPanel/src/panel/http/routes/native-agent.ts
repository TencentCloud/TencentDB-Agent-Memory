import type { Hono } from "hono";
import type { PanelDeps } from "../../panel-deps.js";
import { CoreUpstreamError } from "../../domain/errors.js";
import { toKernelCredentials } from "../../kernel/types.js";
import { validatePanelMetaHeaders } from "../middleware/validate-panel-headers.js";
import { respondControlError, respondEnvelope } from "../envelope.js";
import { buildCtx, readJson, okEnvelope } from "./knowledge/common.js";
import { validReadParams } from "./knowledge/read-params.js";

export function registerNativeAgentRoutes(api: Hono, deps: PanelDeps): void {
  for (const operation of ["binding/check", "binding/resolve", "capture/append", "context", "assets/query", "skill/flush"]) {
    const path = "/native/antigravity/" + operation;
    api.post(path, validatePanelMetaHeaders(deps), async (c) => {
      const ctx = buildCtx(c);
      // Core derives the caller from the forwarded user key in the same request.
      // The optional user_id is only an assertion against account changes.
      const body = await readJson(c);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return respondControlError(c, 400, "INVALID_NATIVE_REQUEST");
      }
      if ((body.service_id !== undefined && body.service_id !== ctx.instanceId) ||
          (body.instance_id !== undefined && body.instance_id !== ctx.instanceId)) {
        return respondControlError(c, 403, "NATIVE_IDENTITY_MISMATCH");
      }
      const bindingRequest = operation === "binding/resolve" || operation === "binding/check";
      const native = (fields: Record<string, unknown>) => deps.kernelHttp.postEnvelope("/v3" + path, {
        session_id: body.session_id, team_id: body.team_id, agent_id: body.agent_id, user_id: body.user_id,
        task_id: body.task_id, ...fields,
      }, toKernelCredentials(ctx, {
        timeoutMs: operation === "skill/flush" ? 30_000 : 15_000,
        policy: {
          privateBody: true, requireHttpSuccess: true,
          missingRoute: bindingRequest ? { code: "NATIVE_ROUTE_NOT_FOUND", except: "BINDING_NOT_FOUND" } : undefined,
        },
      }));
      const action = body.operation;
      if (operation === "assets/query" && (action === "skill.read" || action === "kb.tools" || action === "kb.read")) {
        const inspected = await native({ operation: "asset.inspect", asset_id: body.asset_id });
        if (inspected.code !== 0) return respondEnvelope(c, inspected);
        const asset = inspected.data as { asset_id: string; asset_type: string } | null;
        if (!asset || !asset.asset_id || asset.asset_id !== body.asset_id) {
          return respondControlError(c, 403, "ASSET_NOT_BOUND");
        }
        if (action === "skill.read") {
          if (asset.asset_type !== "skill") return respondControlError(c, 400, "EXPECTED_SKILL");
          const params: Record<string, unknown> = { skill_id: asset.asset_id, team_id: body.team_id };
          if (body.path !== undefined) {
            if (typeof body.path !== "string" || !/^[\p{L}\p{N}_./ -]+$/u.test(body.path) ||
                body.path.split("/").some(p => !p || p === ".." || p === ".")) return respondControlError(c, 400, "INVALID_PATH");
            params.path = body.path;
          }
          return respondEnvelope(c, await deps.skillKernel.invoke(body.path ? "files/read" : "get", params, ctx));
        }
        if (asset.asset_type !== "llm_wiki" && asset.asset_type !== "code_graph") return respondControlError(c, 400, "EXPECTED_KNOWLEDGE");
        try {
          const client = deps.knowledgeClientFactory(ctx.instanceId);
          const catalog = await client.listReadTools(asset.asset_id);
          if (catalog?.knowledge_id !== asset.asset_id || !Array.isArray(catalog.tools)) return respondControlError(c, 502, "INVALID_KNOWLEDGE_CATALOG");
          if (action === "kb.tools") return respondEnvelope(c, okEnvelope(c, catalog));
          const tool = catalog.tools.find(t => t.name === body.tool);
          if (!tool || !validReadParams(tool.params, body.params)) return respondControlError(c, 400, "INVALID_KNOWLEDGE_TOOL");
          const data = await client.callReadTool(asset.asset_id, tool.name, body.params);
          return respondEnvelope(c, okEnvelope(c, data));
        } catch (error) {
          // Never forward upstream diagnostics, credentials or tool output.
          if (error instanceof CoreUpstreamError && error.httpStatus >= 400 && error.httpStatus < 500) {
            return respondControlError(c, error.httpStatus, "KNOWLEDGE_REQUEST_REJECTED");
          }
          return respondControlError(c, 503, "KNOWLEDGE_UNAVAILABLE");
        }
      }
      const response = await native({
        event: body.event, events: body.events, event_id: body.event_id, query: body.query, operation: action,
        reason: body.reason, phase: body.phase, limit: body.limit, offset: body.offset, channel: body.channel,
        ...(operation === "context" && body.include_assets === true ? { include_assets: true } : {}),
        ...(operation === "context" && typeof body.read_timeout_ms === "number" ? { read_timeout_ms: body.read_timeout_ms } : {}),
        asset_id: body.asset_id, path: body.path,
      });
      if (bindingRequest) {
        if (response.code === 404 && response.message === "BINDING_NOT_FOUND") return respondEnvelope(c, response);
        const binding = response.data as { user_id?: string; protocol_version?: unknown; capabilities?: unknown } | null;
        if (response.code === 404 || (response.code === 0 && (
          !binding?.user_id || binding.protocol_version !== 1 || !Array.isArray(binding.capabilities) ||
          !binding.capabilities.includes("capture/append")
        ))) {
          return respondControlError(c, 426, "ANTIGRAVITY_CORE_UPGRADE_REQUIRED");
        }
        if (!response.code && binding?.user_id) c.set("resolvedUserId", binding.user_id);
      }
      return respondEnvelope(c, response);
    });
  }
}
