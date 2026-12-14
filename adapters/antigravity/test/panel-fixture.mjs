import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../src/', import.meta.url));

export async function listen(t, handle) {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req.setEncoding('utf8')) raw += chunk;
    handle(req, res, raw);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return 'http://127.0.0.1:' + server.address().port;
}

// Each Hook/command gets a fresh OS process. The loopback server injects faults
// at the HTTP boundary, while Core's own contract tests exercise real storage.
export async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'tdam 恢复 '));
  const id = randomUUID();
  const state = join(home, 'state');
  const transcript = (host) =>
    join(home, '.gemini', host, 'brain', id, '.system_generated/logs/transcript_full.jsonl');
  const log = transcript('antigravity');
  const other = transcript('antigravity-cli');
  await mkdir(dirname(log), { recursive: true });
  await mkdir(dirname(other), { recursive: true });
  const rows = new Map();
  const requests = [];
  const faults = {};
  const panel = await listen(t, (request, response, raw) => {
    const data = JSON.parse(raw);
    const action = request.url.split('antigravity/')[1];
    requests.push({ action, data });
    const ok = (value) => response.end(JSON.stringify({ code: 0, data: value }));
    if (faults.before?.(action, data, response)) return;
    if (action === 'binding/resolve' || action === 'binding/check') {
      return ok({
        protocol_version: 1,
        capabilities: ['capture/append'],
        user_id: request.headers['x-tdai-user-key'] === 'another-user' ? 'other' : 'owner',
      });
    }
    if (action !== 'capture/append') return ok({ items: [], total: 0 });
    const { channel, event_id } = data;
    const key = channel + ':' + event_id;
    const duplicate = rows.has(key);
    if (!duplicate) rows.set(key, { channel, event_id, record_id: randomUUID(), result: { accepted: true } });
    if (!faults.after?.(data, response)) ok({ ...rows.get(key), duplicate });
  });
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TDAI_AGY_STATE_DIR: state,
    TDAI_PANEL_URL: panel,
    TDAI_SERVICE_ID: 'service',
    TDAI_USER_KEY: 'private-key',
    TDAI_TEAM_ID: 'team',
    TDAI_AGENT_ID: 'agent',
    TDAI_TASK_ID: '',
    TDAI_AGY_CAPTURE_SKILL: 'false',
  };
  function child(script, args, event, overrides) {
    const proc = spawn(process.execPath, [join(src, script), ...args], {
      env: { ...env, ...overrides },
      windowsHide: true,
      timeout: 15000,
    });
    let out = '',
      err = '';
    proc.stdout.on('data', (s) => (out += s));
    proc.stderr.on('data', (s) => (err += s));
    proc.stdin.end(event && JSON.stringify(event));
    const done = once(proc, 'close').then(([code]) => {
      assert.doesNotMatch(err + out, /private-key|private body/);
      return { code, err, value: out && JSON.parse(out) };
    });
    return { proc, done };
  }
  const hook = (event, overrides) =>
    child(
      'hook.mjs',
      [],
      {
        hookEventName: 'Stop',
        conversationId: id,
        transcriptPath: log,
        ...event,
      },
      overrides,
    );
  const call = async (args, overrides, expected = 0) => {
    const result = await child('manage.mjs', args, undefined, overrides).done;
    assert.equal(result.code, expected, result.err + JSON.stringify(result.value));
    return result.value;
  };
  return { rows, requests, faults, state, env, id, log, other, hook, call, child };
}
