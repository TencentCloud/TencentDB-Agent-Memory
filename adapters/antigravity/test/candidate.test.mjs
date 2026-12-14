import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyFile, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixture, listen } from './panel-fixture.mjs';
import { post } from '../src/client.mjs';

const src = fileURLToPath(new URL('../src/', import.meta.url));
test('packaged Hook command needs no SQLite module or warning suppression', async () => {
  const { archive } = JSON.parse(await readFile(new URL('../hooks.json', import.meta.url), 'utf8'));
  const [command, ...args] = archive.Stop[0].command.split(' ');
  assert.equal(command, 'node');
  assert.deepEqual(args, ['./src/hook.mjs']);
  for (const input of ['{}', '{']) {
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,process.getBuiltinModule=undefined', ...args], { cwd: join(src, '..'), input, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '{}');
    assert.doesNotMatch(result.stderr, /ExperimentalWarning/);
    if (input === '{') assert.match(result.stderr, /Invalid JSON/);
  }
});

test('incompatible Node runtimes get actionable diagnostics without breaking the Hook protocol', () => {
  for (const flags of [
    ['--import', 'data:text/javascript,Map.groupBy=undefined'],
  ]) {
    const run = (script, ...args) => spawnSync(process.execPath, [...flags, join(src, script), ...args], {
      input: '{}', encoding: 'utf8', windowsHide: true,
    });
    const hook = run('hook.mjs');
    const cli = run('manage.mjs', 'doctor');
    for (const result of [hook, cli]) {
      assert.match(result.stderr, /Node\.js 22\.16/);
      assert.ok(result.stderr.includes(process.version));
      assert.doesNotMatch(result.stderr, /ERR_UNKNOWN_BUILTIN_MODULE|at ModuleLoader/);
    }
    assert.equal(hook.status, 0);
    assert.equal(hook.stdout, '{}');
    assert.equal(cli.status, 1);
    assert.equal(cli.stdout, '');
  }
});

test('stdio discovery works before configuration and tool failures stay in the protocol', () => {
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'kb_read', arguments: {} } },
  ];
  const run = spawnSync(process.execPath, [join(src, 'mcp.mjs')], {
    encoding: 'utf8',
    input: requests.map((msg) => JSON.stringify({ jsonrpc: '2.0', ...msg })).join('\n') + '\n',
  });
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
    if (attempts.length === 2) {
      response.writeHead(409).end(
        JSON.stringify({
          code: 409,
          message: 'IN_PROGRESS',
          data: { retryable: true, retry_after_ms: 1 },
        }),
      );
      return;
    }
    response.end(JSON.stringify({ code: 0, data: { duplicate: true, record_id: 'first-write' } }));
  });
  const result = await post(
    { panel, key: 'test', service: 'test' }, { session_id: 'test' },
    'capture/append', { event_id: 'test:1:0' }, true,
  );
  assert.deepEqual(result, { duplicate: true, record_id: 'first-write' });
  assert.equal(attempts.length, 3);
  assert.equal(new Set(attempts).size, 1);
});

test('turn recall enforces the injection budget and lets a turn continue when reads fail', async (t) => {
  const { hook, faults } = await fixture(t);
  const turn = async () => {
    const output = await hook({
      conversationId: randomUUID(), hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'budget',
    }).done;
    assert.equal(output.code, 0, output.err);
    return output.value;
  };
  faults.before = (action, _, res) => action === 'context' && res.end(JSON.stringify({
    code: 0, data: { items: [{ content: 'x'.repeat(10000) }] },
  }));
  const text = (await turn()).injectSteps[0].systemMessage.systemMessage;
  assert.ok(text.endsWith('[truncated]') && text.length <= 4000);
  faults.before = (_, __, res) => res.writeHead(503).end(JSON.stringify({ code: 503 }));
  assert.deepEqual(await turn(), {});
});
