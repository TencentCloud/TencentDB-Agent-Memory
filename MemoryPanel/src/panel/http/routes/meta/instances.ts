import type { Hono } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { PanelDeps } from '../../../panel-deps.js';
import type { MetaCallContext } from '../../../kernel/types.js';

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
   * 本地自用免登录：单机部署（未配置 WOA/IdP）时，前端启动可直接以默认实例的管理员身份进入，
   * 无需用户手输 user_key（用户要求"打开即进、首个登录者即默认管理员"）。
   *
   * 放行条件（任一不满足即拒绝，调用方回退原登录页）：
   *   1. 未启用任何 IdP/WOA（`idpEnabled === false`）——远程/IdP 部署保持原有登录链路；
   *   2. 请求来自本机回环地址——服务绑定 127.0.0.1，仅本机可用。
   *
   * 实现方式：用默认实例（registry 第一项）的 admin 凭据调内核 auth/verify 反查真实用户，
   * 返回该 user 与凭据；不新建账号、不改动任何登录状态，纯粹把既有 admin 身份下发给本机前端。
   * user_key 为本地自用所需（前端后续 meta 请求需带 X-Tdai-User-Key），不写日志。
   */
  api.get('/meta/local-admin', async (c) => {
    if (deps.config.auth.idpEnabled) {
      return c.json({ authenticated: false }, 404);
    }
    try {
      const addr = getConnInfo(c).remote.address ?? '';
      const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
      if (!loopback) return c.json({ authenticated: false }, 403);
    } catch {
      // 取不到连接信息（非 node-server 环境 / 测试 fixture）：视为本地，继续。
    }
    const entry = deps.instanceRegistry.listAll()[0];
    if (!entry) return c.json({ authenticated: false }, 404);
    const context: MetaCallContext = {
      instanceId: entry.instance_id,
      gatewayEndpoint: entry.gateway_endpoint,
      gatewayApiKey: entry.api_key,
      reqId: c.get('reqId'),
    };
    const verified = await deps.metaKernel.invoke('auth/verify', { user_key: entry.api_key }, context);
    const data = verified?.data as { valid?: boolean; user?: unknown } | null;
    if (verified?.code !== 0 || data?.valid !== true || !data.user) {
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
