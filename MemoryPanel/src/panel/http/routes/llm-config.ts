/**
 * llm-config.ts — 网关 LLM 配置的面板读写路由。
 *
 * 职责：给官网原生 tdai-gateway.yaml 的 llm 段增加一个「界面编辑」入口，
 * 作为配置文件的补充配置方式（配置文件方案继续保留）。
 *   - GET  /api/v1/llm/config：读 llm 段（apiKey 掩码）+ 配置路径 + core 状态。
 *   - POST /api/v1/llm/config：校验 → 原子写 yaml → 可选重载 → 复验。
 *
 * 设计约束：
 * - 单一事实源就是 tdai-gateway.yaml，不引入任何旁路 JSON/多模型/failover。
 * - 面板仅监听 127.0.0.1，本路由为本地运维配置（读写配置文件），不触碰用户
 *   数据面，故不挂 validatePanelMetaHeaders（dsh 嵌入场景无面板登录态）。
 * - 配置生效方式由部署方决定：设置 PANEL_LLM_RESTART_CMD 则保存后执行该命令
 *   （如 systemctl --user restart tdai-memory-core）；未设置则仅保存并提示需
 *   重启，保证 upstream 后不依赖特定进程管理方式。
 */

import { execSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import type { PanelDeps } from '../../panel-deps.js';
import { respondEnvelope } from '../envelope.js';
import {
  maskApiKey,
  parseLlmConfig,
  renderLlmConfig,
  unmaskApiKey,
  type GatewayLlmConfig,
} from './llm-config-yaml.js';

const reqId = (c: Context): string => c.get('reqId') ?? '';
const ok = <T>(c: Context, data: T) => respondEnvelope(c, { code: 0, message: 'ok', request_id: reqId(c), data });

function configPath(deps: PanelDeps): string {
  const raw = deps.config.llmConfigPath;
  return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
}

function readConfig(c: Context, deps: PanelDeps) {
  const file = configPath(deps);
  if (!existsSync(file)) {
    return ok(c, { config: null, configPath: file, exists: false, coreService: coreStatus() });
  }
  const parsed = parseLlmConfig(readFileSync(file, 'utf8'));
  return ok(c, {
    config: {
      baseUrl: parsed.baseUrl,
      apiKey: maskApiKey(parsed.apiKey),
      model: parsed.model,
      maxTokens: parsed.maxTokens,
      timeoutMs: parsed.timeoutMs,
    },
    configPath: file,
    exists: true,
    coreService: coreStatus(),
  });
}

function coreStatus(): string {
  const cmd = process.env.PANEL_LLM_STATUS_CMD;
  if (!cmd) return 'not-configured';
  try {
    return execSync(cmd, { encoding: 'utf8', timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'] }).trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

function validate(body: Record<string, unknown>): string | null {
  if (typeof body.baseUrl !== 'string' || !/^https?:\/\//.test(body.baseUrl)) return 'baseUrl 必须是 http(s) URL';
  if (typeof body.model !== 'string' || !body.model.trim()) return 'model 不能为空';
  for (const field of ['maxTokens', 'timeoutMs']) {
    const value = body[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return `${field} 必须为正数`;
  }
  return null;
}

function writeAtomic(file: string, content: string): void {
  const tmp = `${file}.panel-tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, file);
}

async function postConfig(c: Context, deps: PanelDeps) {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const invalid = validate(body);
  if (invalid) return respondEnvelope(c, { code: 400, message: invalid, request_id: reqId(c), data: null });

  const file = configPath(deps);
  if (!existsSync(file)) return respondEnvelope(c, { code: 404, message: `配置文件不存在: ${file}`, request_id: reqId(c), data: null });

  const current = parseLlmConfig(readFileSync(file, 'utf8'));
  const next: GatewayLlmConfig = {
    baseUrl: body.baseUrl as string,
    apiKey: unmaskApiKey(body.apiKey as string) ?? current.apiKey,
    model: (body.model as string).trim(),
    maxTokens: body.maxTokens as number,
    timeoutMs: body.timeoutMs as number,
  };
  writeAtomic(file, renderLlmConfig(readFileSync(file, 'utf8'), next));

  const restart = runRestart();
  return ok(c, {
    config: { ...next, apiKey: maskApiKey(next.apiKey) },
    reloaded: restart.reloaded,
    message: restart.message,
    coreService: coreStatus(),
  });
}

function runRestart(): { reloaded: boolean; message: string } {
  const cmd = process.env.PANEL_LLM_RESTART_CMD;
  if (!cmd) return { reloaded: false, message: '配置已保存，重启网关后生效' };
  try {
    execSync(cmd, { encoding: 'utf8', timeout: 30000, stdio: ['pipe', 'pipe', 'pipe'] });
    return { reloaded: true, message: '配置已保存并重载' };
  } catch (err) {
    return { reloaded: false, message: `配置已保存，但重载失败: ${(err as Error).message}` };
  }
}

export function registerLlmConfigRoutes(app: Hono, deps: PanelDeps): void {
  app.get('/llm/config', (c) => readConfig(c, deps));
  app.post('/llm/config', (c) => postConfig(c, deps));
}

