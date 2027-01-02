import type { Hono } from 'hono';
import { isAllowedSkillAction } from '../../../api/skill-actions.js';
import type { PanelDeps } from '../../../panel-deps.js';
import { validatePanelMetaHeaders } from '../../middleware/validate-panel-headers.js';
import { respondControlError, respondEnvelope } from '../../envelope.js';
import type { MetaCallContext } from '../../../kernel/types.js';
import { resolveCallerUserId } from '../knowledge/common.js';

const CALLER_ID_BOUND_SKILL_ACTIONS = new Set([
  'create',
  'update',
  'patch',
  'files/write',
  'files/remove',
  'extract',
  'conversation/add',
]);

/**
 * 从请求路径中解析 skill action。
 * skill action 可能带二级路径（files/write、files/remove、files/read），
 * 故取 `/skill/` 之后的全部片段。
 */
function readAction(path: string): string {
  const marker = '/skill/';
  const idx = path.indexOf(marker);
  if (idx < 0) return '';
  return path.slice(idx + marker.length);
}

/**
 * 注册 skill 数据面代理：POST /api/v1/skill/{action} → 内核 POST /v3/skill/{action}。
 * 会写入或传递调用者身份的 action 使用已验证的 caller user_id 覆盖请求体身份，
 * 避免缺省值落成 "default" 或由请求体伪造所有者；只读 action 原样透传。
 *
 * 复用 validatePanelMetaHeaders：对 /skill/* 路径 readAction 返回 ''（非 auth/verify），
 * 因此强制要求 X-Tdai-User-Key，与 skill 需要 owner 身份的语义一致。
 */
export function registerSkillProxyRoutes(api: Hono, deps: PanelDeps): void {
  api.post('/skill/*', validatePanelMetaHeaders(deps), async (c) => {
    const action = readAction(c.req.path);
    if (!action || !isAllowedSkillAction(action)) {
      return respondControlError(c, 404, 'UNKNOWN_SKILL_ACTION');
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    } catch {
      body = {};
    }

    const panelMeta = c.get('panelMeta');
    const ctx: MetaCallContext = {
      instanceId: panelMeta.instanceId,
      gatewayEndpoint: panelMeta.gatewayEndpoint,
      gatewayApiKey: panelMeta.gatewayApiKey,
      userKey: panelMeta.userKey,
      reqId: c.get('reqId'),
    };

    if (CALLER_ID_BOUND_SKILL_ACTIONS.has(action)) {
      // 这些写动作会把 user_id 写入所有权、版本作者或抽取归档上下文，只能采信已验证凭证。
      const userId = await resolveCallerUserId(deps, ctx);
      if (!userId) return respondControlError(c, 401, 'INVALID_USER_KEY');
      c.set('resolvedUserId', userId);
      body = { ...body, user_id: userId };
    }

    const envelope = await deps.skillKernel.invoke(action, body, ctx);
    return respondEnvelope(c, envelope);
  });
}
