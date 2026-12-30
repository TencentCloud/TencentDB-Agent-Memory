import { describe, expect, it, vi } from "vitest";

vi.mock("../engines/code/index.js", () => ({
  executeTool: vi.fn(async () => ({ text: "ok", isError: false })),
}));

import { executeTool } from "../engines/code/index.js";

import { createToolsRoutes, type ToolsRouteDeps } from "./tools.js";

function makeApp() {
  const wikiRow = { wiki_id: "wiki-abcdefgh", team_id: "team1", status: "ready", name: "t", summary: null };
  const cgRow = {
    code_graph_id: "cg-abcdefgh",
    team_id: "team1",
    status: "ready",
    repo_name: "repo",
    repo_url: "https://example.test/repo",
    summary: null,
  };
  const deps = {
    wikiService: {
      getById: () => wikiRow,
      get: () => ({ name: "t" }),
      pageLs: () => [],
      pageReadMany: () => [],
    },
    wikiMgr: { search: () => ({ results: [], links: [], count: 0 }) },
    cgService: {
      getById: (_serviceId: string, id: string) => (id === cgRow.code_graph_id ? cgRow : null),
      get: (_serviceId: string, _teamId: string, id: string) =>
        id === cgRow.code_graph_id ? { repo_name: "repo" } : { name: "t" },
      dirFor: () => "/tmp",
    },
    instancePool: { get: () => ({}) },
  } as unknown as ToolsRouteDeps;
  return createToolsRoutes(deps);
}

async function call(body: unknown) {
  const app = makeApp();
  const res = await app.request("/call", {
    method: "POST",
    headers: { "content-type": "application/json", "x-tdai-service-id": "svc1" },
    body: JSON.stringify(body),
  });
  return res;
}

