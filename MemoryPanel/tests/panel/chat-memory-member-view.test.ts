import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { registerChatMemoryRoutes } from '../../src/panel/http/routes/chat-memory.js';
import { META_HEADER_SERVICE_ID, META_HEADER_USER_KEY } from '../../src/panel/kernel/headers.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';

const TEAM_ID = 'team-a';
const AGENT_ID = 'agt-1';
const BLOCK_ID = `chat_memory-${TEAM_ID}-${AGENT_ID}`;

function setup(overrides: { meta?: Record<string, unknown>; userId?: string } = {}) {
  const app = new Hono();
  const postEnvelope = vi.fn(async (_path: string, _body: Record<string, unknown>) => ({
    code: 0,
    data: { messages: [], items: [], total: 0 },
  }));
  const meta: Record<string, unknown> = {
    'auth/verify': { valid: true, user: { user_id: overrides.userId ?? 'reader' } },
    'agent/get': {
      agent_id: AGENT_ID,
      team_id: TEAM_ID,
      owner_user_id: 'owner',
      name: 'Agent 1',
      visibility: 'team',
    },
    'team-member/get': { user_id: 'reader' },
    'asset/get': {
      asset_id: BLOCK_ID,
      asset_type: 'chat_memory',
      name: 'Memory of Agent 1',
      owner_user_id: 'owner',
      team_id: TEAM_ID,
      visibility: 'private',
      status: 'active',
      updated_at: '2026-01-01T00:00:00Z',
    },
    'agent-fixed-asset/list-with-detail': {
      items: [
        {
          asset_id: BLOCK_ID,
          asset_type: 'chat_memory',
          name: 'Memory of Agent 1',
          status: 'active',
          visibility: 'private',
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
      total: 1,
    },
    ...(overrides.meta ?? {}),
  };
  const invoke = vi.fn(async (action: string) => ({ code: 0, data: meta[action] }));
  registerChatMemoryRoutes(app, {
    instanceRegistry: { resolve: () => ({ instance_id: 'test', gateway_endpoint: 'http://localhost' }) },
    metaKernel: { invoke },
    kernelHttp: { postEnvelope },
  } as unknown as PanelDeps);
  const post = (endpoint: string, body: Record<string, unknown>) =>
    app.request(`/chat-memory/${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [META_HEADER_SERVICE_ID]: 'test',
        [META_HEADER_USER_KEY]: 'test-user-key',
      },
      body: JSON.stringify(body),
    });
  return { post, postEnvelope, invoke };
}

describe('team member Chat Memory view', () => {
  it('lets a team member list fixed assets of a team-visible agent owned by someone else', async () => {
    const { post, invoke } = setup();
    const res = await post('agent-fixed', { agent_id: AGENT_ID });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      code: number;
      data: { items: Array<Record<string, unknown>>; total: number };
    };
    expect(json.code).toBe(0);
    expect(json.data.items).toHaveLength(1);
    expect(json.data.items[0]).toMatchObject({
      id: BLOCK_ID,
      agent_id: AGENT_ID,
      uploaded_by_user_id: 'owner',
      scope: 'private',
    });
    expect(invoke).toHaveBeenCalledWith(
      'team-member/get',
      { team_id: TEAM_ID, user_id: 'reader' },
      expect.anything(),
    );
  });

  it('keeps rejecting non-owners for a private agent', async () => {
    const { post } = setup({
      meta: {
        'agent/get': {
          agent_id: AGENT_ID,
          team_id: TEAM_ID,
          owner_user_id: 'owner',
          name: 'Agent 1',
          visibility: 'private',
        },
      },
    });
    const res = await post('agent-fixed', { agent_id: AGENT_ID });
    expect(res.status).toBe(403);
    const json = (await res.json()) as { code: number; message: string };
    expect(json.message).toBe('NOT_YOUR_AGENT');
  });

  it('reads the member own L0/L1 from a team-visible agent own private memory asset', async () => {
    const { post, postEnvelope } = setup();
    for (const layer of ['L0', 'L1']) {
      const res = await post('layer', { block_id: BLOCK_ID, layer });
      expect(res.status).toBe(200);
    }
    expect(postEnvelope).toHaveBeenCalledTimes(2);
    expect(postEnvelope.mock.calls[0][0]).toBe('/v3/conversation/query');
    expect(postEnvelope.mock.calls[0][1]).toMatchObject({
      team_id: TEAM_ID,
      agent_id: AGENT_ID,
      user_id: 'reader',
    });
    expect(postEnvelope.mock.calls[1][0]).toBe('/v3/atomic/query');
    expect(postEnvelope.mock.calls[1][1]).toMatchObject({
      team_id: TEAM_ID,
      agent_id: AGENT_ID,
      user_id: 'reader',
    });
  });

  it('keeps agent-level L2/L3 on the asset owner and honors explicit views', async () => {
    const { post, postEnvelope } = setup();
    await post('layer', { block_id: BLOCK_ID, layer: 'L2' });
    await post('layer', { block_id: BLOCK_ID, layer: 'L0', view: 'owner' });
    await post('layer', { block_id: BLOCK_ID, layer: 'L1', view: 'mine' });
    expect(postEnvelope.mock.calls.map(([, body]) => body.user_id)).toEqual([
      'owner',
      'owner',
      'reader',
    ]);
  });

  it('keeps the asset owner view for the owner', async () => {
    const { post, postEnvelope } = setup({ userId: 'owner' });
    const res = await post('layer', { block_id: BLOCK_ID, layer: 'L0' });
    expect(res.status).toBe(200);
    expect(postEnvelope.mock.calls[0][1]).toMatchObject({ user_id: 'owner' });
  });

  it('applies the same member view to L0/L1 search', async () => {
    const { post, postEnvelope } = setup();
    const res = await post('search', { block_id: BLOCK_ID, layer: 'L1', query: 'coffee' });
    expect(res.status).toBe(200);
    expect(postEnvelope.mock.calls[0][0]).toBe('/v3/atomic/search');
    expect(postEnvelope.mock.calls[0][1]).toMatchObject({
      team_id: TEAM_ID,
      agent_id: AGENT_ID,
      user_id: 'reader',
      query: 'coffee',
    });
  });
});
