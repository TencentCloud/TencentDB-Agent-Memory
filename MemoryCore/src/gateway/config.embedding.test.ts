import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import { loadGatewayConfig } from "./config.js";

const remote = {
  provider: "openai",
  baseUrl: "https://example.invalid/v1",
  apiKey: "test-key",
  model: "example-model",
  dimensions: 1536,
};

describe("Gateway embedding configuration", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tdai-embedding-"));
    vi.stubEnv("TDAI_GATEWAY_CONFIG", join(dir, "gateway.yaml"));
    vi.stubEnv("TDAI_DATA_DIR", dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(config: Record<string, unknown>) {
    writeFileSync(join(dir, "gateway.yaml"), YAML.stringify(config));
  }

  function load(config: Record<string, unknown>) {
    writeConfig(config);
    return loadGatewayConfig().memory.embedding;
  }

  it("enables a complete top-level config just like memory.embedding", () => {
    const nested = load({ memory: { embedding: remote } });
    expect(nested.enabled).toBe(true);
    expect(load({ embedding: remote })).toEqual(nested);
  });

  it("validates only after merging and preserves nested options", () => {
    const config = load({
      memory: { embedding: { ...remote, dimensions: undefined, timeoutMs: 1234 } },
      embedding: { dimensions: 768, model: "override", sendDimensions: false },
    });
    expect(config).toMatchObject({
      enabled: true, dimensions: 768, model: "override", timeoutMs: 1234, sendDimensions: false,
    });
    expect(config.configError).toBeUndefined();
  });

  it.each(Object.keys(remote))(
    "reports missing %s even when explicitly enabled",
    (field) => {
      const config = load({ embedding: { ...remote, enabled: true, [field]: undefined } });
      expect(config.enabled).toBe(false);
      expect(config.configError).toContain(`Missing: ${field}`);
      expect(config.configError).not.toContain(remote.apiKey);
    },
  );

  it("revalidates provider-specific fields when switching to qclaw", () => {
    const config = load({ memory: { embedding: remote }, embedding: { provider: "qclaw" } });
    expect(config.enabled).toBe(false);
    expect(config.configError).toContain("Missing: proxyUrl");
  });

  it("reports a missing provider when enabled is the only setting", () => {
    const embedding = { enabled: true };
    const expected = { enabled: false, configError: expect.stringContaining("Missing: provider") };
    expect(load({ embedding })).toMatchObject(expected);
    expect(load({ memory: { embedding } })).toMatchObject(expected);
  });

  it("honors the legacy modelCacheDir override and ignores empty or mistyped paths", () => {
    const memory = { embedding: { ...remote, modelCacheDir: "nested" } };
    expect(load({ memory, embedding: { modelCacheDir: "legacy" } }).modelCacheDir).toBe("legacy");
    expect(load({ memory, embedding: { modelCacheDir: "  " } }).modelCacheDir).toBe("nested");
    expect(load({ memory, embedding: { modelCacheDir: 42 } }).modelCacheDir).toBe("nested");
  });

  it("ignores empty or mistyped overrides without losing valid nested values", () => {
    vi.stubEnv("TEST_MISSING_EMBEDDING_KEY", undefined);
    const config = load({
      memory: { embedding: remote },
      embedding: { apiKey: "${TEST_MISSING_EMBEDDING_KEY}", dimensions: "invalid" },
    });
    expect(config).toMatchObject({ ...remote, enabled: true });
  });

  it("keeps defaults and explicit opt-outs disabled without a configuration error", () => {
    const disabled = { enabled: false, configError: undefined };
    expect(load({})).toMatchObject(disabled);
    expect(load({ embedding: {} })).toMatchObject(disabled);
    expect(load({ embedding: { provider: "", apiKey: "" } })).toMatchObject(disabled);
    expect(load({ embedding: { enabled: false } })).toMatchObject(disabled);
    expect(load({ embedding: { enabled: true, provider: "none" } })).toMatchObject(disabled);
    expect(load({ memory: { embedding: remote }, embedding: { enabled: false } })).toMatchObject(disabled);
    expect(load({ memory: { embedding: remote }, embedding: { provider: "none" } })).toMatchObject(disabled);
    expect(load({ embedding: { provider: "openai", enabled: false } })).toMatchObject(disabled);
  });

  it("logs one embedding configuration error at startup without exposing the API key", async () => {
    vi.stubEnv("LOG_PATH", dir);
    vi.stubEnv("TDAI_DEPLOY_MODE", "standalone");
    vi.stubEnv("TDAI_METADATA_MONGO_URI", undefined);
    vi.stubEnv("TDAI_METADATA_SQLITE_BASE_DIR", join(dir, "metadata"));
    writeConfig({ embedding: { enabled: true, apiKey: remote.apiKey } });
    const { TdaiGateway } = await import("./server.js");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const gateway = new TdaiGateway({
      server: { host: "127.0.0.1", port: 0, apiKey: "gateway-test-only" },
      stateBackend: "local",
    });
    try {
      await gateway.start();
      const messages = error.mock.calls
        .map((args) => args.join(" "))
        .filter((message) => message.includes("[EMBEDDING CONFIG ERROR]"));
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("Missing: provider");
      expect(messages[0]).not.toContain(remote.apiKey);
    } finally {
      await gateway.stop();
    }
  });
});
