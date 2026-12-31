/**
 * Local first-open auto login (#2081).
 *
 * `GET /api/v1/meta/local-admin` only hands out the default instance's
 * system_admin session when IdP is disabled AND the request arrives over the
 * loopback interface. Remote / IdP deployments fall back to the regular
 * user_key / WOA login flow (403 / 404), and the public instance list keeps
 * omitting the admin credential.
 */
import { serve } from '@hono/node-server';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPanelConfig } from '../../src/panel/config/panel-config.js';
import { buildPanelApp } from '../../src/panel/http/app.js';
import { buildPanelDeps } from '../../src/panel/panel-deps.js';

const INSTANCE_ID = 'inst-local';
const INSTANCE_NAME = 'Local';
const ADMIN_KEY = 'sk-mem-local-admin-key';
const ADMIN_USER = {
  user_id: 'usr-admin',
  user_type: 'system_admin',
  username: 'admin',
  created_at: '2026-12-01T00:00:00.000Z',
};

interface Envelope {
  code: number;
  message: string;
  data: unknown;
}

interface GatewayState {
  calls: Array<{ path: string; body: Record<string, unknown> }>;
  verify: { valid: boolean; user: Record<string, unknown> | null };
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendJson(res: http.ServerResponse, env: Envelope): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ...env, request_id: 'mock-req' }));
}

async function startGateway(state: GatewayState): Promise<{ server: http.Server; endpoint: string }> {
  const server = http.createServer(async (req, res) => {
    const reqPath = req.url ?? '';
    const body = await readBody(req);
    state.calls.push({ path: reqPath, body });
    if (reqPath === '/v3/meta/auth/verify') {
      return sendJson(res, { code: 0, message: 'ok', data: state.verify });
    }
    return sendJson(res, { code: 404, message: 'unknown action', data: null });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, endpoint: `http://127.0.0.1:${port}` };
}

const ENV_KEYS = [
  'METADATA_INSTANCES_CONFIG',
  'LOG_LEVEL',
  'UI_DIST_DIR',
  'PANEL_AGENT_TEMPLATE_DIR',
  'PANEL_AUTH_IDENTITY_STORE_PATH',
  'PANEL_AUTH_MODE',
  'PANEL_AUTH_IDP_ENABLED',
  'PANEL_AUTH_IDP_WOA_ENABLED',
  'PANEL_AUTH_USER_KEY_ENABLED',
];

/** Fake @hono/node-server connection env for `app.fetch()` calls. */
function connEnv(remoteAddress: string) {
  return {
    incoming: { socket: { remoteAddress, remotePort: 40000, remoteFamily: 'IPv4' } },
  };
}

describe('GET /api/v1/meta/local-admin (#2081)', () => {
  let state: GatewayState;
  let gateway: http.Server;
  let workDir: string;
  let savedEnv: Record<string, string | undefined>;
  let panel: ReturnType<typeof serve> | undefined;
  let app: ReturnType<typeof buildPanelApp>;

  beforeEach(async () => {
    state = { calls: [], verify: { valid: true, user: ADMIN_USER } };
    const gw = await startGateway(state);
    gateway = gw.server;

    workDir = mkdtempSync(path.join(tmpdir(), 'panel-local-admin-'));
    const instancesFile = path.join(workDir, 'instances.json');
    writeFileSync(
      instancesFile,
      JSON.stringify({
        instances: [{ id: INSTANCE_ID, name: INSTANCE_NAME, gateway_endpoint: gw.endpoint, api_key: ADMIN_KEY }],
      }),
    );

    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.METADATA_INSTANCES_CONFIG = instancesFile;
    process.env.LOG_LEVEL = 'error';
    process.env.UI_DIST_DIR = workDir;
    process.env.PANEL_AGENT_TEMPLATE_DIR = path.join(workDir, 'templates');
    process.env.PANEL_AUTH_IDENTITY_STORE_PATH = path.join(workDir, 'identities.json');

    app = buildPanelApp(buildPanelDeps(loadPanelConfig()));
  });

  afterEach(async () => {
    if (panel) {
      await new Promise<void>((resolve) => panel!.close(() => resolve()));
      panel = undefined;
    }
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(workDir, { recursive: true, force: true });
  });

  async function startPanel(): Promise<string> {
    panel = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => {
      if (panel!.listening) resolve();
      else panel!.once('listening', () => resolve());
    });
    return `http://127.0.0.1:${(panel.address() as AddressInfo).port}`;
  }

  it('returns the default instance system_admin session for a loopback request when IdP is off', async () => {
    const panelUrl = await startPanel();
    const res = await fetch(`${panelUrl}/api/v1/meta/local-admin`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      authenticated: true,
      instance_id: INSTANCE_ID,
      instance_name: INSTANCE_NAME,
      user: ADMIN_USER,
      user_key: ADMIN_KEY,
    });
    expect(state.calls).toEqual([
      { path: '/v3/meta/auth/verify', body: { user_key: ADMIN_KEY } },
    ]);
  });

  it('rejects non-loopback requests with 403 without calling the gateway', async () => {
    const res = await app.fetch(
      new Request('http://panel.test/api/v1/meta/local-admin'),
      connEnv('10.0.0.8'),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ authenticated: false });
    expect(state.calls).toEqual([]);
  });

  it('returns 404 when IdP is configured, even for a loopback request', async () => {
    process.env.PANEL_AUTH_MODE = 'user_key,idp';
    const idpApp = buildPanelApp(buildPanelDeps(loadPanelConfig()));

    const res = await idpApp.fetch(
      new Request('http://panel.test/api/v1/meta/local-admin'),
      connEnv('127.0.0.1'),
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ authenticated: false });
    expect(state.calls).toEqual([]);
  });

  it('returns 401 when the instance credential does not verify as system_admin', async () => {
    state.verify = { valid: true, user: { user_id: 'usr-normal', user_type: 'normal', username: 'bob' } };
    const normalRes = await app.fetch(
      new Request('http://panel.test/api/v1/meta/local-admin'),
      connEnv('127.0.0.1'),
    );
    expect(normalRes.status).toBe(401);
    expect(await normalRes.json()).toEqual({ authenticated: false });

    state.verify = { valid: false, user: null };
    const invalidRes = await app.fetch(
      new Request('http://panel.test/api/v1/meta/local-admin'),
      connEnv('127.0.0.1'),
    );
    expect(invalidRes.status).toBe(401);
    expect(await invalidRes.json()).toEqual({ authenticated: false });
  });

  it('keeps the public instance list free of the admin credential', async () => {
    const panelUrl = await startPanel();
    const res = await fetch(`${panelUrl}/api/v1/meta/instances`);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { instances: Array<Record<string, unknown>> };
    expect(body.instances).toHaveLength(1);
    expect(body.instances[0]).toMatchObject({
      instance_id: INSTANCE_ID,
      name: INSTANCE_NAME,
    });
    expect(body.instances[0]).not.toHaveProperty('api_key');
    expect(body.instances[0]).not.toHaveProperty('user_key');
  });
});
