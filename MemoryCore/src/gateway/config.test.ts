import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { loadGatewayConfig } from "./config.js";

const ENV_KEYS = [
  "TDAI_GATEWAY_CONFIG",
  "TDAI_LLM_MODEL",
  "TDAI_LLM_BASE_URL",
  "TDAI_LLM_API_KEY",
  "TDAI_LLM_PROVIDER",
] as const;

const savedEnv = new Map<string, string | undefined>();
let tmpDir = "";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-gateway-config-"));
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeConfig(body: string): void {
  const file = path.join(tmpDir, "tdai-gateway.yaml");
  fs.writeFileSync(file, body, "utf-8");
  process.env.TDAI_GATEWAY_CONFIG = file;
}

describe("gateway default LLM model", () => {
  // #2102: the fallback used to be gpt-4o, which OpenAI dates for shutdown on
  // 2027-01-14, so a config with no llm.model would stop working on that date.
  it("falls back to a model OpenAI has not dated for shutdown", () => {
    writeConfig('deployMode: standalone\nllm:\n  baseUrl: "https://api.openai.com/v1"\n');

    const config = loadGatewayConfig();

    expect(config.llm.model).toBe("gpt-6-luna");
    expect(config.llm.model).not.toBe("gpt-4o");
  });

  it("lets the config file override the fallback", () => {
    writeConfig('llm:\n  model: "deepseek-v3.2"\n');

    expect(loadGatewayConfig().llm.model).toBe("deepseek-v3.2");
  });

  it("lets TDAI_LLM_MODEL override the config file", () => {
    writeConfig('llm:\n  model: "deepseek-v3.2"\n');
    process.env.TDAI_LLM_MODEL = "deepseek-chat";

    expect(loadGatewayConfig().llm.model).toBe("deepseek-chat");
  });

  it("ships the same model in the standalone template", () => {
    const templatePath = fileURLToPath(
      new URL("../../tdai-gateway.standalone.yaml", import.meta.url),
    );
    const template = YAML.parse(fs.readFileSync(templatePath, "utf-8")) as {
      llm?: { model?: string };
    };

    expect(template.llm?.model).toBe("gpt-6-luna");
  });
});
