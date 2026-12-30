import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import {
  buildMountedCounts,
  registerAgentOverviewRoutes,
  type AgentMountedCounts,
} from '../../src/panel/http/routes/agent-overview.js';
import type { MetaEnvelope } from '../../src/panel/kernel/envelope.js';
import { META_HEADER_SERVICE_ID, META_HEADER_USER_KEY } from '../../src/panel/kernel/headers.js';
import type { MetaCallContext } from '../../src/panel/kernel/types.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';

const CORE_MAX_AGENT_IDS = 100;
const CORE_TOO_BIG_MSG = 'Too big: expected array to have <=100 items';
const ctx: MetaCallContext = {
  instanceId: 'inst-1',
  gatewayEndpoint: 'http://127.0.0.1:8420',
  gatewayApiKey: 'gw-key',
  userKey: 'uk-1',
  reqId: 'req-1',
};

const ok = (data: unknown): MetaEnvelope => ({ code: 0, message: 'ok', request_id: 'req-1', data });
const makeAgentIds = (count: number): string[] => Array.from({ length: count }, (_, i) => `agt-${i + 1}`);

function summaryForIds(agentIds: string[]) {
  return agentIds.map((agentId) => {
    const idx = Number(agentId.replace('agt-', '')) || 1;
    return {
      agent_id: agentId,
      counts: { skill: 0, code_graph: (idx % 3) + 1, llm_wiki: (idx % 2) + 1, chat_memory: idx % 2 === 0 ? 3 : 0 },
      total: 0,
    };
  });
}

function createStrictSummaryInvoke(
  override?: (batch: string[], callIndex: number) => Promise<MetaEnvelope> | MetaEnvelope | undefined,
) {
  let callIndex = 0;
  return vi.fn(async (action: string, body: Record<string, unknown>) => {
    if (action !== 'agent-fixed-asset/summary-by-agents') {
      return { code: 404, message: `UNHANDLED:${action}`, request_id: 'req-1', data: null };
    }
    const agentIds = Array.isArray(body.agent_ids) ? (body.agent_ids as string[]) : [];
    const currentCall = callIndex++;
    if (agentIds.length === 0 || agentIds.length > CORE_MAX_AGENT_IDS) {
      return { code: 400, message: CORE_TOO_BIG_MSG, request_id: 'req-1', data: null };
    }
    const custom = await override?.(agentIds, currentCall);
    if (custom) return custom;
    const items = summaryForIds(agentIds);
    return ok({ items, total: items.length });
  });
}

function makeDeps(invoke: ReturnType<typeof vi.fn>) {
  const warn = vi.fn();
  const deps = { metaKernel: { invoke }, logger: { warn } } as unknown as PanelDeps;
  return { deps, warn };
}

describe('buildMountedCounts', () => {
  it('returns empty counts without invoking metaKernel when agentIds is empty', async () => {
    const invoke = createStrictSummaryInvoke();
    const { deps } = makeDeps(invoke);

    expect(await buildMountedCounts(deps, ctx, [], new Map())).toEqual({});
    expect(invoke).not.toHaveBeenCalled();
  });

  it('sends a single summary-by-agents call when agent count is exactly 100', async () => {
    const invoke = createStrictSummaryInvoke();
    const { deps } = makeDeps(invoke);

    const counts = await buildMountedCounts(deps, ctx, makeAgentIds(100), new Map([['agt-100', 4]]));

    expect(invoke).toHaveBeenCalledTimes(1);
    expect((invoke.mock.calls[0]?.[1] as { agent_ids: string[] }).agent_ids).toHaveLength(100);
    expect(counts['agt-100']).toEqual({ skills: 4, code_graph: 2, llm_wiki: 1, chat_memory: 3 });
  });

  it('chunks requests in batches of 100 when a team exceeds 100 agents', async () => {
    const invoke = createStrictSummaryInvoke();
    const { deps, warn } = makeDeps(invoke);
    const skillCounts = new Map([['agt-1', 2], ['agt-101', 5], ['agt-250', 7]]);

    const counts = await buildMountedCounts(deps, ctx, makeAgentIds(250), skillCounts);

    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke.mock.calls.map((c) => (c[1] as { agent_ids: string[] }).agent_ids.length)).toEqual([100, 100, 50]);
    expect(warn).not.toHaveBeenCalled();
    expect(Object.keys(counts)).toHaveLength(250);
    expect(counts['agt-1']).toEqual({ skills: 2, code_graph: 2, llm_wiki: 2, chat_memory: 1 });
    expect(counts['agt-101']).toEqual({ skills: 5, code_graph: 3, llm_wiki: 2, chat_memory: 1 });
    expect(counts['agt-250']).toEqual({ skills: 7, code_graph: 2, llm_wiki: 1, chat_memory: 3 });
  });

  it('deduplicates agent IDs and skips empty strings before batching', async () => {
    const base = makeAgentIds(80);
    const withDuplicates = ['', ...base, ...base.slice(0, 40), ''];
    const invoke = createStrictSummaryInvoke();
    const { deps } = makeDeps(invoke);

    const counts = await buildMountedCounts(deps, ctx, withDuplicates, new Map());

    expect(invoke).toHaveBeenCalledTimes(1);
    expect((invoke.mock.calls[0]?.[1] as { agent_ids: string[] }).agent_ids).toHaveLength(80);
    expect(Object.keys(counts)).toHaveLength(80);
    expect(counts['']).toBeUndefined();
    expect(counts['agt-80']?.code_graph).toBe(3);
  });

  it.each(['error response', 'exception'])('keeps both healthy batches after a middle-batch %s', async (failure) => {
    const invoke = createStrictSummaryInvoke((_batch, callIndex) => {
      if (callIndex !== 1) return undefined;
      if (failure === 'exception') throw new Error('network reset');
      return { code: 500, message: 'UPSTREAM_ERR', request_id: 'req-1', data: null };
    });
    const { deps, warn } = makeDeps(invoke);

    const counts = await buildMountedCounts(
      deps,
      ctx,
      makeAgentIds(250),
      new Map([['agt-1', 3], ['agt-101', 4], ['agt-201', 6]]),
      new Set(['agt-1', 'agt-101', 'agt-201']),
    );

    expect(invoke).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ batchStart: 100, batchSize: 100 }));
    expect(counts['agt-1']).toEqual({ skills: 3, code_graph: 2, llm_wiki: 2, chat_memory: 1 });
    expect(counts['agt-101']).toEqual({ skills: 4, code_graph: 0, llm_wiki: 0, chat_memory: 1 });
    expect(counts['agt-102']).toEqual({ skills: 0, code_graph: 0, llm_wiki: 0, chat_memory: 0 });
    expect(counts['agt-201']).toEqual({ skills: 6, code_graph: 1, llm_wiki: 2, chat_memory: 1 });
    expect(counts['agt-250']).toEqual({ skills: 0, code_graph: 2, llm_wiki: 1, chat_memory: 3 });
  });
});

