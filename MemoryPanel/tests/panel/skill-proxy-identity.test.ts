import { serve } from '@hono/node-server';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPanelConfig } from '../../src/panel/config/panel-config.js';
import { buildPanelApp } from '../../src/panel/http/app.js';
import type { ApiCallLogRow } from '../../src/panel/infra/api-call-telemetry.js';
import { mapHttpStatusFromEnvelopeCode } from '../../src/panel/kernel/envelope.js';
import { META_HEADER_SERVICE_ID, META_HEADER_USER_KEY } from '../../src/panel/kernel/headers.js';
import { buildPanelDeps } from '../../src/panel/panel-deps.js';

const INSTANCE_ID = 'inst-e2e';
const GATEWAY_API_KEY = 'test-gateway-key';
const OWNER_KEY = 'test-owner-key';
const OWNER_USER_ID = 'usr-owner';
const OTHER_KEY = 'test-other-key';
const OTHER_USER_ID = 'usr-other';
const CALLER_ID_BOUND_SKILL_ACTIONS = [
  'create',
  'update',
  'patch',
  'files/write',
  'files/remove',
  'extract',
  'conversation/add',
] as const;

interface Envelope {
  code: number;
  message: string;
  data: unknown;
}

interface SkillCall {
  path: string;
  body: Record<string, unknown>;
}

interface MockState {
  skillCalls: SkillCall[];
  authCalls: number;
  telemetry: ApiCallLogRow[];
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

async function startGateway(state: MockState): Promise<{ server: http.Server; endpoint: string }> {
  const server = http.createServer(async (req, res) => {
    const reqPath = req.url ?? '';
    const body = await readBody(req);

    if (reqPath === '/v3/meta/auth/verify') {
      state.authCalls += 1;
      const userId = body.user_key === OWNER_KEY
        ? OWNER_USER_ID
        : body.user_key === OTHER_KEY ? OTHER_USER_ID : undefined;
      return sendJson(res, {
        code: 0,
        message: 'ok',
        data: userId ? { valid: true, user: { user_id: userId } } : { valid: false },
      });
    }
    if (reqPath.startsWith('/v3/skill/')) {
      state.skillCalls.push({ path: reqPath, body });
      return sendJson(res, { code: 0, message: 'ok', data: { forwarded: body } });
    }
    sendJson(res, { code: 404, message: `UNHANDLED:${reqPath}`, data: null });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe('POST /api/v1/skill/* caller identity', () => {
  let state: MockState;
  let gateway: http.Server;
  let panel: ReturnType<typeof serve>;
  let panelUrl: string;
  let workDir: string;
  let savedEnv: Record<string, string | undefined>;

  async function postSkill(
    action: string,
    body: Record<string, unknown>,
    userKey = OWNER_KEY,
  ) {
    const res = await fetch(`${panelUrl}/api/v1/skill/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [META_HEADER_SERVICE_ID]: INSTANCE_ID,
        [META_HEADER_USER_KEY]: userKey,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Envelope };
  }

  beforeEach(async () => {
    state = { skillCalls: [], authCalls: 0, telemetry: [] };
    const gw = await startGateway(state);
    gateway = gw.server;

    workDir = mkdtempSync(path.join(tmpdir(), 'panel-skill-identity-'));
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
    deps.apiCallTelemetry = {
      initialize: async () => {},
      runBackfillIfNeeded: async () => {},
      record: (row) => state.telemetry.push(row),
      shutdown: async () => {},
    };
    const app = buildPanelApp(deps);
    panel = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => {
      if (panel.listening) resolve();
      else panel.once('listening', () => resolve());
    });
    panelUrl = `http://127.0.0.1:${(panel.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => panel.close(() => resolve()));
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(workDir, { recursive: true, force: true });
  });

  it('stamps an omitted create owner from the verified user key', async () => {
    const res = await postSkill('create', {
      name: 'demo',
      content: '# Demo',
      team_id: 'team-1',
      agent_id: 'agt-1',
    });

    expect(res.status).toBe(200);
    expect(res.body.code).toBe(0);
    expect(state.skillCalls).toEqual([{
      path: '/v3/skill/create',
      body: { name: 'demo', content: '# Demo', team_id: 'team-1', agent_id: 'agt-1', user_id: OWNER_USER_ID },
    }]);
  });

  it.each(CALLER_ID_BOUND_SKILL_ACTIONS)(
    'binds %s to the verified caller rather than the body user_id',
    async (action) => {
      const body = {
        skill_id: 'skl-1',
        expected_version: 1,
        name: 'demo',
        content: '# Demo',
        team_id: 'team-1',
        agent_id: 'agt-1',
        user_id: 'usr-victim',
      };
      const res = await postSkill(action, body, OTHER_KEY);

      expect(res.status).toBe(200);
      expect(res.body.code).toBe(0);
      expect(state.skillCalls).toEqual([{
        path: `/v3/skill/${action}`,
        body: { ...body, user_id: OTHER_USER_ID },
      }]);
    },
  );

  it.each(CALLER_ID_BOUND_SKILL_ACTIONS)(
    'rejects %s with an invalid user key before calling the kernel',
    async (action) => {
      const res = await postSkill(action, {
        skill_id: 'skl-1',
        expected_version: 1,
        name: 'demo',
        content: '# Demo',
        team_id: 'team-1',
        agent_id: 'agt-1',
      }, 'invalid-key');

      expect(res.status).toBe(401);
      expect(res.body.code).toBe(401);
      expect(res.body.message).toBe('INVALID_USER_KEY');
      expect(state.skillCalls).toHaveLength(0);
    },
  );

  it('keeps read-only skill actions transparent', async () => {
    const body = {
      user_id: 'usr-filter',
      team_id: 'team-1',
      pagination: { limit: 20, offset: 0 },
    };
    const res = await postSkill('list', body);

    expect(res.status).toBe(200);
    expect(state.skillCalls).toEqual([{ path: '/v3/skill/list', body }]);
  });

  it('passes the verified identity to telemetry without a duplicate auth lookup', async () => {
    const res = await postSkill('create', {
      name: 'demo',
      content: '# Demo',
      team_id: 'team-1',
      agent_id: 'agt-1',
    });

    expect(res.status).toBe(200);
    expect(state.telemetry).toHaveLength(1);
    expect(state.telemetry[0]).toMatchObject({
      endpoint: '/api/v1/skill/create',
      user_id: OWNER_USER_ID,
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(state.authCalls).toBe(1);
  });
});
