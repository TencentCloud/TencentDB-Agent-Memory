import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InstanceRegistry } from '../../src/panel/config/instance-registry.js';
import { registerNativeAgentRoutes } from '../../src/panel/http/routes/native-agent.js';
import { FetchKernelHttpAdapter } from '../../src/panel/kernel/adapters/fetch-kernel-http-adapter.js';
import { FetchMetaKernelAdapter } from '../../src/panel/kernel/adapters/fetch-meta-kernel-adapter.js';
import { FetchSkillKernelAdapter } from '../../src/panel/kernel/adapters/fetch-skill-kernel-adapter.js';
import { HttpKnowledgeClient } from '../../src/panel/kernel/adapters/http-knowledge-client.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';

const entry = {
  instance_id: 'one', name: 'instance', gateway_endpoint: 'https://core.test', api_key: 'gateway-secret',
};
const target = { team_id: 'team', agent_id: 'own', session_id: 'agy-00000000-1234-4567-8567-000000000001' };
const binding = { ...target, user_id: "alice", protocol_version: 1, capabilities: ['context', 'capture/append'] };
const response = (data: unknown, code = 0, message = 'ok', status = code || 200) =>
  Response.json({ code, data, message }, { status });

/** Exercise Hono, instance headers and real HTTP adapters. Only the two upstreams are stubbed. */
function panel(factory?: PanelDeps["knowledgeClientFactory"]) {
  const log = vi.fn();
  const kernelHttp = new FetchKernelHttpAdapter({ info: log, warn: log } as never);
  const app = new Hono();
  registerNativeAgentRoutes(app, {
    instanceRegistry: new InstanceRegistry([entry]),
    kernelHttp,
    metaKernel: new FetchMetaKernelAdapter(kernelHttp, 1000),
    skillKernel: new FetchSkillKernelAdapter(kernelHttp, 1000),
    knowledgeClientFactory: factory ?? ((serviceId: string) =>
      new HttpKnowledgeClient({ baseUrl: 'https://knowledge.test', authToken: 'ks-secret', serviceId })),
  } as PanelDeps);
  const upstream = vi.fn<(path: string, data: Record<string, unknown>, headers: Headers) => Response>();
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const data = JSON.parse(init.body as string);
    // No preflight to /meta/auth/verify. Emulate the native Core caller check.
    expect(path).not.toBe('/v3/meta/auth/verify');
    const key = new Headers(init.headers).get('x-tdai-user-key');
    if (path.startsWith('/v3/native/')) {
      if (key === 'expired') return response(null, 401, 'INVALID_USER');
      if (data.user_id && data.user_id !== (key === 'bob-key' ? 'bob' : 'alice'))
        return response(null, 403, 'NATIVE_IDENTITY_MISMATCH');
    }
    return upstream(path, data, new Headers(init.headers));
  });
  function request(route: string, body: object = {}, key = 'alice-key', instance = 'one') {
    return app.request('/native/antigravity/' + route, {
      method: 'POST',
      headers: { 'X-Tdai-Service-Id': instance, 'X-Tdai-User-Key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...target, ...body }),
    });
  }
  return { request, upstream, log };
}

afterEach(() => vi.unstubAllGlobals());