describe("POST /tools/call parameter validation", () => {
  it("rejects a wrongly typed optional param instead of silently falling back to the default", async () => {
    const res = await call({ knowledge_id: "wiki-abcdefgh", tool_name: "search", params: { query: "auth", limit: "5" } });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error?: { message?: string } };
    expect(JSON.stringify(json)).toContain("limit");
  });

  it("rejects a non-array value for a declared array param", async () => {
    const res = await call({ knowledge_id: "wiki-abcdefgh", tool_name: "read_page", params: { refs: "page-1" } });
    expect(res.status).toBe(400);
  });

  it("rejects a call missing a required param", async () => {
    const res = await call({ knowledge_id: "wiki-abcdefgh", tool_name: "search", params: { limit: 5 } });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { message?: string };
    expect(json.message).toContain("params.query is required");
  });

  it("rejects an invalid enum value on the code-graph branch", async () => {
    const res = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "search",
      params: { query: "auth", kind: "any" },
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { message?: string };
    expect(json.message).toContain("params.kind must be one of");
  });

  it("still accepts a well-formed call (regression)", async () => {
    const res = await call({ knowledge_id: "wiki-abcdefgh", tool_name: "search", params: { query: "auth", limit: 5 } });
    expect(res.status).toBe(200);
  });

  it("still accepts a well-formed code-graph call (regression)", async () => {
    const res = await call({ knowledge_id: "cg-abcdefgh", tool_name: "get_info", params: {} });
    expect(res.status).toBe(200);
  });

  it("rejects empty required strings, bad array items and drops undeclared params", async () => {
    const emptyQuery = await call({ knowledge_id: "cg-abcdefgh", tool_name: "search", params: { query: "" } });
    const badRefs = await call({ knowledge_id: "wiki-abcdefgh", tool_name: "read_page", params: { refs: [123] } });
    const extraField = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "search",
      params: { query: "auth", projectPath: "/tmp/other-index" },
    });
    const passed = (vi.mocked(executeTool).mock.calls.at(-1)?.[2] ?? {}) as Record<string, unknown>;
    expect({
      emptyQuery: emptyQuery.status,
      badRefs: badRefs.status,
      extraField: extraField.status,
      forwardedExtra: Object.prototype.hasOwnProperty.call(passed, "projectPath"),
    }).toEqual({ emptyQuery: 400, badRefs: 400, extraField: 200, forwardedExtra: false });
  });

  it("forwards declared files params and treats explicit null consistently", async () => {
    vi.mocked(executeTool).mockClear();
    const wellFormed = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "files",
      params: { includeMetadata: false, maxDepth: 1 },
    });
    expect(wellFormed.status).toBe(200);
    const forwarded = (vi.mocked(executeTool).mock.calls.at(-1)?.[2] ?? {}) as Record<string, unknown>;
    expect(forwarded).toMatchObject({ code_graph_id: "cg-abcdefgh", includeMetadata: false, maxDepth: 1 });

    const badBoolean = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "files",
      params: { includeMetadata: "false" },
    });
    const badInteger = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "files",
      params: { maxDepth: 1.5 },
    });
    expect({ badBoolean: badBoolean.status, badInteger: badInteger.status }).toEqual({ badBoolean: 400, badInteger: 400 });

    const nulls = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "files",
      params: { includeMetadata: null, maxDepth: null, projectPath: "/tmp/other-index" },
    });
    expect(nulls.status).toBe(200);
    const nullForwarded = (vi.mocked(executeTool).mock.calls.at(-1)?.[2] ?? {}) as Record<string, unknown>;
    expect({
      includeMetadata: Object.prototype.hasOwnProperty.call(nullForwarded, "includeMetadata"),
      maxDepth: Object.prototype.hasOwnProperty.call(nullForwarded, "maxDepth"),
      projectPath: Object.prototype.hasOwnProperty.call(nullForwarded, "projectPath"),
    }).toEqual({ includeMetadata: false, maxDepth: false, projectPath: false });
  });

  it("accepts node file-only mode and forwards declared read options", async () => {
    vi.mocked(executeTool).mockClear();
    const fileOnly = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "node",
      params: { file: "src/auth.ts" },
    });
    expect(fileOnly.status).toBe(200);
    const fileOnlyForwarded = (vi.mocked(executeTool).mock.calls.at(-1)?.[2] ?? {}) as Record<string, unknown>;
    expect(fileOnlyForwarded).toMatchObject({ code_graph_id: "cg-abcdefgh", file: "src/auth.ts" });
    expect(Object.prototype.hasOwnProperty.call(fileOnlyForwarded, "symbol")).toBe(false);

    const withReadOptions = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "node",
      params: { file: "src/auth.ts", offset: 12, limit: 40, symbolsOnly: true, projectPath: "/tmp/other-index" },
    });
    expect(withReadOptions.status).toBe(200);
    const forwarded = (vi.mocked(executeTool).mock.calls.at(-1)?.[2] ?? {}) as Record<string, unknown>;
    expect(forwarded).toMatchObject({
      code_graph_id: "cg-abcdefgh",
      file: "src/auth.ts",
      offset: 12,
      limit: 40,
      symbolsOnly: true,
    });
    expect(Object.prototype.hasOwnProperty.call(forwarded, "projectPath")).toBe(false);

    const missingBoth = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "node",
      params: { offset: 1 },
    });
    expect(missingBoth.status).toBe(400);
    expect(JSON.stringify(await missingBoth.json())).toContain("provide at least one");
  });

  it("forwards the declared file disambiguation param on callers/callees/impact", async () => {
    vi.mocked(executeTool).mockClear();
    for (const toolName of ["callers", "callees", "impact"]) {
      const res = await call({
        knowledge_id: "cg-abcdefgh",
        tool_name: toolName,
        params: { symbol: "AuthService", file: "src/auth.ts" },
      });
      expect(res.status).toBe(200);
      const forwarded = (vi.mocked(executeTool).mock.calls.at(-1)?.[2] ?? {}) as Record<string, unknown>;
      expect(forwarded).toMatchObject({ code_graph_id: "cg-abcdefgh", symbol: "AuthService", file: "src/auth.ts" });
    }

    const badFile = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "callers",
      params: { symbol: "AuthService", file: 123 },
    });
    expect(badFile.status).toBe(400);
    expect(JSON.stringify(await badFile.json())).toContain("params.file must be string");
  });

  it("rejects wrongly typed node read options and still drops undeclared fields", async () => {
    vi.mocked(executeTool).mockClear();
    const badOffset = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "node",
      params: { file: "src/auth.ts", offset: "12" },
    });
    const badLimit = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "node",
      params: { file: "src/auth.ts", limit: 1.5 },
    });
    const badSymbolsOnly = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "node",
      params: { file: "src/auth.ts", symbolsOnly: "true" },
    });
    expect({
      badOffset: badOffset.status,
      badLimit: badLimit.status,
      badSymbolsOnly: badSymbolsOnly.status,
    }).toEqual({ badOffset: 400, badLimit: 400, badSymbolsOnly: 400 });
    expect(JSON.stringify(await badOffset.json())).toContain("params.offset must be integer");
    expect(JSON.stringify(await badLimit.json())).toContain("params.limit must be integer");
    expect(JSON.stringify(await badSymbolsOnly.json())).toContain("params.symbolsOnly must be boolean");

    const symbolMode = await call({
      knowledge_id: "cg-abcdefgh",
      tool_name: "node",
      params: { symbol: "AuthService", includeCode: true, projectPath: "/tmp/other-index" },
    });
    expect(symbolMode.status).toBe(200);
    const forwarded = (vi.mocked(executeTool).mock.calls.at(-1)?.[2] ?? {}) as Record<string, unknown>;
    expect(forwarded).toMatchObject({ code_graph_id: "cg-abcdefgh", symbol: "AuthService", includeCode: true });
    expect(Object.prototype.hasOwnProperty.call(forwarded, "projectPath")).toBe(false);
  });

});
