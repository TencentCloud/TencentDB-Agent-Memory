/**
 * Frontend half of #2081: on startup with no cached session, the panel calls
 * GET /api/v1/meta/local-admin. On a local (no-IdP, loopback) deployment the
 * backend answers with the default instance's system_admin session and the
 * user lands straight in the app; on remote / IdP deployments the endpoint
 * returns 404/403 and the regular login flow is untouched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoLoginLocalAdmin, clearAuth, readAuth, resumeSession } from '../LoginGate';
import { getPanelSession, setPanelSession } from '@/lib/panelSession';

const ADMIN_USER = {
  user_id: 'usr-admin',
  user_type: 'system_admin',
  username: 'admin',
  display_name: 'Admin',
  auth_provider: 'local',
  external_id: '',
  status: 'active' as const,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
};

const LOCAL_ADMIN_SESSION = {
  authenticated: true,
  instance_id: 'inst-local',
  instance_name: 'Local',
  user: ADMIN_USER,
  user_key: 'sk-mem-local-admin-key',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('local admin auto login (#2081)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearAuth();
    localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearAuth();
    localStorage.clear();
  });

  function mockRoutes(routes: Record<string, () => Response>) {
    fetchMock.mockImplementation(async (input: string) => {
      const handler = routes[input];
      if (!handler) throw new Error(`unexpected fetch: ${input}`);
      return handler();
    });
  }

  it('auto-logs in as the loopback system_admin when no cached session exists', async () => {
    mockRoutes({
      '/api/v1/auth/session': () => jsonResponse({ authenticated: false }),
      '/api/v1/meta/local-admin': () => jsonResponse(LOCAL_ADMIN_SESSION),
    });

    const auth = await resumeSession();

    expect(auth).toMatchObject({
      user_id: 'usr-admin',
      user: 'Admin',
      instance_id: 'inst-local',
      instance_name: 'Local',
      isAdmin: true,
    });
    expect(readAuth()).toEqual(auth);
    expect(getPanelSession()).toMatchObject({
      authMethod: 'user_key',
      instanceId: 'inst-local',
      instanceName: 'Local',
      userKey: 'sk-mem-local-admin-key',
      user: ADMIN_USER,
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/auth/session',
      '/api/v1/meta/local-admin',
    ]);
  });

  it('returns null (login gate) when the endpoint is not available on remote / IdP deployments', async () => {
    mockRoutes({
      '/api/v1/auth/session': () => jsonResponse({ authenticated: false }),
      '/api/v1/meta/local-admin': () => jsonResponse({ authenticated: false }, 404),
    });

    await expect(resumeSession()).resolves.toBeNull();
    expect(getPanelSession()).toBeNull();
    expect(readAuth()).toBeNull();
  });

  it('treats a non-authenticated 200 payload as not logged in', async () => {
    mockRoutes({
      '/api/v1/auth/session': () => jsonResponse({ authenticated: false }),
      '/api/v1/meta/local-admin': () => jsonResponse({ authenticated: false }),
    });

    await expect(autoLoginLocalAdmin()).resolves.toBeNull();
    expect(getPanelSession()).toBeNull();
  });

  it('keeps the IdP session path and never calls local-admin when an IdP session exists', async () => {
    mockRoutes({
      '/api/v1/auth/session': () =>
        jsonResponse({
          authenticated: true,
          instance_id: 'inst-idp',
          user: { ...ADMIN_USER, user_id: 'usr-idp' },
        }),
    });

    const auth = await resumeSession();

    expect(auth).toMatchObject({ user_id: 'usr-idp', instance_id: 'inst-idp', isAdmin: true });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/v1/auth/session']);
    expect(getPanelSession()).toMatchObject({ authMethod: 'idp', instanceId: 'inst-idp', userKey: '' });
  });

  it('keeps the cached user_key session path', async () => {
    setPanelSession({
      authMethod: 'user_key',
      instanceId: 'inst-cached',
      instanceName: 'Cached',
      userKey: 'sk-mem-cached',
      user: ADMIN_USER,
    });
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input !== '/api/v1/meta/auth/verify') throw new Error(`unexpected fetch: ${input}`);
      expect(JSON.parse(String(init?.body))).toEqual({ user_key: 'sk-mem-cached' });
      return jsonResponse({
        code: 0,
        message: 'ok',
        request_id: 'req-1',
        data: { valid: true, user: ADMIN_USER },
      });
    });

    const auth = await resumeSession();

    expect(auth).toMatchObject({ user_id: 'usr-admin', instance_id: 'inst-cached', isAdmin: true });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/v1/meta/auth/verify']);
  });
});
