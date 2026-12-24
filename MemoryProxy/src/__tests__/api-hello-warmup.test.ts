import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../config.js";
import { createApp, isConnectionWarmingRequest } from "../server.js";
import type { ProxyConfig } from "../types.js";

function makeConfig(overrides?: Partial<ProxyConfig>): ProxyConfig {
  return {
    ...DEFAULT_CONFIG,
    ...overrides,
    costGuard: {
      ...DEFAULT_CONFIG.costGuard,
      ...overrides?.costGuard,
    },
    injection: overrides?.injection ?? DEFAULT_CONFIG.injection,
  };
}

describe("Claude Code HEAD /api/hello connection warming", () => {
  const originalAccessKeysFile = process.env.TDAI_PROXY_ACCESS_KEYS_FILE;
  const tempDirs: string[] = [];

  afterEach(() => {
    if (originalAccessKeysFile === undefined) {
      delete process.env.TDAI_PROXY_ACCESS_KEYS_FILE;
    } else {
      process.env.TDAI_PROXY_ACCESS_KEYS_FILE = originalAccessKeysFile;
    }
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("isConnectionWarmingRequest", () => {
    it("matches HEAD requests for supported Claude Code prefixes", () => {
      expect(isConnectionWarmingRequest("HEAD", "/api/hello")).toBe(true);
      expect(isConnectionWarmingRequest("head", "/claude-code/api/hello")).toBe(true);
      expect(isConnectionWarmingRequest("HEAD", "/claude-code/default/api/hello")).toBe(true);
      expect(isConnectionWarmingRequest("HEAD", "/claude-code/default/cost-guard/api/hello")).toBe(true);
      expect(isConnectionWarmingRequest("HEAD", "/claude-code/default/cost-guard/pre/api/hello")).toBe(true);
      expect(isConnectionWarmingRequest("HEAD", "/claude-code/default/cost-guard/cheap/api/hello")).toBe(true);
      expect(isConnectionWarmingRequest("HEAD", "/claude-code/default/analyse/api/hello")).toBe(true);
      expect(isConnectionWarmingRequest("HEAD", "/proxy/default/api/hello")).toBe(true);
    });

    it("matches /direct/api/hello only when unauthenticated and rejects arbitrary /direct/* subpaths", () => {
      expect(isConnectionWarmingRequest("HEAD", "/direct/api/hello", new Headers())).toBe(true);
      expect(isConnectionWarmingRequest("HEAD", "/direct/foo/api/hello", new Headers())).toBe(false);
      expect(isConnectionWarmingRequest("HEAD", "/direct/https/api.anthropic.com/api/hello", new Headers())).toBe(
        false,
      );
      expect(
        isConnectionWarmingRequest(
          "HEAD",
          "/direct/api/hello",
          new Headers({ authorization: "Bearer valid-key" }),
        ),
      ).toBe(false);
      expect(
        isConnectionWarmingRequest(
          "HEAD",
          "/direct/api/hello",
          new Headers({ authorization: "MalformedToken" }),
        ),
      ).toBe(false);
      expect(
        isConnectionWarmingRequest(
          "HEAD",
          "/direct/api/hello",
          new Headers({ "x-api-key": "sk-test" }),
        ),
      ).toBe(false);
    });

    it("rejects unknown prefixes, non-HEAD methods, and non-matching paths", () => {
      expect(isConnectionWarmingRequest("HEAD", "/unknown/api/hello")).toBe(false);
      expect(isConnectionWarmingRequest("HEAD", "/unknown/default/api/hello")).toBe(false);
      expect(isConnectionWarmingRequest("HEAD", "/claude-code/default/extra/api/hello")).toBe(false);
      expect(isConnectionWarmingRequest("GET", "/api/hello")).toBe(false);
      expect(isConnectionWarmingRequest("GET", "/claude-code/default/api/hello")).toBe(false);
      expect(isConnectionWarmingRequest("POST", "/claude-code/default/api/hello")).toBe(false);
      expect(isConnectionWarmingRequest("HEAD", "/claude-code/default/xapi/hello")).toBe(false);
      expect(isConnectionWarmingRequest("HEAD", "/claude-code/default/api/hello/extra")).toBe(false);
      expect(isConnectionWarmingRequest("HEAD", "/claude-code/default/v1/messages")).toBe(false);
    });
  });

  describe("createApp routing", () => {
    it("returns 200 with empty body for supported warmup paths and never forwards upstream", async () => {
      delete process.env.TDAI_PROXY_ACCESS_KEYS_FILE;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected upstream"));
      const app = createApp(makeConfig());

      const paths = [
        "/api/hello",
        "/claude-code/default/api/hello",
        "/claude-code/api/hello",
        "/proxy/default/api/hello",
        "/direct/api/hello",
      ];

      for (const path of paths) {
        const res = await app.request(path, { method: "HEAD" });
        expect(res.status, path).toBe(200);
        expect(await res.text(), path).toBe("");
      }

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("returns 404 for unknown prefixes even on HEAD .../api/hello", async () => {
      delete process.env.TDAI_PROXY_ACCESS_KEYS_FILE;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected upstream"));
      const app = createApp(makeConfig());

      const res = await app.request("/unknown/api/hello", { method: "HEAD" });
      expect(res.status).toBe(404);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("forwards authenticated and arbitrary-subpath HEAD /direct/* requests to upstream", async () => {
      delete process.env.TDAI_PROXY_ACCESS_KEYS_FILE;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(null, { status: 204 }));
      const app = createApp(makeConfig());

      const authRes = await app.request("/direct/api/hello", {
        method: "HEAD",
        headers: { authorization: "Bearer test-token" },
      });
      expect(authRes.status).toBe(204);

      const malformedRes = await app.request("/direct/api/hello", {
        method: "HEAD",
        headers: { authorization: "MalformedToken" },
      });
      expect(malformedRes.status).toBe(204);

      const subpathRes = await app.request("/direct/other/api/hello", { method: "HEAD" });
      expect(subpathRes.status).toBe(204);

      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });

    it("supports marker-prefixed /api/hello when markerOptIn is enabled", async () => {
      delete process.env.TDAI_PROXY_ACCESS_KEYS_FILE;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected upstream"));
      const app = createApp(
        makeConfig({
          costGuard: { ...DEFAULT_CONFIG.costGuard, markerOptIn: true },
          injection: {
            ...DEFAULT_CONFIG.injection,
            assetReflection: {
              ...DEFAULT_CONFIG.injection?.assetReflection,
              markerOptIn: true,
            },
          },
        }),
      );

      for (const path of [
        "/claude-code/default/cost-guard/api/hello",
        "/claude-code/default/cost-guard/pre/api/hello",
        "/claude-code/default/cost-guard/cheap/api/hello",
        "/claude-code/default/analyse/api/hello",
      ]) {
        const res = await app.request(path, { method: "HEAD" });
        expect(res.status, path).toBe(200);
        expect(await res.text(), path).toBe("");
      }

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("keeps marker gate 404 when markerOptIn is disabled", async () => {
      delete process.env.TDAI_PROXY_ACCESS_KEYS_FILE;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected upstream"));
      const app = createApp(makeConfig());

      const res = await app.request("/claude-code/default/cost-guard/api/hello", { method: "HEAD" });
      expect(res.status).toBe(404);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("does not expose GET /api/hello", async () => {
      delete process.env.TDAI_PROXY_ACCESS_KEYS_FILE;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected upstream"));
      const app = createApp(makeConfig());

      const res = await app.request("/claude-code/default/api/hello", { method: "GET" });
      expect(res.status).toBe(404);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe("accessKeyMiddleware interaction", () => {
    it("allows unauthenticated warmup on supported paths, rejects unknown/subpath/malformed probes, and preserves authenticated /direct/ passthrough", async () => {
      const dir = mkdtempSync(join(tmpdir(), "memory-proxy-keys-"));
      tempDirs.push(dir);
      const keysFile = join(dir, "keys.txt");
      writeFileSync(keysFile, "valid-proxy-key\n", "utf8");
      process.env.TDAI_PROXY_ACCESS_KEYS_FILE = keysFile;

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(null, { status: 204 }));
      const app = createApp(makeConfig());

      // Supported unauthenticated warmup → 200 locally, no upstream call
      const headRes = await app.request("/claude-code/default/api/hello", { method: "HEAD" });
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe("");

      const directUnauthRes = await app.request("/direct/api/hello", { method: "HEAD" });
      expect(directUnauthRes.status).toBe(200);
      expect(await directUnauthRes.text()).toBe("");
      expect(fetchSpy).not.toHaveBeenCalled();

      // Unknown prefix & arbitrary /direct/* subpath → still require access key (401)
      const unknownRes = await app.request("/unknown/api/hello", { method: "HEAD" });
      expect(unknownRes.status).toBe(401);

      const directSubpathRes = await app.request("/direct/other/api/hello", { method: "HEAD" });
      expect(directSubpathRes.status).toBe(401);

      // Authenticated HEAD /direct/api/hello with invalid or malformed key → 401
      const directBadAuthRes = await app.request("/direct/api/hello", {
        method: "HEAD",
        headers: { authorization: "Bearer wrong-key" },
      });
      expect(directBadAuthRes.status).toBe(401);

      const directMalformedAuthRes = await app.request("/direct/api/hello", {
        method: "HEAD",
        headers: { authorization: "MalformedToken" },
      });
      expect(directMalformedAuthRes.status).toBe(401);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Authenticated HEAD /direct/api/hello with valid key → forwards upstream (204)
      const directAuthRes = await app.request("/direct/api/hello", {
        method: "HEAD",
        headers: { authorization: "Bearer valid-proxy-key" },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(directAuthRes.status).toBe(204);

      // GET /api/hello and model endpoints still require access key (401)
      const getRes = await app.request("/claude-code/default/api/hello", { method: "GET" });
      expect(getRes.status).toBe(401);

      const modelsHeadRes = await app.request("/claude-code/default/v1/models", { method: "HEAD" });
      expect(modelsHeadRes.status).toBe(401);

      const postRes = await app.request("/claude-code/default/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1, messages: [] }),
      });
      expect(postRes.status).toBe(401);
    });
  });
});