describe('POST /agent-overview/bootstrap with >100 agents', () => {
  function setupBootstrapApp(totalAgents: number) {
    const allAgents = makeAgentIds(totalAgents).map((agent_id) => ({
      agent_id,
      team_id: 'team-1',
      owner_user_id: 'usr-1',
      name: agent_id,
      status: 'active',
    }));
    const summaryBatches: number[] = [];

    const metaInvoke = vi.fn(async (action: string, body: Record<string, unknown>) => {
      if (action === 'auth/verify') return ok({ valid: true, user: { user_id: 'usr-1' } });
      if (action === 'team-member/get') return ok({ team_id: 'team-1', user_id: 'usr-1' });
      if (action === 'asset/list-accessible') return ok({ items: [], total: 0 });
      if (action === 'agent/list') {
        const limit = Math.min(Number(body.limit ?? 20), 100);
        const offset = Number(body.offset ?? 0);
        return ok({ items: allAgents.slice(offset, offset + limit), total: allAgents.length });
      }
      if (action === 'agent-fixed-asset/summary-by-agents') {
        const ids = Array.isArray(body.agent_ids) ? (body.agent_ids as string[]) : [];
        summaryBatches.push(ids.length);
        if (ids.length === 0 || ids.length > CORE_MAX_AGENT_IDS) {
          return { code: 400, message: CORE_TOO_BIG_MSG, request_id: 'req-1', data: null };
        }
        const items = summaryForIds(ids);
        return ok({ items, total: items.length });
      }
      return { code: 404, message: `UNHANDLED:${action}`, request_id: 'req-1', data: null };
    });

    const warn = vi.fn();
    const deps = {
      instanceRegistry: {
        resolve: () => ({ instance_id: 'inst-1', gateway_endpoint: 'http://127.0.0.1:8420', api_key: 'gw-key' }),
      },
      metaKernel: { invoke: metaInvoke },
      skillKernel: {
        invoke: vi.fn(async () =>
          ok({ items: [{ skill_id: 'sk-1', owner_agent_id: 'agt-105', status: 'active' }], total: 1 }),
        ),
      },
      knowledgeClientFactory: () => ({}),
      logger: { warn },
    } as unknown as PanelDeps;

    const app = new Hono();
    registerAgentOverviewRoutes(app, deps);
    return { app, summaryBatches, warn };
  }

  async function postBootstrap(app: Hono, payload: Record<string, unknown>) {
    const res = await app.request('/agent-overview/bootstrap', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [META_HEADER_SERVICE_ID]: 'inst-1',
        [META_HEADER_USER_KEY]: 'uk-1',
      },
      body: JSON.stringify(payload),
    });
    return {
      status: res.status,
      body: (await res.json()) as { code: number; data: { counts: Record<string, AgentMountedCounts> } },
    };
  }

  it('returns accurate mounted counts when agent_ids is omitted and agent/list returns >100 agents', async () => {
    const { app, summaryBatches, warn } = setupBootstrapApp(105);

    const res = await postBootstrap(app, { team_id: 'team-1' });

    expect(res.status).toBe(200);
    expect(res.body.code).toBe(0);
    expect(summaryBatches).toEqual([100, 5]);
    expect(warn).not.toHaveBeenCalled();
    expect(Object.keys(res.body.data.counts)).toHaveLength(105);
    expect(res.body.data.counts['agt-1']).toEqual({ skills: 0, code_graph: 2, llm_wiki: 2, chat_memory: 1 });
    expect(res.body.data.counts['agt-105']).toEqual({ skills: 1, code_graph: 1, llm_wiki: 2, chat_memory: 1 });
  });

  it('returns accurate mounted counts when frontend passes >100 explicit agent_ids', async () => {
    const { app, summaryBatches, warn } = setupBootstrapApp(105);

    const res = await postBootstrap(app, { team_id: 'team-1', agent_ids: makeAgentIds(105) });

    expect(res.status).toBe(200);
    expect(res.body.code).toBe(0);
    expect(summaryBatches).toEqual([100, 5]);
    expect(warn).not.toHaveBeenCalled();
    expect(res.body.data.counts['agt-104']).toEqual({ skills: 0, code_graph: 3, llm_wiki: 1, chat_memory: 3 });
  });
});
