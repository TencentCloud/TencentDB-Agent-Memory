/**
 * llm-config-yaml.test.ts — 网关 LLM 配置 YAML 读写工具单测。
 * 关注：注释保留、字段精确替换、缺失字段插入、apiKey 掩码与取消掩码。
 */
import { describe, expect, it } from 'vitest';
import {
  maskApiKey,
  parseLlmConfig,
  renderLlmConfig,
  unmaskApiKey,
} from '../src/panel/http/routes/llm-config-yaml.js';

const SAMPLE = `# 顶部注释
deployMode: standalone

# ── LLM ──
llm:
  baseUrl: "https://api.lkeap.cloud.tencent.com/v1"
  apiKey: "\${TDAI_LLM_API_KEY}"   # 环境变量占位
  model: "deepseek-v3.2"
  maxTokens: 32000
  timeoutMs: 300000

memory:
  promptMode: code
`;

describe('parseLlmConfig', () => {
  it('解析 llm 段的 5 个字段', () => {
    const c = parseLlmConfig(SAMPLE);
    expect(c.baseUrl).toBe('https://api.lkeap.cloud.tencent.com/v1');
    expect(c.apiKey).toBe('${TDAI_LLM_API_KEY}');
    expect(c.model).toBe('deepseek-v3.2');
    expect(c.maxTokens).toBe(32000);
    expect(c.timeoutMs).toBe(300000);
  });

  it('字段缺失时回退 core 默认值', () => {
    const c = parseLlmConfig('llm:\n  model: "x"\n');
    expect(c.baseUrl).toBe('https://api.openai.com/v1');
    expect(c.maxTokens).toBe(4096);
  });
});

describe('renderLlmConfig', () => {
  it('精确改写 llm 段且保留其他段与注释', () => {
    const out = renderLlmConfig(SAMPLE, {
      baseUrl: 'https://new.example.com/v1',
      apiKey: 'sk-abcdefghijkl',
      model: 'gpt-4o',
      maxTokens: 8192,
      timeoutMs: 60000,
    });
    expect(out).toContain('# 顶部注释');
    expect(out).toContain('deployMode: standalone');
    expect(out).toContain('memory:\n  promptMode: code');
    expect(out).toContain('  model: "gpt-4o"');
    expect(out).toContain('  maxTokens: 8192');
    expect(out).not.toContain('deepseek-v3.2');
    expect(out).not.toContain('32000');
  });

  it('缺失字段时插入到 llm 段', () => {
    const out = renderLlmConfig('llm:\n  # 说明\n  model: "x"\n', {
      baseUrl: 'https://a.test/v1', apiKey: 'k', model: 'm', maxTokens: 100, timeoutMs: 200,
    });
    expect(out).toContain('  baseUrl: "https://a.test/v1"');
    expect(out).toContain('  # 说明');
  });

  it('无 llm 段时追加', () => {
    const out = renderLlmConfig('deployMode: standalone\n', {
      baseUrl: 'https://a.test/v1', apiKey: 'k', model: 'm', maxTokens: 100, timeoutMs: 200,
    });
    expect(out).toMatch(/\nllm:\n/);
    expect(out).toContain('  model: "m"');
  });
});

describe('apiKey 掩码', () => {
  it('长 key 首尾保留', () => {
    expect(maskApiKey('sk-abcdefghijklmnop')).toBe('sk-a****mnop');
  });
  it('短 key 全掩码', () => {
    expect(maskApiKey('abcd')).toBe('****');
    expect(maskApiKey('')).toBe('');
  });
  it('掩码值视为沿用旧值', () => {
    expect(unmaskApiKey('sk-a****mnop')).toBeNull();
    expect(unmaskApiKey('sk-newkey')).toBe('sk-newkey');
  });
});
