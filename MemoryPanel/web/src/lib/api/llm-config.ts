/**
 * llm-config.ts — 网关 LLM 配置 API 客户端。
 *
 * 走面板 /api/v1/llm/config（GET/POST），读写官网 tdai-gateway.yaml 的
 * llm 段。配置文件方案继续保留，本接口只是新增的界面配置方式。
 */
import { request, unwrapEnvelope } from './base';
import type { MetaEnvelope } from './types';

/** 网关 LLM 配置（apiKey 在 GET 时为掩码）。 */
export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  timeoutMs: number;
}

export interface LlmConfigGetResult {
  config: LlmConfig | null;
  configPath: string;
  exists: boolean;
  coreService: string;
}

export interface LlmConfigSaveResult {
  config: LlmConfig;
  reloaded: boolean;
  message: string;
  coreService: string;
}

export async function getLlmConfig(): Promise<LlmConfigGetResult> {
  const env = await request<MetaEnvelope<LlmConfigGetResult>>('GET', '/api/v1/llm/config');
  return unwrapEnvelope(env, '获取 LLM 配置失败');
}

export async function saveLlmConfig(config: LlmConfig): Promise<LlmConfigSaveResult> {
  const env = await request<MetaEnvelope<LlmConfigSaveResult>>('POST', '/api/v1/llm/config', config);
  return unwrapEnvelope(env, '保存 LLM 配置失败');
}