describe('Antigravity native boundaries', () => {
  it('forwards the opt-in catalog only on an authenticated context read', async () => {
    const { request, upstream } = panel();
    upstream.mockImplementation(() => response({ items: [], asset_page: { items: [], total: 0 } }));
    const result = await request('context', { phase: 'turn', include_assets: true, read_timeout_ms: 1200, query: 'glacier' });
    expect(result.status).toBe(200);
    expect(upstream.mock.lastCall![1]).toMatchObject({ include_assets: true, read_timeout_ms: 1200 });
    expect((await request('context', { include_assets: true, user_id: 'bob' })).status).toBe(403);
    expect(upstream).toHaveBeenCalledTimes(1);
    await request('context', { phase: 'turn' });
    expect(upstream.mock.lastCall![1]).not.toHaveProperty('include_assets');
  });

  it('binds the verified identity across key rotation, and rejects stale accounts and instance overrides', async () => {
    const { upstream, request, log } = panel();
    upstream.mockImplementation(() => response(binding));
    for (const key of ['alice-key', 'alice-rotated']) {
      const res = await request('binding/resolve', {}, key);
      expect(await res.json()).toMatchObject({ code: 0, data: { ...binding, user_id: 'alice' } });
      const [, body, headers] = upstream.mock.lastCall!;
      expect(body.user_id).toBeUndefined();
      expect(headers.get('X-Tdai-User-Key')).toBe(key);
      expect(headers.get('X-Tdai-Service-Id')).toBe('one');
    }
    expect((await request('capture/append', { user_id: 'alice' }, 'bob-key')).status).toBe(403);
    expect((await request('skill/flush', {}, 'expired')).status).toBe(401);
    expect((await request('context', { service_id: 'two' })).status).toBe(403);
    expect((await request('assets/query', {}, 'alice-key', 'two')).status).toBe(400);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/alice-key|alice-rotated|gateway-secret/);
  });

  it.each([
    ['HTML 404', () => new Response('Missing route', { status: 404 })],
    ['JSON 404', () => response(null, 404, 'Not found')],
    ['missing protocol', () => response(target)],
    ['different protocol', () => response({ ...binding, protocol_version: 2 })],
    ['missing deduplication', () => response({ ...binding, capabilities: ['context'] })],
  ] as const)('reports an old Core (%s) without falling back to legacy writes', async (_, reply) => {
    const { request, upstream } = panel();
    upstream.mockImplementation(reply);
    const res = await request('binding/resolve');
    expect(res.status).toBe(426);
    expect(await res.json()).toMatchObject({ code: 426, message: 'ANTIGRAVITY_CORE_UPGRADE_REQUIRED' });
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('preserves business denials, rejects false success on HTTP errors and omits message text from logs', async () => {
    const { request, upstream, log } = panel();
    upstream.mockImplementationOnce(() => response(null, 403, 'TARGET_NOT_WRITABLE', 200))
      .mockImplementationOnce(() => response({ duplicate: false }, 0, 'ok', 503))
      .mockImplementationOnce(() => response({ content: 'sensitive-output' }));
    expect((await request('binding/resolve')).status).toBe(403);
    expect((await request('capture/append', { event: { content: 'sensitive-input' } })).status).toBe(502);
    expect((await request('context', { query: 'sensitive-query' })).status).toBe(200);
    expect(JSON.stringify(log.mock.calls)).not.toContain('sensitive-');
  });

  it('checks Skill authorization for each attachment, even after a successful read', async () => {
    const { request, upstream, log } = panel();
    const skill = { asset_id: 'skill-1', asset_type: 'skill' };
    const get = (path: string) => request('assets/query', { ...skill, operation: 'skill.read', path });
    upstream.mockImplementationOnce(() => response(skill))
      .mockImplementationOnce(() => response({ content: 'private-attachment' }))
      .mockImplementationOnce(() => response(null, 403, 'ASSET_NOT_BOUND'))
      .mockImplementationOnce(() => response(skill))
      .mockImplementationOnce(() => response({ ...skill, asset_id: 'skill-other' }));
    expect((await get('docs/参考资料.md')).status).toBe(200);
    expect((await get('docs/参考资料.md')).status).toBe(403);
    expect((await get('../other.md')).status).toBe(400);
    expect((await get('docs/参考资料.md')).status).toBe(403);
    expect(upstream.mock.calls.filter(([path]) => path === '/v3/skill/files/read')).toHaveLength(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-attachment');
  });

  it.each(['factory', 'list', 'call'])('reports unavailable Knowledge at %s without leaking details', async (stage) => {
    const offline = () => { throw new TypeError('private upstream unavailable'); };
    const { upstream, request } = panel(stage === 'factory' ? offline : undefined);
    const asset = { asset_id: 'wiki-1', asset_type: 'llm_wiki' };
    upstream.mockImplementation((path) => {
      if (path.endsWith('/assets/query')) return response(asset);
      if (stage === 'call' && path.endsWith('/tools/list')) return response({
        knowledge_id: asset.asset_id, tools: [{ name: 'read_page', params: {} }],
      });
      return offline();
    });
    const res = await request('assets/query', { operation: stage === 'call' ? 'kb.read' : 'kb.tools',
      asset_id: asset.asset_id, tool: 'read_page', params: {} });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 503, message: 'KNOWLEDGE_UNAVAILABLE' });
  });

  it('preserves Knowledge denials separately from outages and malformed catalogs', async () => {
    const { upstream, request } = panel();
    const asset = { asset_id: 'wiki-1', asset_type: 'llm_wiki' };
    const query = () => request('assets/query', { operation: 'kb.tools', asset_id: asset.asset_id });
    upstream.mockImplementationOnce(() => response(asset))
      .mockImplementationOnce(() => response(null, 403, 'private denial'))
      .mockImplementationOnce(() => response(asset))
      .mockImplementationOnce(() => response(null));
    const denied = await query();
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain('private denial');
    expect((await query()).status).toBe(502);
  });

  it('only dispatches a registered read with matching params on the currently bound knowledge asset', async () => {
    const { upstream, request } = panel();
    const asset = { asset_id: 'wiki-1', asset_type: 'llm_wiki' };
    let bound = true;
    upstream.mockImplementation((path) => {
      if (path === '/v3/native/antigravity/assets/query') {
        return bound ? response(asset) : response(null, 403, 'ASSET_NOT_BOUND');
      }
      if (path === '/v3/tools/list') return response({
        knowledge_id: asset.asset_id,
        tools: [{ name: 'read_page', params: { refs: { type: 'array', required: true } } }],
      });
      return response({ content: 'page' });
    });
    const read = (params: object, tool = 'read_page') =>
      request('assets/query', { operation: 'kb.read', asset_id: asset.asset_id, tool, params });
    expect((await read({ refs: ['guide.md'] })).status).toBe(200);
    expect((await read({}, 'delete')).status).toBe(400);
    expect((await read({})).status).toBe(400);
    expect((await read({ refs: [false] })).status).toBe(400);
    expect((await read({ refs: ['a'], knowledge_id: 'other' })).status).toBe(400);
    bound = false;
    expect((await read({ refs: ['guide.md'] })).status).toBe(403);
    const calls = upstream.mock.calls.filter(([path]) => path === '/v3/tools/call');
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual({ knowledge_id: 'wiki-1', tool_name: 'read_page', params: { refs: ['guide.md'] } });
    expect(calls[0][2].get('X-Tdai-Service-Id')).toBe('one');
  });
});

it('forwards a single batch without a user lookup or logging content', async () => {
  const { request, upstream, log } = panel();
  upstream.mockImplementation(() => response({ results: [] }));
  const events = [{ step: 1, role: 'user', content: 'batch-secret', fragment: 0 }];
  await request('capture/append', { events, channel: 'chat' });
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(upstream.mock.lastCall![1]).toMatchObject({ events, channel: 'chat' });
  expect(JSON.stringify(log.mock.calls)).not.toContain('batch-secret');
  expect((await request('capture/status')).status).toBe(404);
});
