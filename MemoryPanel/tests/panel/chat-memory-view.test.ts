import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { registerChatMemoryRoutes } from '../../src/panel/http/routes/chat-memory.js';
import { META_HEADER_SERVICE_ID, META_HEADER_USER_KEY } from '../../src/panel/kernel/headers.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';

function setup() {
  const app = new Hono();
  const postEnvelope = vi.fn(async (_path: string, _body: Record<string, unknown>) => ({
    code: 0, data: { messages: [], items: [], total: 0 },
  }));
  const meta: Record<string, unknown> = {
    'auth/verify': { valid: true, user: { user_id: 'reader' } },
    'asset/get': {
      asset_type: 'chat_memory', owner_user_id: 'owner', team_id: 'team-a', visibility: 'team',
    },
    'team-member/get': { user_id: 'reader' },
  };
  registerChatMemoryRoutes(app, {
    instanceRegistry: { resolve: () => ({ instance_id: 'test', gateway_endpoint: 'http://localhost' }) },
    metaKernel: { invoke: async (action: string) => ({ code: 0, data: meta[action] }) },
    kernelHttp: { postEnvelope },
  } as unknown as PanelDeps);
  const read = (endpoint: string, layer: string, extra: Record<string, unknown>) =>
    app.request('/chat-memory/' + endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [META_HEADER_SERVICE_ID]: 'test',
        [META_HEADER_USER_KEY]: 'test-user',
      },
      body: JSON.stringify({ block_id: 'chat_memory-team-a-agt-1', layer, query: 'coffee', ...extra }),
    });
  return { read, postEnvelope };
}

describe('shared Chat Memory views', () => {
  it.each(['L0', 'L1'])('uses the viewer for %s counts, pages and search', async (layer) => {
    const { read, postEnvelope } = setup();
    for (const [endpoint, options] of [
      ['layer', { limit: 1 }],
      ['layer', { limit: 20, time_start: '2026-01-01T00:00:00Z' }],
      ['search', {}],
    ] as const) {
      const res = await read(endpoint, layer, { ...options, view: 'mine' });
      expect(res.status).toBe(200);
    }
    expect(postEnvelope).toHaveBeenCalledTimes(3);
    for (const [, body] of postEnvelope.mock.calls) {
      expect(body).toMatchObject({ team_id: 'team-a', agent_id: 'agt-1', user_id: 'reader' });
    }
  });

  it('keeps the owner view for legacy clients and shared profile layers', async () => {
    const { read, postEnvelope } = setup();
    await read('layer', 'L0', {});
    await read('search', 'L1', { view: 'owner' });
    await read('layer', 'L2', { view: 'mine' });
    await read('layer', 'L3', { view: 'mine' });
    expect(postEnvelope.mock.calls.map(([, body]) => body.user_id))
      .toEqual(['owner', 'owner', 'owner', 'owner']);
  });
});
