import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, listen, localEnv, reply, sandbox, src } from './panel-fixture.mjs';
import { post } from '../src/client.mjs';

function runNode(args, input, env) {
  return spawnSync(process.execPath, args, { cwd: join(src, '..'), env, input, encoding: 'utf8', windowsHide: true });
}

test('packaged Hook command needs no SQLite module or warning suppression', async () => {
  const { archive } = JSON.parse(await readFile(new URL('../hooks.json', import.meta.url), 'utf8'));
  const [command, ...args] = archive.Stop[0].command.split(' ');
  assert.equal(command, 'node');
  assert.deepEqual(args, ['./src/hook.mjs']);
  for (const input of ['{}', '{']) {
    const result = runNode(['--import', 'data:text/javascript,process.getBuiltinModule=undefined', ...args], input);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '{}');
    assert.doesNotMatch(result.stderr, /ExperimentalWarning/);
    if (input === '{') assert.match(result.stderr, /Invalid JSON/);
  }
});

test('incompatible Node runtimes get actionable diagnostics without breaking the Hook protocol', () => {
  for (const [args, code, output] of [
    [['./src/hook.mjs'], 0, '{}'], [['./src/manage.mjs', 'doctor'], 1, ''],
  ]) {
    const result = runNode(['--import', 'data:text/javascript,Map.groupBy=undefined', ...args], '{}');
    assert.equal(result.status, code);
    assert.equal(result.stdout, output);
    assert.match(result.stderr, /Node\.js 22\.16/);
    assert.ok(result.stderr.includes(process.version));
    assert.doesNotMatch(result.stderr, /ERR_UNKNOWN_BUILTIN_MODULE|at ModuleLoader/);
  }
});

test('stdio discovery works before configuration and tool failures stay in the protocol', (t) => {
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'kb_read', arguments: {} } },
  ];
  const input = requests.map(msg => JSON.stringify({ jsonrpc: '2.0', ...msg })).join('\n') + '\n';
  const run = runNode(['./src/mcp.mjs'], input, localEnv(sandbox(t)));
  assert.equal(run.status, 0, run.stderr);
  const [hello, list, failed] = run.stdout.trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(hello.result.protocolVersion, '2025-03-26');
  assert.equal(list.result.tools.length, 9);
  for (const tool of list.result.tools) assert.ok(('mcp__tdam_mem__' + tool.name).length <= 64);
  assert.equal(failed.result.isError, true);
});

test('history preview reads the verified log without credentials, network or a cursor', async (t) => {
  const { id, log, state, requests, call } = await fixture(t);
  await copyFile(new URL('./fixtures/desktop-stop/transcript.jsonl', import.meta.url), log);
  const result = await call(['import', '--session', id, '--dry-run', '--extract', 'both'], {
    TDAI_USER_KEY: '', TDAI_PANEL_URL: '', TDAI_SERVICE_ID: '', TDAI_TEAM_ID: '', TDAI_AGENT_ID: '',
  });
  assert.deepEqual(result.sessions, [{ id, chat: 4, skill: 4, confirmed: 0, skipped: 0 }]);
  assert.equal(requests.length, 0);
  await assert.rejects(access(state), { code: 'ENOENT' });
});

test('sync retries a lost response and a leased event with the original payload', async (t) => {
  const attempts = [];
  const panel = await listen(t, (request, response, body) => {
    attempts.push(body);
    if (attempts.length === 1) return request.socket.destroy();
    if (attempts.length === 2) return reply(response, {
      code: 409, message: 'IN_PROGRESS', data: { retryable: true, retry_after_ms: 1 },
    }, 409);
    reply(response, { code: 0, data: { duplicate: true, record_id: 'first-write' } });
  });
  const result = await post(
    { panel, key: 'test', service: 'test' }, { session_id: 'test' },
    'capture/append', { event_id: 'test:1:0' }, true,
  );
  assert.deepEqual(result, { duplicate: true, record_id: 'first-write' });
  assert.equal(attempts.length, 3);
  assert.equal(new Set(attempts).size, 1);
});
