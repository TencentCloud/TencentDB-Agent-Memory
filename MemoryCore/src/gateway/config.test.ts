import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadGatewayConfig } from "./config.js";

describe("loadGatewayConfig", () => {
  let originalCwd: string;
  let tempDir: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-gateway-config-"));
    delete process.env.TDAI_GATEWAY_CONFIG;
    delete process.env.TDAI_GATEWAY_PORT;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    delete process.env.TDAI_GATEWAY_CONFIG;
    delete process.env.TDAI_GATEWAY_PORT;
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("fails fast when an explicitly configured file is malformed", () => {
    const configPath = path.join(tempDir, "tdai-gateway.yaml");
    fs.writeFileSync(configPath, "server: [");
    process.env.TDAI_GATEWAY_CONFIG = configPath;

    expect(() => loadGatewayConfig()).toThrow(
      `[tdai-gateway] failed to load config ${configPath}`,
    );
  });

  it("fails fast when an explicitly configured path cannot be read", () => {
    const configPath = path.join(tempDir, "tdai-gateway.yaml");
    process.env.TDAI_GATEWAY_CONFIG = configPath;
    vi.spyOn(fs, "readFileSync").mockImplementation(() => {
      throw Object.assign(new Error("ELOOP: too many symbolic links encountered"), { code: "ELOOP" });
    });

    expect(() => loadGatewayConfig()).toThrow(
      `[tdai-gateway] failed to load config ${configPath} (ELOOP)`,
    );
  });

  it("falls back when an explicitly configured path is missing", () => {
    process.chdir(tempDir);
    fs.writeFileSync(path.join(tempDir, "tdai-gateway.yaml"), "server:\n  port: 9123\n");
    process.env.TDAI_GATEWAY_CONFIG = path.join(tempDir, "missing.yaml");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const config = loadGatewayConfig();

    expect(config.server.port).toBe(9123);
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining("does not exist; falling back"),
    );
  });

  it("warns and falls back when an auto-discovered file is malformed", () => {
    process.chdir(tempDir);
    fs.writeFileSync(path.join(tempDir, "tdai-gateway.yaml"), "server: [");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const config = loadGatewayConfig();

    expect(config.server.port).toBe(8420);
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining("falling back to environment variables"),
    );
  });
});
