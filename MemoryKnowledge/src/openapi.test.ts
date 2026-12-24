import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { isReadonlyPath } from "./middleware/auth.js";
import { createAutoSyncRoutes, type AutoSyncRouteDeps } from "./routes/auto-sync.js";
import { createCodeGraphRoutes, type CodeGraphRouteDeps } from "./routes/code-graph.js";
import { createLlmBindingRoutes, type LlmBindingRouteDeps } from "./routes/llm-binding.js";
import { createToolsRoutes, type ToolsRouteDeps } from "./routes/tools.js";
import { createWikiRoutes, type WikiRouteDeps } from "./routes/wiki.js";

// Mount the five documented route groups without opening a database or starting workers.
const api = new Hono();
api.route("/wiki", createWikiRoutes({} as WikiRouteDeps));
api.route("/code-graph", createCodeGraphRoutes({} as CodeGraphRouteDeps));
api.route("/tools", createToolsRoutes({} as ToolsRouteDeps));
api.route("/internal/llm-binding", createLlmBindingRoutes({} as LlmBindingRouteDeps));
api.route("/", createAutoSyncRoutes({} as AutoSyncRouteDeps));

const spec = parse(readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8"));

function lookupOperation(method: string, path: string) {
  const item = spec.paths[path];
  expect(item, `Missing OpenAPI path: ${path}`).toBeDefined();
  const operation = item[method.toLowerCase()];
  expect(operation, `Missing OpenAPI operation: ${method} ${path}`).toBeDefined();
  return { item, operation };
}

// Covers route registration, operation IDs and access requirements. Payload schemas are unchecked.
describe("Knowledge OpenAPI contract (#2073)", () => {
  it("lists the registered operations with unique operation IDs", () => {
    const operations = Object.keys(spec.paths).flatMap(path =>
      Object.keys(spec.paths[path])
        .filter(method => method !== "parameters")
        .map(method => `${method.toUpperCase()} ${path}`),
    );
    expect(operations.sort()).toEqual(api.routes.map(r => `${r.method} ${r.path}`).sort());
    const ids = api.routes.map(r => lookupOperation(r.method, r.path).operation.operationId);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("matches the service-key middleware when authentication is enabled", () => {
    expect(spec.components.securitySchemes.ServiceKey).toMatchObject({ type: "http", scheme: "bearer" });
    for (const { method, path } of api.routes) {
      const { operation } = lookupOperation(method, path);
      expect(operation.security ?? spec.security, path)
        .toEqual(isReadonlyPath(method, path) ? [] : [{ ServiceKey: [] }]);
    }
  });

  it("requests a tenant header only for tenant-scoped operations", () => {
    // Wiki formats, binding enumeration and both auto-sync handlers operate without a tenant ID.
    const globalPaths = new Set([
      "/wiki/formats", "/internal/llm-binding/list", "/auto-sync/status", "/auto-sync/trigger",
    ]);
    expect(spec.components.parameters.ServiceIdHeader).toMatchObject({
      in: "header", name: "x-tdai-service-id", required: true,
    });
    for (const { method, path } of api.routes) {
      const { item, operation } = lookupOperation(method, path);
      const params = [...(item.parameters ?? []), ...(operation.parameters ?? [])];
      expect(params.some(p => p.$ref === "#/components/parameters/ServiceIdHeader"), path)
        .toBe(!globalPaths.has(path));
    }
  });
});
