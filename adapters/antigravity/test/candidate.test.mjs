import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, cp, readFile, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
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
test('history preview reads the verified log without credentials, network or a cursor', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tdam-preview-'));
  try {
    const id = randomUUID();
    const dir = join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs');
    await mkdir(dir, { recursive: true });
    await cp(
      new URL('./fixtures/desktop-stop/transcript.jsonl', import.meta.url),
      join(dir, 'transcript_full.jsonl'),
    );
    const state = join(home, 'state');
    const res = spawnSync(
      process.execPath,
      [join(src, 'manage.mjs'), 'import', '--session', id, '--dry-run', '--extract', 'both'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          TDAI_USER_KEY: '',
          TDAI_AGY_STATE_DIR: state,
        },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout).sessions, [
      { id, chat: 4, skill: 4, confirmed: 0, skipped: 0 },
    ]);
    await assert.rejects(access(state), { code: 'ENOENT' });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('sync retries a lost response and a leased event with the original payload', async () => {
  const attempts = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const data of request) body += data;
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
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const result = await post(
      { panel: 'http://127.0.0.1:' + server.address().port, key: 'test', service: 'test' },
      { session_id: 'test' },
      'capture/append',
      { event_id: 'test:1:0' },
      true,
    );
    assert.deepEqual(result, { duplicate: true, record_id: 'first-write' });
    assert.equal(attempts.length, 3);
    assert.equal(new Set(attempts).size, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('turn recall enforces the injection budget and lets a turn continue when reads fail', async () => {
  let available = true;
  const server = createServer((request, response) => {
    request.resume();
    if (!available) return response.writeHead(503).end(JSON.stringify({ code: 503 }));
    if (request.url.endsWith('/binding/resolve')) return response.end(JSON.stringify({
      code: 0, data: { user_id: 'owner', protocol_version: 1, capabilities: ['capture/append'] },
    }));
    const data = request.url.endsWith('/context')
      ? { items: [{ content: 'x'.repeat(10000) }] }
      : { items: [], total: 0 };
    response.end(JSON.stringify({ code: 0, data }));
  });
  const state = await mkdtemp(join(tmpdir(), 'tdam-budget-'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const turn = async () => {
    const child = spawn(process.execPath, [join(src, 'hook.mjs')], {
      windowsHide: true,
      env: {
        ...process.env,
        TDAI_PANEL_URL: 'http://127.0.0.1:' + server.address().port,
        TDAI_AGY_STATE_DIR: state,
        TDAI_SERVICE_ID: 'test',
        TDAI_TEAM_ID: 'test',
        TDAI_AGENT_ID: 'test',
        TDAI_USER_KEY: 'test',
      },
    });
    const done = once(child, 'close');
    let output = '';
    child.stdout.on('data', (bytes) => (output += bytes));
    child.stderr.resume();
    child.stdin.end(
      JSON.stringify({
        conversationId: randomUUID(),
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        lastUserInput: 'budget',
      }),
    );
    assert.equal((await done)[0], 0);
    return JSON.parse(output);
  };
  try {
    const text = (await turn()).injectSteps[0].systemMessage.systemMessage;
    assert.ok(text.endsWith('[truncated]') && text.length <= 4000);
    available = false;
    assert.deepEqual(await turn(), {});
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(state, { recursive: true, force: true });
  }
});
