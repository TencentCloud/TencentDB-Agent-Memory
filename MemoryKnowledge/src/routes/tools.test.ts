import { describe, expect, it } from "vitest";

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
    instancePool: { get: () => null },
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
});
