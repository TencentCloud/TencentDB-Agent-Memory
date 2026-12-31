import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { registerTaskRoutes } from '../../src/panel/http/routes/task.js';
import type { MetaEnvelope } from '../../src/panel/kernel/envelope.js';
import { META_HEADER_SERVICE_ID, META_HEADER_USER_KEY } from '../../src/panel/kernel/headers.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';

interface MockAgent {
  agent_id: string;
  task_id: string;
  team_id: string;
  status: string;
  created_at: string;
}

function makeAgents(taskId: string, count: number): MockAgent[] {
  return Array.from({ length: count }, (_, idx) => ({
    agent_id: `agt-${idx + 1}`,
    task_id: taskId,
    team_id: 'team-1',
    status: 'active',
    created_at: '2026-12-31T00:00:00Z',
  }));
}

function buildApp(
  invoke: (action: string, body: Record<string, unknown>) => Promise<MetaEnvelope<unknown>>,
): Hono {
  const deps = {
    instanceRegistry: {
      resolve: (id: string) => ({
        instance_id: id,
        gateway_endpoint: 'http://mock-kernel',
        api_key: 'mock-api-key',
      }),
    },
    metaKernel: { invoke },
  } as unknown as PanelDeps;

  const app = new Hono();
  registerTaskRoutes(app, deps);
  return app;
}

async function postListWithAgents(app: Hono, body: Record<string, unknown>) {
  const res = await app.request('/task/list-with-agents', {
    method: 'POST',
    headers: {
      [META_HEADER_SERVICE_ID]: 'default',
      [META_HEADER_USER_KEY]: 'sk-mem-test',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    json: (await res.json()) as {
      code: number;
      data: {
        items: Array<{ task_id: string; agents: MockAgent[] }>;
        total: number;
        limit: number;
        offset: number;
      };
    },
  };
}

describe('POST /task/list-with-agents', () => {
  it('paginates task-agent/list so tasks with >100 linked agents are not truncated', async () => {
    const allAgents = makeAgents('task-1', 125);
    const invoke = vi.fn(async (action: string, body: Record<string, unknown>) => {
      if (action === 'task/list') {
        return {
          code: 0,
          message: 'ok',
          request_id: 'req-1',
          data: {
            items: [
              {
                task_id: 'task-1',
                team_id: 'team-1',
                title: 'Large task',
                status: 'running',
                created_at: '2026-12-31T00:00:00Z',
                updated_at: '2026-12-31T00:00:00Z',
              },
            ],
            total: 1,
            limit: 20,
            offset: 0,
          },
        };
      }
      if (action === 'task-agent/list') {
        const limit = typeof body.limit === 'number' ? body.limit : 20;
        const offset = typeof body.offset === 'number' ? body.offset : 0;
        return {
          code: 0,
          message: 'ok',
          request_id: 'req-2',
          data: {
            items: allAgents.slice(offset, offset + limit),
            total: allAgents.length,
            limit,
            offset,
          },
        };
      }
      throw new Error(`Unexpected action: ${action}`);
    });

    const app = buildApp(invoke);
    const { status, json } = await postListWithAgents(app, { team_id: 'team-1' });

    expect(status).toBe(200);
    expect(json.code).toBe(0);
    expect(json.data.items).toHaveLength(1);
    expect(json.data.items[0].agents).toHaveLength(125);
    expect(json.data.items[0].agents[0].agent_id).toBe('agt-1');
    expect(json.data.items[0].agents[124].agent_id).toBe('agt-125');

    const agentCalls = invoke.mock.calls.filter(([action]) => action === 'task-agent/list');
    expect(agentCalls).toHaveLength(2);
    expect(agentCalls[0][1]).toEqual({ task_id: 'task-1', limit: 100, offset: 0 });
    expect(agentCalls[1][1]).toEqual({ task_id: 'task-1', limit: 100, offset: 100 });
  });

  it('returns the actual kernel default limit instead of hardcoded 50 when limit is omitted', async () => {
    const invoke = vi.fn(async (action: string) => {
      if (action === 'task/list') {
        return {
          code: 0,
          message: 'ok',
          request_id: 'req-1',
          data: { items: [], total: 35, limit: 20, offset: 0 },
        };
      }
      throw new Error(`Unexpected action: ${action}`);
    });

    const app = buildApp(invoke);
    const { status, json } = await postListWithAgents(app, { team_id: 'team-1' });

    expect(status).toBe(200);
    expect(json.data.limit).toBe(20);
    expect(json.data.offset).toBe(0);
    expect(json.data.total).toBe(35);
    expect(invoke).toHaveBeenCalledWith('task/list', { team_id: 'team-1' }, expect.anything());
  });

  it('clamps limit to the kernel max of 100 and floors fractional values', async () => {
    const invoke = vi.fn(async (action: string, body: Record<string, unknown>) => {
      if (action === 'task/list') {
        return {
          code: 0,
          message: 'ok',
          request_id: 'req-1',
          data: {
            items: [],
            total: 0,
            limit: (body.limit as number | undefined) ?? 20,
            offset: (body.offset as number | undefined) ?? 0,
          },
        };
      }
      throw new Error(`Unexpected action: ${action}`);
    });

    const app = buildApp(invoke);

    const overMax = await postListWithAgents(app, { team_id: 'team-1', limit: 150, offset: 10.9 });
    expect(overMax.status).toBe(200);
    expect(overMax.json.data.limit).toBe(100);
    expect(overMax.json.data.offset).toBe(10);
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      'task/list',
      { team_id: 'team-1', limit: 100, offset: 10 },
      expect.anything(),
    );

    const subOne = await postListWithAgents(app, { team_id: 'team-1', limit: 0.5, offset: -5 });
    expect(subOne.status).toBe(200);
    expect(subOne.json.data.limit).toBe(20);
    expect(subOne.json.data.offset).toBe(0);
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'task/list',
      { team_id: 'team-1' },
      expect.anything(),
    );
  });

  it('falls back to empty agents array when task-agent/list fails for one task', async () => {
    const invoke = vi.fn(async (action: string, body: Record<string, unknown>) => {
      if (action === 'task/list') {
        return {
          code: 0,
          message: 'ok',
          request_id: 'req-1',
          data: {
            items: [
              { task_id: 'task-ok', team_id: 'team-1', title: 'OK', status: 'running', created_at: '', updated_at: '' },
              { task_id: 'task-err', team_id: 'team-1', title: 'Err', status: 'running', created_at: '', updated_at: '' },
            ],
            total: 2,
            limit: 20,
            offset: 0,
          },
        };
      }
      if (action === 'task-agent/list') {
        if (body.task_id === 'task-err') {
          throw new Error('kernel timeout');
        }
        return {
          code: 0,
          message: 'ok',
          request_id: 'req-2',
          data: { items: makeAgents('task-ok', 2), total: 2, limit: 100, offset: 0 },
        };
      }
      throw new Error(`Unexpected action: ${action}`);
    });

    const app = buildApp(invoke);
    const { status, json } = await postListWithAgents(app, { team_id: 'team-1' });

    expect(status).toBe(200);
    expect(json.data.items[0].agents).toHaveLength(2);
    expect(json.data.items[1].agents).toEqual([]);
  });
});
