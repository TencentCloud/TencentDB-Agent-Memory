import { serve } from '@hono/node-server';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPanelConfig } from '../../src/panel/config/panel-config.js';
import { buildPanelApp } from '../../src/panel/http/app.js';
import { mapHttpStatusFromEnvelopeCode } from '../../src/panel/kernel/envelope.js';
import { META_HEADER_SERVICE_ID, META_HEADER_USER_KEY } from '../../src/panel/kernel/headers.js';
import { buildPanelDeps } from '../../src/panel/panel-deps.js';

const INSTANCE_ID = 'inst-e2e';
const GATEWAY_API_KEY = 'test-gateway-key';
const OWNER_KEY = 'test-owner-key';

interface Envelope {
  code: number;
  message: string;
  data: unknown;
}

interface GatewayCall {
  path: string;
  body: Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, env: Envelope): void {
  res.writeHead(mapHttpStatusFromEnvelopeCode(env.code), { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ...env, request_id: 'mock-req' }));
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

async function startGateway(calls: GatewayCall[]): Promise<{ server: http.Server; endpoint: string }> {
  const assets = new Map<string, { asset_id: string; team_id: string; asset_type: string; owner_user_id: string; visibility: string }>([
    [
      'chat_memory-default-default',
      {
        asset_id: 'chat_memory-default-default',
        team_id: 'default',
        asset_type: 'chat_memory',
        owner_user_id: 'usr-owner',
        visibility: 'private',
      },
    ],
    [
      'chat_memory-team-prod-alpha-legacy-bot-1',
      {
        asset_id: 'chat_memory-team-prod-alpha-legacy-bot-1',
        team_id: 'team-prod-alpha',
        asset_type: 'chat_memory',
        owner_user_id: 'usr-owner',
        visibility: 'private',
      },
    ],
    [
      'chat_memory-team-prod-agt123-sub',
      {
        asset_id: 'chat_memory-team-prod-agt123-sub',
        team_id: 'team-prod',
        asset_type: 'chat_memory',
        owner_user_id: 'usr-owner',
        visibility: 'private',
      },
    ],
    [
      'chat_memory-team-other-bot',
      {
        asset_id: 'chat_memory-team-other-bot',
        team_id: 'team-actual',
        asset_type: 'chat_memory',
        owner_user_id: 'usr-owner',
        visibility: 'private',
      },
    ],
  ]);

  const server = http.createServer(async (req, res) => {
    const reqPath = req.url ?? '';
    const body = await readBody(req);
    calls.push({ path: reqPath, body });

    if (reqPath === '/v3/meta/auth/verify') {
      return sendJson(res, { code: 0, message: 'ok', data: { valid: true, user: { user_id: 'usr-owner' } } });
    }
    if (reqPath === '/v3/meta/asset/get') {
      const asset = assets.get(String(body.asset_id ?? ''));
      if (!asset) return sendJson(res, { code: 404, message: 'not found', data: null });
      return sendJson(res, { code: 0, message: 'ok', data: asset });
    }
    if (reqPath === '/v3/conversation/query') {
      return sendJson(res, {
        code: 0,
        message: 'ok',
        data: {
          messages: [
            { id: 'msg-1', role: 'user', content: `L0:${body.team_id}:${body.agent_id}`, timestamp: '2026-12-11T00:00:00.000Z' },
          ],
          total: 1,
        },
      });
    }
    if (reqPath === '/v3/atomic/query') {
      return sendJson(res, {
        code: 0,
        message: 'ok',
        data: {
          items: [{ id: 'atm-1', type: 'fact', content: `L1:${body.team_id}:${body.agent_id}`, tags: [] }],
          total: 1,
        },
      });
    }
    if (reqPath === '/v3/scenario/ls') {
      return sendJson(res, {
        code: 0,
        message: 'ok',
        data: {
          entries: [{ path: 'notes.md', summary: `L2:${body.team_id}:${body.agent_id}`, version: 1 }],
        },
      });
    }
    if (reqPath === '/v3/core/read') {
      return sendJson(res, {
        code: 0,
        message: 'ok',
        data: { content: `L3:${body.team_id}:${body.agent_id}`, version: 1 },
      });
    }
    if (reqPath === '/v3/atomic/search') {
      return sendJson(res, {
        code: 0,
        message: 'ok',
        data: { items: [{ id: 'atm-1', content: `SEARCH:${body.team_id}:${body.agent_id}`, score: 0.9 }], total: 1 },
      });
    }
    if (reqPath === '/v3/atomic/update') {
      return sendJson(res, { code: 0, message: 'ok', data: { updated: true } });
    }
    if (reqPath === '/v3/atomic/delete') {
      return sendJson(res, { code: 0, message: 'ok', data: { deleted_count: 1 } });
    }
    sendJson(res, { code: 404, message: `UNHANDLED:${reqPath}`, data: null });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe('POST /api/v1/chat-memory/layer legacy asset id', () => {
  let calls: GatewayCall[];
  let gateway: http.Server;
  let panel: ReturnType<typeof serve>;
  let panelUrl: string;
  let workDir: string;
  let savedEnv: Record<string, string | undefined>;

  async function postJson(endpoint: string, payload: Record<string, unknown>) {
    const res = await fetch(`${panelUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [META_HEADER_SERVICE_ID]: INSTANCE_ID,
        [META_HEADER_USER_KEY]: OWNER_KEY,
      },
      body: JSON.stringify(payload),
    });
    return { status: res.status, body: (await res.json()) as Envelope };
  }

  async function postLayer(blockId: string, layer: 'L0' | 'L1' | 'L2' | 'L3') {
    return postJson('/api/v1/chat-memory/layer', { block_id: blockId, layer });
  }

  beforeEach(async () => {
    calls = [];
    const gw = await startGateway(calls);
    gateway = gw.server;

    workDir = mkdtempSync(path.join(tmpdir(), 'panel-chat-memory-'));
    const instancesFile = path.join(workDir, 'instances.json');
    writeFileSync(
      instancesFile,
      JSON.stringify({ instances: [{ id: INSTANCE_ID, name: 'Test', gateway_endpoint: gw.endpoint, api_key: GATEWAY_API_KEY }] }),
    );
    const envKeys = ['METADATA_INSTANCES_CONFIG', 'LOG_LEVEL', 'UI_DIST_DIR', 'PANEL_AGENT_TEMPLATE_DIR', 'PANEL_AUTH_IDENTITY_STORE_PATH'];
    savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    process.env.METADATA_INSTANCES_CONFIG = instancesFile;
    process.env.LOG_LEVEL = 'error';
    process.env.UI_DIST_DIR = workDir;
    process.env.PANEL_AGENT_TEMPLATE_DIR = path.join(workDir, 'templates');
    process.env.PANEL_AUTH_IDENTITY_STORE_PATH = path.join(workDir, 'identities.json');

    const deps = buildPanelDeps(loadPanelConfig());
    const app = buildPanelApp(deps);
    panel = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise<void>((resolve) => {
      if (panel.listening) resolve();
      else panel.once('listening', () => resolve());
    });
    panelUrl = `http://127.0.0.1:${(panel.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    if (panel) await new Promise<void>((resolve) => panel.close(() => resolve()));
    if (gateway) await new Promise<void>((resolve) => gateway.close(() => resolve()));
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(workDir, { recursive: true, force: true });
  });

  it('loads L0-L3 for legacy chat_memory-{team}-{agent} ids without agt prefix and keeps agt-prefixed ids intact', async () => {
    for (const layer of ['L0', 'L1', 'L2', 'L3'] as const) {
      const res = await postLayer('chat_memory-default-default', layer);
      expect(res.status).toBe(200);
      const data = res.body.data as { items: Array<{ body: string; summary?: string }> };
      expect(data.items.length).toBe(1);
    }
    const queryCalls = calls.filter((c) =>
      ['/v3/conversation/query', '/v3/atomic/query', '/v3/scenario/ls', '/v3/core/read'].includes(c.path),
    );
    expect(queryCalls.map((c) => [c.path, c.body.team_id, c.body.agent_id])).toEqual([
      ['/v3/conversation/query', 'default', 'default'],
      ['/v3/atomic/query', 'default', 'default'],
      ['/v3/scenario/ls', 'default', 'default'],
      ['/v3/core/read', 'default', 'default'],
    ]);

    calls.length = 0;
    const dashedLegacy = await postLayer('chat_memory-team-prod-alpha-legacy-bot-1', 'L1');
    expect(dashedLegacy.status).toBe(200);
    expect(calls.find((c) => c.path === '/v3/atomic/query')?.body).toMatchObject({
      team_id: 'team-prod-alpha',
      agent_id: 'legacy-bot-1',
    });

    calls.length = 0;
    const agtPrefixed = await postLayer('chat_memory-team-prod-agt123-sub', 'L1');
    expect(agtPrefixed.status).toBe(200);
    expect(calls.find((c) => c.path === '/v3/atomic/query')?.body).toMatchObject({
      team_id: 'team-prod',
      agent_id: 'agt123-sub',
    });

    calls.length = 0;
    const userAsset = await postLayer('mem-abc123', 'L1');
    expect(userAsset.status).toBe(200);
    expect((userAsset.body.data as { items: unknown[]; total: number }).total).toBe(0);
    expect(calls).toHaveLength(0);

    calls.length = 0;
    const searchRes = await postJson('/api/v1/chat-memory/search', {
      block_id: 'chat_memory-team-prod-alpha-legacy-bot-1',
      layer: 'L1',
      query: 'hello',
    });
    expect(searchRes.status).toBe(200);
    expect(calls.find((c) => c.path === '/v3/atomic/search')?.body).toMatchObject({
      team_id: 'team-prod-alpha',
      agent_id: 'legacy-bot-1',
    });

    calls.length = 0;
    const updateRes = await postJson('/api/v1/chat-memory/layer-update', {
      block_id: 'chat_memory-team-prod-alpha-legacy-bot-1',
      layer: 'L1',
      id: 'atm-1',
      content: 'updated',
    });
    expect(updateRes.status).toBe(200);
    expect(calls.find((c) => c.path === '/v3/atomic/update')?.body).toMatchObject({
      team_id: 'team-prod-alpha',
      agent_id: 'legacy-bot-1',
    });

    calls.length = 0;
    const deleteRes = await postJson('/api/v1/chat-memory/layer-delete', {
      block_id: 'chat_memory-team-prod-alpha-legacy-bot-1',
      layer: 'L1',
      ids: ['atm-1'],
    });
    expect(deleteRes.status).toBe(200);
    expect(calls.find((c) => c.path === '/v3/atomic/delete')?.body).toMatchObject({
      team_id: 'team-prod-alpha',
      agent_id: 'legacy-bot-1',
    });

    calls.length = 0;
    const mismatchedLayer = await postLayer('chat_memory-team-other-bot', 'L1');
    expect(mismatchedLayer.status).toBe(200);
    expect((mismatchedLayer.body.data as { total: number }).total).toBe(0);
    const mismatchedDelete = await postJson('/api/v1/chat-memory/layer-delete', {
      block_id: 'chat_memory-team-other-bot',
      layer: 'L1',
      ids: ['atm-1'],
    });
    expect(mismatchedDelete.status).toBe(400);
    expect(calls.filter((c) => !c.path.startsWith('/v3/meta/'))).toHaveLength(0);
  });
});
