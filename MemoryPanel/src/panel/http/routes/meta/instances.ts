import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context, Hono } from 'hono';
import type { PanelDeps } from '../../../panel-deps.js';
import type { MetaCallContext } from '../../../kernel/types.js';

/** 本机回环地址（IPv4 / IPv6，含 IPv4-mapped IPv6 形式）。 */
const LOOPBACK_REMOTE_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * 请求是否来自本机回环。取不到连接信息（非 node-server 环境 / 无 socket 的调用）
 * 时按「非本机」处理，宁可回退到手工登录，也不把远端请求误判成本机。
 */
function isLoopbackRequest(c: Context): boolean {
  try {
    const address = getConnInfo(c).remote.address ?? '';
    return LOOPBACK_REMOTE_ADDRESSES.has(address);
  } catch {
    return false;
  }
}

export function registerHealthRoutes(app: Hono): void {
  app.get('/health', (c) => c.json({ status: 'ok' }));
}

export function registerMetaInstanceRoutes(api: Hono, deps: PanelDeps): void {
  api.get('/meta/instances', (c) => {
    return c.json({
      instances: deps.instanceRegistry.listPublic(),
      // 面板级能力开关随实例列表顺带下发（不新增接口）：
      // 「可观测」入口是否开放由部署方通过 PANEL_FEATURE_ANALYTICS_ENABLED 控制，
      // 默认关闭；开启后前端再结合 /api/v1/analytics/config 的 CH 探测结果
      // 决定菜单/路由是否最终可见。
      capabilities: { analyticsEnabled: deps.config.featureAnalyticsEnabled },
    });
  });

  /**
   * 本地自用免登录（#2081）：本地 / 单机部署（未启用 IdP）下首次打开面板无需手工
   * 粘贴 user_key。仅当「未启用 IdP」且「请求来自本机回环」时，用默认实例的
   * admin 凭据（instance api_key）反查并返回 system_admin 会话；远程 / IdP 部署
   * 分别返回 403 / 404，交还原有的 user_key / WOA 登录流程。
   *
   * 返回体里的 user_key 只在「本机回环 + 未启用 IdP」时下发；公开的
   * /meta/instances 列表仍不含 api_key。
   */
  api.get('/meta/local-admin', async (c) => {
    if (deps.config.auth.idpEnabled) {
      return c.json({ authenticated: false }, 404);
    }
    if (!isLoopbackRequest(c)) {
      return c.json({ authenticated: false }, 403);
    }
    const entry = deps.instanceRegistry.listAll()[0];
    if (!entry) {
      return c.json({ authenticated: false }, 404);
    }
    const context: MetaCallContext = {
      instanceId: entry.instance_id,
      gatewayEndpoint: entry.gateway_endpoint,
      gatewayApiKey: entry.api_key,
      reqId: c.get('reqId'),
    };
    const verified = await deps.metaKernel.invoke('auth/verify', { user_key: entry.api_key }, context);
    const data = verified?.data as {
      valid?: boolean;
      user?: { user_id?: string; user_type?: string };
    } | null;
    if (
      verified?.code !== 0 ||
      data?.valid !== true ||
      !data.user ||
      typeof data.user.user_id !== 'string' ||
      data.user.user_type !== 'system_admin'
    ) {
      return c.json({ authenticated: false }, 401);
    }
    return c.json({
      authenticated: true,
      instance_id: entry.instance_id,
      instance_name: entry.name,
      user: data.user,
      user_key: entry.api_key,
    });
  });
}
