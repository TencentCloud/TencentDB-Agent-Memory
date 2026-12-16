import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../src/', import.meta.url));

export function sandbox(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tdam 测试 ')));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  return home;
}

export function localEnv(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) if (key.startsWith('TDAI_') || key === 'PANEL_URL') delete env[key];
  return env;
}

export function transcript(home, host, id) {
  const dir = join(home, '.gemini', host, 'brain', id, '.system_generated/logs');
  mkdirSync(dir, { recursive: true });
  return join(dir, 'transcript_full.jsonl');
}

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
export async function fixture(t, { batch = false } = {}) {
  const home = sandbox(t);
  const id = randomUUID();
  const state = join(home, 'state');
  const log = transcript(home, 'antigravity', id);
  const other = transcript(home, 'antigravity-cli', id);
  const batches = [];
  const rows = new Map();
  const requests = [];
  const faults = {};
  const panel = await listen(t, (request, response, raw) => {
    const data = JSON.parse(raw);
    const action = request.url.split('antigravity/')[1];
    requests.push({ action, data });
    const ok = (value) => response.end(JSON.stringify({ code: 0, data: value }));
    if (faults.before?.(action, data, response, request)) return;
    if (action === 'binding/resolve' || action === 'binding/check') {
      return ok({
        protocol_version: 1,
        capabilities: batch ? ['capture/append', 'capture/batch'] : ['capture/append'],
        user_id: request.headers['x-tdai-user-key'] === 'another-user' ? 'other' : 'owner',
      });
    }
    if (action !== 'capture/append') return ok({ items: [], total: 0 });
    const { channel } = data;
    const events = data.events ?? [data.event];
    if (batch) batches.push(events.map(event => event.step));
    const results = [];
    for (const event of events) {
      const refusal = faults.event?.(event);
      if (refusal) {
        results.push(refusal);
        break;
      }
      const event_id = data.events ? [data.session_id, event.step, event.fragment].join(':') : data.event_id;
      const key = channel + ':' + event_id;
      const duplicate = rows.has(key);
      if (!duplicate) rows.set(key, { channel, event_id, record_id: randomUUID(), result: { accepted: true } });
      results.push({ code: 0, data: { ...rows.get(key), duplicate } });
    }
    if (faults.after?.(data, response)) return;
    if (data.events) ok({ results });
    else response.end(JSON.stringify(results[0]));
  });
  const env = {
    ...localEnv(home),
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
    let out = '', err = '';
    proc.stdout.on('data', (s) => (out += s));
    proc.stderr.on('data', (s) => (err += s));
    proc.stdin.end(event && JSON.stringify(event));
    const done = once(proc, 'close').then(([code]) => {
      assert.doesNotMatch(err + out, /private-key|private body/);
      return { code, err, value: out && JSON.parse(out) };
    });
    return { proc, done };
  }
  const hook = (event, overrides) => child('hook.mjs', [], {
    hookEventName: 'Stop', conversationId: id, transcriptPath: log, ...event,
  }, overrides);
  const call = async (args, overrides, expected = 0) => {
    const result = await child('manage.mjs', args, undefined, overrides).done;
    assert.equal(result.code, expected, result.err + JSON.stringify(result.value));
    return result.value;
  };
  return { rows, requests, batches, faults, state, env, id, log, other, hook, call, child };
}
