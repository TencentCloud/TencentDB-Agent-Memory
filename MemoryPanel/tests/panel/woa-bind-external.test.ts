import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileIdentityStore } from '../../src/panel/auth/identity-store.js';
import { PanelAuthError, PanelAuthService } from '../../src/panel/auth/service.js';
import { MemorySessionStore } from '../../src/panel/auth/session-store.js';
import { InstanceRegistry } from '../../src/panel/config/instance-registry.js';
import { ConsoleLogger } from '../../src/panel/infra/console-logger.js';
import type { MetaKernelPort } from '../../src/panel/kernel/ports/meta-kernel-port.js';

function createAuth(invoke: MetaKernelPort['invoke']) {
  return new PanelAuthService({
    config: {
      userKeyEnabled: true, idpEnabled: true, sessionTtlSeconds: 600, sessionCookieName: 'session',
      sessionSecure: false, sessionSecret: 'test-secret', identityStorePath: '',
      woa: {
        enabled: true, appToken: 'x'.repeat(32), safeMode: false, requireSignature: false,
        appUrl: 'https://panel.test', loginUrl: '', logoutUrl: '', paasId: '', authProvider: 'woa',
        defaultTeamId: 'team-1', defaultRole: 'member',
      },
      taskSource: { enabled: [], tapd: { mcpUrl: '', siteBaseUrl: '' } },
    },
    instances: new InstanceRegistry([
      { instance_id: 'test', name: 'test', gateway_endpoint: 'https://core.test', api_key: 'admin' },
    ]),
    metaKernel: { invoke },
    logger: new ConsoleLogger({ level: 'error', format: 'json' }),
  });
}

describe('completePendingWoaLogin', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    { existing: true, code: 409, message: 'conflict', status: 409 },
    { existing: true, code: 400, message: 'external_id_already_bound: already bound', status: 409 },
    { existing: false, code: 400, message: 'invalid request', status: 502 },
    { existing: true, code: 403, message: 'permission_denied', status: 502 },
    { existing: false, code: 502, message: 'KERNEL_UNAVAILABLE', status: 502 },
    { existing: false, code: 504, message: 'KERNEL_TIMEOUT', status: 502 },
  ])('rejects bind error $code (existing=$existing) and allows retry', async ({ existing, code, message, status }) => {
    const createSession = vi.spyOn(MemorySessionStore.prototype, 'create');
    const save = vi.spyOn(FileIdentityStore.prototype, 'save').mockImplementation(() => {});
    const ok = (data: unknown) => ({ code: 0, message: 'ok', request_id: '', data });
    const user = { user_id: 'usr-1' };
    const userKey = 'test-user-key';
    let accountExists = existing;
    const bind = vi.fn()
      .mockResolvedValueOnce({ code, message, request_id: '', data: null })
      .mockResolvedValue(ok(user));
    const invoke = vi.fn<MetaKernelPort['invoke']>(async (action) => {
      switch (action) {
        case 'auth/verify':
          return ok(accountExists ? { valid: true, user } : { valid: false });
        case 'user/create-with-key':
          accountExists = true;
          return ok({ ...user, default_user_key: userKey });
        case 'user/bind-external':
          return bind();
        case 'team-member/add':
          return ok({});
        default:
          throw new Error(`unexpected action: ${action}`);
      }
    });
    const auth = createAuth(invoke);
    const { token } = await auth.createPendingWoaLogin({ instanceId: 'test', headers: { staffid: '123' } });

    const login = auth.completePendingWoaLogin({ token, userKey });
    await expect(login).rejects.toBeInstanceOf(PanelAuthError);
    await expect(login).rejects.toMatchObject({
      status,
      code: status === 409 ? 'EXTERNAL_AUTH_BIND_CONFLICT' : 'EXTERNAL_AUTH_BIND_FAILED',
    });
    expect(invoke.mock.calls.map(([action]) => action)).toEqual([
      'auth/verify', ...(existing ? [] : ['user/create-with-key']), 'user/bind-external',
    ]);
    expect(save).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(auth.getPendingWoaLogin(token)).not.toBeNull();

    // 首次尝试若已完成建号，重试时同一把 key 会命中存量账号。
    const { session } = await auth.completePendingWoaLogin({ token, userKey });
    expect(bind).toHaveBeenCalledTimes(2);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(session.coreUserId).toBe(user.user_id);
    expect(auth.getPendingWoaLogin(token)).toBeNull();
  });
});
