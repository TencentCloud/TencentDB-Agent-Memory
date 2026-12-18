/**
 * Tests for issue #766: the MCP HTTP client must send the `x-tdai-service-id`
 * header (tenant identity) that every /v3 endpoint requires, otherwise every
 * MCP `tools/call` fails with 400. When no service id is configured the header
 * is omitted so existing behaviour is preserved.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { SERVICE_ID_HEADER } from "../api-helpers.js";
import { callApi } from "./http-client.js";

const OK = { code: 0, message: "ok", data: { hits: [] } };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function firstCall(fetchMock: ReturnType<typeof vi.fn>): { url: string; headers: Headers } {
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url, headers: new Headers(init.headers as HeadersInit) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("callApi service id header (#766)", () => {
  it("sends x-tdai-service-id when serviceId is configured", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(OK));
    vi.stubGlobal("fetch", fetchMock);

    const data = await callApi(
      { baseUrl: "http://localhost:8421/", serviceId: "svc-tenant-1" },
      "/wiki/search",
      { team_id: "team-a" },
    );

    expect(data).toEqual({ hits: [] });
    const { url, headers } = firstCall(fetchMock);
    expect(url).toBe("http://localhost:8421/v3/wiki/search");
    expect(headers.get(SERVICE_ID_HEADER)).toBe("svc-tenant-1");
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("authorization")).toBeNull();
  });

  it("omits x-tdai-service-id when serviceId is not configured", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(OK));
    vi.stubGlobal("fetch", fetchMock);

    await callApi({ baseUrl: "http://localhost:8421" }, "/code-graph/search", { team_id: "team-a" });

    const { headers } = firstCall(fetchMock);
    expect(headers.has(SERVICE_ID_HEADER)).toBe(false);
  });

  it("sends both the bearer token and the service id header", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(OK));
    vi.stubGlobal("fetch", fetchMock);

    await callApi(
      { baseUrl: "http://localhost:8421", token: "secret-token", serviceId: "svc-tenant-1" },
      "/wiki/search",
      { team_id: "team-a" },
    );

    const { headers } = firstCall(fetchMock);
    expect(headers.get(SERVICE_ID_HEADER)).toBe("svc-tenant-1");
    expect(headers.get("authorization")).toBe("Bearer secret-token");
  });
});
