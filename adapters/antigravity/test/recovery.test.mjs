import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { access, appendFile, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { digest, withSession } from '../src/state.mjs';

const jsonFile = (state, id) => join(state, 'sessions', id + '.json');
const loadState = async (state, id) => JSON.parse(await readFile(jsonFile(state, id), 'utf8'));

const src = fileURLToPath(new URL('../src/', import.meta.url));
const input = (step) =>
  JSON.stringify({
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    step_index: step,
    content: '<USER_REQUEST>\nprivate body\n</USER_REQUEST>',
  }) + '\n';

// Each Hook/command gets a fresh OS process. The loopback server injects faults
// at the HTTP boundary, while Core's own contract tests exercise real storage.
async function fixture(t) {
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
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const bytes of request) raw += bytes;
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
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(home, { recursive: true, force: true });
  });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TDAI_AGY_STATE_DIR: state,
    TDAI_PANEL_URL: 'http://127.0.0.1:' + server.address().port,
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

test('concurrent Stop and import share IDs, merge two host copies and isolate a partial Skill failure', async (t) => {
  const { rows, faults, log, other, hook, call, id } = await fixture(t);
  for (const file of [log, other]) await writeFile(file, input(0) + input(1));
  const [a, b, preview] = await Promise.all([hook().done, hook().done, call(['import', '--all'])]);
  assert.deepEqual([a.code, b.code, a.value, b.value], [0, 0, {}, {}]);
  assert.equal(preview.sessions.length, 1);
  assert.equal(preview.summary.scanned, 2);
  assert.equal(rows.size, 2);
  faults.before = (action, data, res) => {
    if (data.channel === 'skill' && data.event.step === 1) {
      res.end(JSON.stringify({ code: 409, message: 'EVENT_CONFLICT', request_id: 'trace-123' }));
      return true;
    }
  };
  const failed = await call(['import', '--all', '--extract', 'both'], {}, 1);
  assert.deepEqual(failed.summary, { scanned: 4, confirmed: 1, skipped: 2, pending: 1, errors: 1 });
  assert.match(failed.errors[0].message, /EVENT_CONFLICT/);
  assert.equal(rows.size, 3);
  assert.deepEqual((await call(['status'], { TDAI_USER_KEY: '' })).pending, [
    { session: id, channel: 'skill', step: 1, fragment: 0, trace_id: 'trace-123' },
  ]);
  delete faults.before;
  const recovered = await call(['import', '--session', id, '--extract', 'both']);
  assert.deepEqual(recovered.summary, { scanned: 4, confirmed: 1, skipped: 3, pending: 0, errors: 0 });
  assert.equal(rows.size, 4);
  assert.deepEqual((await call(['status'])).pending, []);
});

test('exiting before and after remote commit keeps the pointer until a confirmed replay', async (t) => {
  const { rows, requests, faults, log, hook, call, id } = await fixture(t);
  await writeFile(log, input(0) + input(1));
  for (const phase of ['before', 'after']) {
    const child = hook();
    const crash = () => {
      child.proc.kill();
      return true;
    };
    if (phase === 'before') faults.before = (action) => action === 'capture/append' && crash();
    else faults.after = crash;
    assert.notEqual((await child.done).code, 0);
    delete faults[phase];
    assert.equal(rows.size, phase === 'before' ? 0 : 1);
    assert.equal((await call(['status'])).pending[0].step, 0);
  }
  const replay = await call(['sync', '--session', id]);
  assert.deepEqual(replay.summary, { scanned: 2, confirmed: 1, skipped: 1, pending: 0, errors: 0 });
  const submitted = requests.filter(({ data }) => data.event?.step === 0);
  assert.equal(submitted.length, 3);
  assert.equal(new Set(submitted.map((r) => JSON.stringify(r))).size, 1);
  assert.equal(rows.size, 2);
  assert.deepEqual((await call(['status'])).pending, []);
});

test('an old Panel cannot capture, rotated keys resume but other accounts and targets cannot', async (t) => {
  const { rows, faults, log, hook, call, requests, state, id } = await fixture(t);
  await writeFile(log, input(0));
  for (const result of [
    '<html>private-key</html>',
    JSON.stringify({ code: 0, data: { protocol_version: 1 } }),
  ]) {
    faults.before = (_, data, res) => res.end(result);
    const response = await hook().done;
    assert.match(response.err, /Upgrade Core and Panel/);
    assert.deepEqual(response.value, {});
    assert.equal(rows.size, 0);
  }
  delete faults.before;
  assert.equal((await call(['sync', '--all'])).summary.confirmed, 1);
  await appendFile(log, input(1));
  const other = await hook({}, { TDAI_USER_KEY: 'another-user' }).done;
  assert.match(other.err, /ACCOUNT_CHANGED/);
  const moved = await call(['sync', '--all'], { TDAI_AGENT_ID: 'different' }, 1);
  assert.match(moved.errors[0].message, /BINDING_CONFLICT/);
  const turn = await hook(
    { hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'private body' },
    { TDAI_USER_KEY: 'another-user' },
  ).done;
  assert.deepEqual(turn.value, {});
  assert.ok(!requests.some((r) => r.action === 'context'));
  const rotated = await call(['sync', '--all'], { TDAI_USER_KEY: 'rotated' });
  assert.equal(rotated.summary.confirmed, 1);
  assert.equal(rotated.summary.skipped, 1);
  assert.equal(requests.filter((r) => r.action === 'capture/append').length, 2);
  const onDisk = await readFile(jsonFile(state, id));
  assert.ok(!onDisk.includes('private body') && !onDisk.includes('private-key'));
});

test('turn reuses the caller assertion but always checks current read permissions', async (t) => {
  const { requests, hook, faults } = await fixture(t);
  await hook({ hookEventName: 'SessionStart' }).done;
  requests.length = 0;
  faults.before = (action, data, res) => {
    if (action === 'binding/resolve') return false;
    res.writeHead(403).end(JSON.stringify({ code: 403, message: 'ASSET_NOT_BOUND' }));
    return true;
  };
  const turn = { hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'test' };
  assert.deepEqual((await hook(turn).done).value, {});
  assert.deepEqual(
    requests.map((r) => r.action),
    ['context'],
  );
  assert.equal(requests[0].data.include_assets, true);
  assert.ok(requests.every((r) => r.data.user_id === 'owner'));
  requests.length = 0;
  await hook(turn, { TDAI_USER_KEY: 'rotated' }).done;
  assert.equal(requests[0].action, 'binding/resolve');
  assert.deepEqual(
    requests.map((r) => r.action),
    ['binding/resolve', 'context'],
  );
});

test('turn reads memory and visible skills together, pages past filtered rows and supports v1', async (t) => {
  const { requests, hook, faults } = await fixture(t);
  const turn = { hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'glacier' };
  const skill = { asset_type: 'skill', asset_id: 'ice', name: 'glacier' };
  let page = { items: [skill], total: 1 };
  let generation = 0;
  faults.before = (action, data, res) => {
    if (action === 'binding/resolve') return false;
    const value =
      action === 'context'
        ? { items: [{ content: 'blue ' + ++generation }], asset_page: page }
        : { items: [skill], total: 101 };
    res.end(JSON.stringify({ code: 0, data: value }));
    return true;
  };
  await hook({ hookEventName: 'SessionStart' }).done;
  for (const [first, offsets] of [
    [page, []],
    [{ items: [], total: 101 }, [100]],
    [undefined, [0, 100]],
    [null, []],
  ]) {
    page = first;
    requests.length = 0;
    const result = await hook(turn).done;
    const text = result.value.injectSteps[0].systemMessage.systemMessage;
    assert.match(text, /Memory: blue/);
    assert.equal(text.includes('Skill ice: glacier'), page !== null);
    assert.equal(requests[0].action, 'context');
    assert.deepEqual(
      requests.slice(1).map((r) => r.data.offset),
      offsets,
    );
  }
  requests.length = 0;
  assert.deepEqual((await hook({ ...turn, invocationNum: 1 }).done).value, {});
  assert.equal(requests.length, 0);
});

test('partial JSONL and background continuation retain a pending cursor without a receipt cache', async (t) => {
  const { rows, requests, log, hook, call } = await fixture(t);
  await writeFile(log, input(0) + input(1).trim());
  await hook().done;
  assert.equal(rows.size, 1);
  assert.equal((await call(['status'])).pending.length, 1);
  await appendFile(log, '\n');
  await hook({ fullyIdle: false, continuationActive: true }).done;
  assert.equal(rows.size, 2);
  assert.equal((await call(['status'])).pending.length, 1);
  await hook({ fullyIdle: true, continuationActive: true }).done;
  assert.equal(requests.filter((r) => r.action === 'capture/append').length, 2);
  assert.deepEqual((await call(['status'])).pending, []);
  await appendFile(log, '{"invalid":"private body"}\n');
  const failed = await call(['import', '--all'], {}, 1);
  assert.match(failed.errors[0].message, /unknown transcript format/);
  assert.equal(failed.summary.skipped, 2);
  assert.equal(rows.size, 2);
});

test('permission failures and mismatched receipts cannot advance a local acknowledgment', async (t) => {
  const { rows, faults, log, hook, call, requests } = await fixture(t);
  await writeFile(log, input(0));
  await call(['setup', '--no-recall', '--no-capture']);
  assert.deepEqual((await hook().done).value, {});
  assert.equal(requests.length, 0);
  await call(['setup']);
  await appendFile(log, input(1));
  for (const status of [403, 200]) {
    faults.before = (action, data, res) => {
      if (action !== 'capture/append') return;
      res.writeHead(status).end(
        JSON.stringify({
          code: 403,
          message: 'TARGET_NOT_WRITABLE',
          trace_id: 'denied',
        }),
      );
      return true;
    };
    const rejected = await call(['sync', '--all'], {}, 1);
    assert.equal(rejected.summary.pending, 1);
    assert.equal(rejected.summary.skipped, 0);
    assert.equal((await call(['status'])).pending[0].trace_id, 'denied');
    assert.equal(rows.size, 0);
  }
  delete faults.before;
  faults.after = (data, res) =>
    res.end(
      JSON.stringify({
        code: 0,
        data: { channel: 'chat', event_id: 'unrelated', duplicate: false, record_id: 'wrong' },
      }),
    );
  const mismatch = await call(['sync', '--all'], {}, 1);
  assert.equal(mismatch.summary.pending, 1);
  assert.equal(rows.size, 1);
  delete faults.after;
  const replay = await call(['sync', '--all']);
  assert.equal(replay.summary.skipped, 1);
  assert.equal(rows.size, 1);
  assert.deepEqual((await call(['status'])).pending, []);
});

test('one overall Hook deadline also covers a stalled second read', async (t) => {
  const { faults, hook, requests } = await fixture(t);
  faults.before = (action) => action !== 'binding/resolve';
  const start = Date.now();
  const results = await Promise.all([
    hook({ hookEventName: 'SessionStart' }).done,
    hook({ hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'private body' }).done,
  ]);
  assert.ok(requests.some((r) => r.action === 'context'));
  assert.deepEqual(
    results.map((r) => [r.code, r.value]),
    [
      [0, {}],
      [0, {}],
    ],
  );
  assert.ok(Date.now() - start < 4000, 'stalled reads exceeded the Hook budget plus process overhead');
});

test('IDE Stop isolates unreadable input and archives later rows, repaired input can be synced', async (t) => {
  const { log, rows, hook, call, requests } = await fixture(t);
  const ide = log.replace('antigravity', 'antigravity-ide');
  await mkdir(dirname(ide), { recursive: true });
  const inline = (step, body) => JSON.stringify({ ...JSON.parse(input(step)), content: body }) + '\n';
  const initial =
    input(0) + inline(1, '<USER_REQUEST>inline</USER_REQUEST>\n<ATTACHMENTS>hidden</ATTACHMENTS>');
  await writeFile(ide, initial + inline(2, 'unframed private body') + input(3));
  const stop = () => hook({ transcriptPath: ide }).done;
  assert.match((await stop()).err, /unknown user input framing/);
  assert.deepEqual(
    requests.filter((r) => r.data.event).map((r) => r.data.event.content),
    ['private body', 'inline', 'private body'],
  );
  assert.equal((await call(['status'])).isolated[0].step, 2);
  await appendFile(ide, input(4));
  await stop();
  assert.equal(rows.size, 4);
  await writeFile(ide, initial + input(2) + input(3) + input(4));
  assert.equal((await call(['sync', '--all'])).summary.confirmed, 1);
  assert.deepEqual((await call(['status'])).isolated, []);
  assert.equal(rows.size, 5);
  const bad = ide.replace('antigravity-ide', 'antigravity-ide-other');
  await mkdir(dirname(bad), { recursive: true });
  await writeFile(bad, input(5));
  assert.match((await hook({ transcriptPath: bad }).done).err, /Unexpected transcript path/);
  assert.equal(rows.size, 5);
});

test('Stop seeks past 24 MiB, keeps separate channel cursors and resets on rewrite or rotation', async (t) => {
  const { rename, stat } = await import('node:fs/promises');
  const { state, log, hook, requests, rows, id } = await fixture(t);
  const both = () => hook({}, { TDAI_AGY_CAPTURE_SKILL: 'true' }).done;
  const filler =
    JSON.stringify({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'x'.repeat(1024) }) + '\r\n';
  await writeFile(log, input(0) + filler.repeat(24576) + input(1).trim());
  assert.doesNotMatch((await both()).err, /\[tdam\]/);
  const size = (await stat(log)).size;
  assert.ok(size >= 24 * 1024 * 1024);
  const offsets = async () => Object.values((await loadState(state, id)).cursors).map(r => r.offset).sort((a,b) => a-b);
  const first = size - Buffer.byteLength(input(1).trim());
  assert.deepEqual(await offsets(), [first, first]);
  await appendFile(log, '\n');
  await hook().done;
  assert.deepEqual(await offsets(), [first, size + 1]);
  await both();
  assert.deepEqual(await offsets(), [size + 1, size + 1]);
  assert.equal(requests.filter((r) => r.data.event?.step === 0).length, 2);
  // The line completed while the Skill channel was off.
  assert.equal(rows.size, 3);
  await writeFile(log, input(2));
  await both();
  assert.equal(rows.size, 5);
  await writeFile(log, input(3) + input(4));
  await both();
  assert.equal(rows.size, 9);
  await rename(log, log + '.old');
  await writeFile(log, input(5) + input(6));
  await both();
  assert.equal(rows.size, 13);
});

test('Stop and import share coding tool IDs and never send tool output to Chat', async (t) => {
  const { log, hook, requests, call } = await fixture(t);
  const names = ['run_command', 'edit_file', 'write_file', 'grep_search'];
  const rows = [
    { type: 'PLANNER_RESPONSE', tool_calls: names.map((name) => ({ name, args: name })) },
    ...names.map((name) => ({ type: 'GENERIC', tool_name: name, content: 'output-' + name })),
  ];
  await writeFile(log, rows.map((row, step_index) =>
    JSON.stringify({ step_index, source: 'MODEL', status: 'DONE', ...row }) + '\n',
  ).join(''));
  const sent = () => requests.filter((r) => r.action === 'capture/append').map((r) => r.data);
  await hook().done;
  assert.deepEqual(sent(), []);
  await hook({}, { TDAI_AGY_CAPTURE_SKILL: 'true' }).done;
  assert.deepEqual(sent(), [], 'enabling the environment flag cannot backfill disabled calls');
  await appendFile(log, rows.map((row, i) =>
    JSON.stringify({ step_index: i + 10, source: 'MODEL', status: 'DONE', ...row }) + '\n',
  ).join(''));
  await hook({}, { TDAI_AGY_CAPTURE_SKILL: 'true' }).done;
  assert.deepEqual(sent().map(({ channel, event }) => [channel, event.fragment, event.tool_name, event.result]),
    names.map((name, i) => ['skill', i, name, 'output-' + name]));
  const preview = await call(['sync', '--all', '--extract', 'both', '--dry-run']);
  assert.equal(preview.summary.scanned, names.length);
  const synced = await call(['sync', '--all', '--extract', 'both']);
  assert.equal(synced.summary.scanned, names.length);
  assert.equal(synced.summary.confirmed, 0);
  assert.equal(sent().length, names.length);
  const replay = await call(['import', '--all', '--extract', 'both']);
  assert.equal(replay.summary.skipped, names.length);
  assert.equal(replay.summary.confirmed, names.length);
  assert.equal(sent().length, 2 * names.length);
});

test('unresolved tool batch is reread after append and a failed channel does not skip its event', async (t) => {
  const { log, hook, rows, faults, requests } = await fixture(t);
  const both = () => hook({}, { TDAI_AGY_CAPTURE_SKILL: 'true' }).done;
  const row = (step, fields) =>
    JSON.stringify({ step_index: step, source: 'MODEL', status: 'DONE', ...fields }) + '\n';
  await writeFile(
    log,
    input(0) + row(1, { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', id: 'f' }] }),
  );
  await both();
  assert.equal(rows.size, 2);
  await appendFile(log, row(2, { type: 'GENERIC', tool_call_id: 'f', content: 'ok' }) + input(3));
  faults.before = (action, data, res) => {
    if (data.event?.step === 1) return res.end(JSON.stringify({ code: 503 }));
  };
  await both();
  assert.equal(rows.size, 3);
  delete faults.before;
  await both();
  assert.equal(rows.size, 5);
  assert.equal(requests.filter((r) => r.data.event?.step === 3 && r.data.channel === 'chat').length, 1);
  assert.equal(requests.filter((r) => r.data.event?.role === 'tool_pair').length, 2);
});

test('configured recall survives a slow context, limits paging and renders authorized shared sources', async (t) => {
  const { faults, requests, hook, call, env } = await fixture(t);
  await call(['setup', '--turn-timeout-ms', '2600', '--startup-timeout-ms', '3300']);
  const status = await call(['status']);
  assert.equal(status.turnTimeoutMs, 2600);
  assert.equal(status.startupTimeoutMs, 3300);
  const source = {
    asset_id: 'borrowed',
    items: [{ content: 'cobalt' }],
    profile: { content: 'guest profile' },
    scenarios: { entries: [{ path: 'guest.md' }] },
  };
  const skill = { name: 'ice', asset_id: 'skill-id', asset_type: 'skill' };
  let failPage = false;
  faults.before = (action, data, res) => {
    if (action === 'binding/resolve') return false;
    if (action === 'context') {
      const payload = {
        items: [{ content: (failPage ? 'y' : 'x').repeat(4500) }],
        shared: [source],
        asset_page: { items: [skill], total: 501 },
      };
      setTimeout(() => res.end(JSON.stringify({ code: 0, data: payload })), data.phase === 'turn' ? 750 : 0);
    } else if (failPage) res.writeHead(503).end(JSON.stringify({ code: 503 }));
    else res.end(JSON.stringify({ code: 0, data: { items: [], total: 501 } }));
    return true;
  };
  const result = await hook({ hookEventName: 'SessionStart' }).done;
  assert.match(JSON.stringify(result.value), /Shared \[borrowed\] Profile: guest profile/);
  assert.match(JSON.stringify(result.value), /guest\.md/);
  for (const fail of [false, true]) {
    failPage = fail;
    requests.length = 0;
    const turn = await hook({ hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'ice' }).done;
    const text = turn.value.injectSteps[0].systemMessage.systemMessage;
    assert.match(text, /Shared \[borrowed\] Memory: cobalt/);
    assert.match(text, /Skill skill-id: ice/);
    assert.ok(text.length <= 4000);
    assert.deepEqual(
      requests.map((r) => r.action),
      ['context', 'assets/query'],
    );
    assert.ok(requests[0].data.read_timeout_ms > 750 && requests[0].data.read_timeout_ms <= 2600);
    assert.equal(requests[1].data.offset, 100);
  }
  await call(['setup', '--turn-timeout-ms', '99999'], env, 1);
});

test('24,000 messages leave one small JSON checkpoint and a warm Stop sends nothing', async (t) => {
  const { state, log, hook, call, id, faults } = await fixture(t);
  const batches = batchServer(faults, id);
  await writeFile(log, Array.from({ length: 24000 }, (_, i) => input(i)).join(''));
  assert.equal((await call(['sync', '--session', id])).summary.confirmed, 24000);
  assert.equal(batches.length, 240);
  await hook().done;
  assert.equal(batches.length, 240);
  const data = await readFile(jsonFile(state, id), 'utf8');
  assert.ok(data.length < 2048);
  assert.doesNotMatch(data, /confirmed|private body|private-key/);
  await assert.rejects(access(join(state, 'confirmed.sqlite')), { code: 'ENOENT' });
});

test('warm recall uses the verified caller while a capture owns the session', async (t) => {
  const { state, requests, hook, id } = await fixture(t);
  await hook({ hookEventName: 'SessionStart' }).done;
  requests.length = 0;
  await withSession({ directory: state }, id, async () => {
    const turn = await hook({ hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'ice' }).done;
    assert.equal(requests[0]?.action, 'context', turn.err);
    assert.equal(requests[0].data.user_id, 'owner');
  });
});

test('v1 upgrade keeps pending work and leaves the legacy database untouched', async (t) => {
  const { state, hook, id, call, requests } = await fixture(t);
  await mkdir(state);
  const path = join(state, 'confirmed.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec('CREATE TABLE pending (session TEXT, channel TEXT, attempt TEXT NOT NULL, ' +
    'step INTEGER, fragment INTEGER, trace_id TEXT, PRIMARY KEY (session, channel)); PRAGMA user_version=1');
  legacy.prepare('INSERT INTO pending VALUES (?,?,?,?,?,?)').run(id, 'skill', 'old', 5, 0, null);
  legacy.close();
  await hook({ hookEventName: 'SessionStart' }).done;
  assert.equal((await call(['status'])).pending[0].step, 5);
  const watch = new DatabaseSync(path, { readOnly: true });
  assert.equal(watch.prepare('PRAGMA user_version').get().user_version, 1);
  try {
    const version = () => watch.prepare('PRAGMA data_version').get().data_version;
    const before = version();
    requests.length = 0;
    await hook({ hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'ice' }).done;
    assert.equal(requests[0].action, 'context');
    assert.equal(version(), before);
  } finally {
    watch.close();
  }
});

test('MCP checks status and queries assets without synthetic sessions or binding writes', async (t) => {
  const { requests, child } = await fixture(t);
  for (const name of ['status', 'kb_list', 'skill_find']) {
    const { value } = await child('mcp.mjs', [], {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} },
    }).done;
    assert.ok(!value.result.isError, value.result.content[0].text);
  }
  assert.deepEqual(requests.map((r) => r.action), ['binding/check', 'assets/query', 'assets/query']);
  for (const { data } of requests) {
    assert.equal(data.session_id, undefined);
    assert.equal(data.agent_id, 'agent');
  }
});

test('capture resumes after the off interval, retaining older failed sends and skipping a partial line', async (t) => {
  const { call, hook, log, requests, faults, id } = await fixture(t);
  await call(['setup']);
  await writeFile(log, input(0));
  faults.before = (action, data, res) => action === 'capture/append' && res.end('{"code":403}');
  await hook().done;
  assert.equal((await call(['status'])).pending[0].step, 0);
  delete faults.before;
  await call(['setup', '--no-capture', '--no-recall']);
  requests.length = 0;
  await appendFile(log, input(1) + input(2).trimEnd());
  await hook().done;
  assert.equal(requests.length, 0);
  await call(['setup']);
  await appendFile(log, '\n' + input(3));
  await hook().done;
  const sent = () => requests.filter(r => r.data.event).map(r => r.data.event.step);
  assert.deepEqual(sent(), [0, 3]);
  assert.deepEqual((await call(['status'])).pending, []);
  // No Stop during the second pause. Repeating setup cannot discard the gap.
  await call(['setup', '--no-capture']);
  await appendFile(log, input(4));
  await call(['setup']);
  await call(['setup']);
  await appendFile(log, input(5));
  await hook().done;
  assert.deepEqual(sent(), [0, 3, 5]);
  const recovery = await call(['sync', '--session', id]);
  assert.equal(recovery.summary.confirmed, 0);
  assert.deepEqual(sent(), [0, 3, 5]);
  const replay = await call(['import', '--session', id, '--extract', 'memory']);
  assert.equal(replay.summary.confirmed, 3);
  assert.deepEqual(sent(), [0, 3, 5, 1, 2, 4]);
});

test('enabling Skill never backfills earlier tool results or a pair spanning activation', async (t) => {
  const { call, hook, log, requests, id } = await fixture(t);
  const row = (step_index, fields) =>
    JSON.stringify({ source: 'MODEL', status: 'DONE', step_index, ...fields }) + '\n';
  const tool = (n) => row(n, { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', id: String(n) }] });
  const result = (n) => row(n + 1, { type: 'GENERIC', tool_call_id: String(n), content: 'result-' + n });
  await writeFile(log, input(0));
  await call(['setup']);
  await appendFile(log, input(1) + tool(2) + result(2) + tool(4));
  await hook().done;
  await call(['setup', '--skill']);
  await appendFile(log, result(4) + tool(6) + result(6) + input(8));
  const applied = await hook().done;
  assert.equal(applied.code, 0, applied.err);
  assert.doesNotMatch(applied.err, /\[tdam\]/);
  const steps = (channel) => requests.filter(r => r.data.channel === channel).map(r => r.data.event.step);
  assert.deepEqual(steps('chat'), [1, 8]);
  assert.deepEqual(steps('skill'), [6, 8]);
  await call(['import', '--session', id, '--extract', 'skill']);
  assert.deepEqual(steps('skill'), [6, 8, 0, 1, 2, 4]);
});

test('a shorter replica cannot acknowledge a pending event in another log', async (t) => {
  const { call, hook, id, log, other, faults, rows } = await fixture(t);
  await writeFile(log, input(0) + input(1));
  await hook().done;
  await appendFile(log, input(2));
  faults.before = (action, data, res) => action === 'capture/append' && res.end('{"code":403}');
  await hook().done;
  delete faults.before;
  const pending = (await call(['status', '--session', id])).pending;
  assert.equal(pending[0].step, 2);
  await writeFile(other, input(0) + input(1));
  await hook({ transcriptPath: other }).done;
  assert.deepEqual((await call(['status', '--session', id])).pending, pending);
  assert.equal(rows.size, 2);
  assert.equal((await call(['sync', '--session', id])).summary.confirmed, 1);
  assert.deepEqual((await call(['status'])).pending, []);
  assert.equal(rows.size, 3);
});

test('read-only turns heal a failed startup and a lost binding once, never retry a denial', async (t) => {
  const { call, requests, faults, hook } = await fixture(t);
  await call(['setup', '--no-capture']);
  let offline = true, bound = false, missing = false, forbidden = false;
  faults.before = (action, data, res) => {
    if (action === 'binding/resolve') {
      if (offline) return res.writeHead(503).end('{"code":503}');
      bound = true;
      return;
    }
    if (action !== 'context') return;
    if (forbidden) return res.writeHead(403).end('{"code":403}');
    if (!bound || missing) return res.writeHead(404).end('{"code":404,"message":"BINDING_NOT_FOUND"}');
    return res.end('{"code":0,"data":{"items":[{"content":"healed"}],"asset_page":null}}');
  };
  const turn = { hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'ice' };
  const check = async (actions, success = true) => {
    requests.length = 0;
    const { value } = await hook(turn).done;
    assert.deepEqual(requests.map(r => r.action), actions);
    if (success) assert.match(JSON.stringify(value), /healed/);
    else assert.deepEqual(value, {});
  };
  await hook({ hookEventName: 'SessionStart' }).done;
  offline = false;
  await check(['binding/resolve', 'context']);
  await check(['context'], false);
  bound = false;
  await check(['context', 'binding/resolve', 'context'], false);
  missing = true;
  await check(['context', 'binding/resolve', 'context'], false);
  forbidden = true;
  await check(['context'], false);
});

test('partial tail is visible in sync summary and status until completion', async (t) => {
  const { call, log, id } = await fixture(t);
  await writeFile(log, input(0) + input(1).trimEnd());
  const res = await call(['sync', '--session', id]);
  assert.equal(res.summary.incomplete, 1);
  assert.equal(res.sessions[0].incomplete, true);
  assert.equal((await call(['status'])).pending.length, 1);
  await appendFile(log, '\n');
  assert.equal((await call(['sync', '--session', id])).summary.confirmed, 1);
  assert.deepEqual((await call(['status'])).pending, []);
});

test('v2 pending positions survive upgrade and only a full replay with that event clears them', async (t) => {
  const { call, hook, state, id, log, other } = await fixture(t);
  await mkdir(state);
  const db = new DatabaseSync(join(state, 'confirmed.sqlite'));
  try {
    db.exec('CREATE TABLE pending (session TEXT, channel TEXT, attempt TEXT NOT NULL, ' +
      'step INTEGER, fragment INTEGER, trace_id TEXT, PRIMARY KEY (session, channel)); PRAGMA user_version=2');
    db.prepare('INSERT INTO pending VALUES (?,?,?,?,?,?)').run(id, 'chat', 'v2', 1, 0, 'old');
  } finally {
    db.close();
  }
  await writeFile(other, input(0));
  await hook({ transcriptPath: other }).done;
  assert.equal((await call(['status'])).pending[0].trace_id, 'old');
  await call(['sync', '--session', id]);
  assert.equal((await call(['status'])).pending[0].step, 1);
  await writeFile(log, input(0) + input(1));
  await call(['sync', '--session', id]);
  assert.deepEqual((await call(['status'])).pending, []);
});

test('a changed disabled prefix fails closed until the log is explicitly reviewed', async (t) => {
  const { call, hook, log, rows, id } = await fixture(t);
  await call(['setup', '--no-capture']);
  await writeFile(log, input(0));
  await call(['setup']);
  await writeFile(log, input(9) + input(10));
  const { err } = await hook().done;
  assert.match(err, /CAPTURE_BOUNDARY_CHANGED/);
  assert.equal(rows.size, 0);
  assert.equal((await call(['status'])).pending.length, 1);
  const explicit = await call(['import', '--session', id]);
  assert.equal(explicit.summary.confirmed, 2);
  await appendFile(log, input(11));
  assert.doesNotMatch((await hook().done).err, /CAPTURE_BOUNDARY_CHANGED/);
  assert.equal(rows.size, 3);
  assert.deepEqual((await call(['status'])).pending, []);
});

test('a Stop and a normal sync cannot retire a denied explicit import outside the capture window', async (t) => {
  const { call, hook, id, log, faults, requests } = await fixture(t);
  await writeFile(log, input(0));
  await call(['setup']);
  faults.before = (action, _, res) => action === 'capture/append' && res.end(JSON.stringify({
    code: 4291, message: 'MEMORY_LIMIT_EXCEEDED', data: { retryable: false },
  }));
  const denied = await call(['import', '--session', id], {}, 1);
  assert.match(denied.errors[0].message, /4291 MEMORY_LIMIT_EXCEEDED/);
  delete faults.before;
  await appendFile(log, input(1));
  await hook().done;
  await call(['sync', '--session', id]);
  assert.deepEqual(requests.filter(r => r.data.event).map(r => r.data.event.step), [0, 1]);
  assert.equal((await call(['status'])).pending[0].step, 0);
  assert.equal((await call(['import', '--session', id])).summary.confirmed, 1);
  assert.deepEqual((await call(['status'])).pending, []);
});

test('only a definite first binding denial permits correcting the target', async (t) => {
  const { hook, log, call, requests, faults, id } = await fixture(t);
  await writeFile(log, input(0));
  faults.before = (action, _, res) => action === 'binding/resolve' &&
    res.writeHead(403).end('{"code":403,"message":"TARGET_NOT_WRITABLE"}');
  assert.match((await hook({}, { TDAI_AGENT_ID: 'wrong' }).done).err, /TARGET_NOT_WRITABLE/);
  delete faults.before;
  assert.equal((await call(['sync', '--all'])).summary.confirmed, 1);
  assert.deepEqual(requests.filter(r => r.data.event).map(r => r.data.agent_id), ['agent']);
  assert.match((await hook({}, { TDAI_AGENT_ID: 'wrong' }).done).err, /BINDING_CONFLICT/);
  const other = randomUUID();
  const file = log.replace(id, other);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, input(1));
  faults.before = (_, __, res) => res.writeHead(503).end('{"code":503}');
  const event = { conversationId: other, transcriptPath: file };
  assert.match((await hook(event).done).err, /503/);
  delete faults.before;
  assert.match((await hook(event, { TDAI_AGENT_ID: 'wrong' }).done).err, /BINDING_CONFLICT/);
});

test('history preview reports the effective target and execution checks every expected field before I/O', async (t) => {
  const { call, child, log, env, requests } = await fixture(t);
  await writeFile(log, input(0));
  await call(['setup']);
  const changed = { TDAI_AGENT_ID: 'second', TDAI_TASK_ID: 'job' };
  const preview = await call(['import', '--all', '--dry-run'], { ...changed, TDAI_USER_KEY: '' });
  assert.deepEqual(preview.target, {
    panel: env.TDAI_PANEL_URL, service: 'service', team: 'team', agent: 'second', task: 'job',
  });
  const args = ['import', '--all', '--panel', env.TDAI_PANEL_URL + '/', '--service', 'service',
    '--team', 'team', '--agent', 'second'];
  const mismatch = await call([...args, '--dry-run'], changed, 1);
  assert.deepEqual(mismatch.target, preview.target);
  assert.match(mismatch.errors[0].message, /TARGET_MISMATCH/);
  for (const wrong of [['import', '--all'], args, [...args, '--task', 'other']]) {
    const blocked = await child('manage.mjs', wrong, undefined, changed).done;
    assert.equal(blocked.code, 1);
    assert.match(blocked.err, /TARGET_MISMATCH/);
  }
  assert.equal(requests.length, 0);
  const sent = await call([...args, '--task', 'job'], changed);
  assert.deepEqual(sent.target, preview.target);
  assert.equal(sent.summary.confirmed, 1);
  assert.ok(requests.every(r => r.data.agent_id === 'second' && r.data.task_id === 'job'));
});

test('workspace ownership accepts subdirectories but rejects unrelated mounts, junctions and nested repos', async (t) => {
  const { env } = await fixture(t);
  const project = join(env.HOME, 'project');
  const file = join(project, '.agents/plugins/tdam/src/client.mjs');
  const nested = join(project, 'packages/sub');
  const sibling = project + '-other';
  for (const dir of [dirname(file), nested, sibling]) await mkdir(dir, { recursive: true });
  await copyFile(join(src, 'client.mjs'), file);
  const { hookWorkspace } = await import(pathToFileURL(file).href);
  const canonical = await realpath(project);
  assert.equal(await hookWorkspace([nested]), canonical);
  const alias = join(dirname(project), 'project alias');
  await symlink(project, alias, 'junction');
  assert.equal(await hookWorkspace([alias, nested]), canonical);
  await assert.rejects(hookWorkspace([project, sibling]), /WORKSPACE_MISMATCH/);
  const link = join(project, 'link');
  await symlink(sibling, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(hookWorkspace([link]), /WORKSPACE_MISMATCH/);
  await mkdir(join(nested, '.git'));
  await assert.rejects(hookWorkspace([nested]), /WORKSPACE_MISMATCH/);
});

test('checkSession and recovery queries use the scoped directory even after module initialization', async (t) => {
  const { env, id, state } = await fixture(t);
  const script = [
    "import { checkSession, withSession, pending, isolated } from './state.mjs';",
    "import { profile, target } from './client.mjs';",
    "const directory = process.env.HOME + '/scoped';",
    "const cfg = await profile(undefined, { env: { ...process.env, TDAI_AGY_STATE_DIR: directory } });",
    "const ref = target(cfg, process.argv[1]);",
    "await checkSession(cfg, ref);",
    "const resume = await checkSession(cfg, ref, { resume: true });",
    "const id = process.argv[1];",
    "await withSession(cfg, id, (state, save) => {",
    "  state.pending['chat:file'] = {session:id, channel:'chat'};",
    "  state.isolated['file:0'] = {session:id, channel:'chat', offset:0, message:'issue'};",
    "  save();",
    "});",
    "console.log(JSON.stringify([resume, pending(id, directory).length, isolated(id, directory).length]));",
  ].join('\n');
  const proc = spawn(process.execPath, ['--input-type=module', '-e', script, id], {
    env, cwd: src, windowsHide: true,
  });
  let out = '', err = '';
  proc.stdout.on('data', data => out += data);
  proc.stderr.on('data', data => err += data);
  assert.equal((await once(proc, 'close'))[0], 0, err);
  assert.deepEqual(JSON.parse(out), [true, 1, 1]);
  await assert.rejects(access(state), { code: 'ENOENT' });
});

test('recall avoids cold policy data, rechecks permissions and injects only changed content', async (t) => {
  const { call, log, hook, id, requests, faults } = await fixture(t);
  await writeFile(log, input(0));
  const { profile } = await call(['setup']);
  const saved = JSON.parse(await readFile(profile, 'utf8'));
  assert.equal(saved.capturePolicy, undefined);
  const policy = profile + '.' + saved.policyId + '.policy';
  assert.ok((await readFile(policy, 'utf8')).includes(id));
  await rm(policy);
  let content = 'first';
  faults.before = (action, _, res) => action === 'context' && res.end(JSON.stringify({
    code: 0, data: { profile: { content }, items: [{ content }], asset_page: null },
  }));
  for (const hookEventName of ['SessionStart', 'PreInvocation']) {
    const event = { hookEventName, invocationNum: 0, lastUserInput: 'question' };
    assert.match(JSON.stringify((await hook(event).done).value), /first/);
    assert.deepEqual((await hook(event).done).value, {});
  }
  content = 'updated';
  assert.match(JSON.stringify((await hook({
    hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'question',
  }).done).value), /updated/);
  assert.equal(requests.filter(r => r.action === 'context').length, 5);
  await appendFile(log, input(1));
  assert.match((await hook().done).err, /ENOENT/);
  assert.ok(!requests.some(r => r.action === 'capture/append'));
});

function batchServer(faults, id, intercept) {
  const batches = [];
  faults.before = (action, body, res) => {
    const reply = (data) => res.end(JSON.stringify({ code: 0, data }));
    if (action === 'binding/resolve') return reply({
      protocol_version: 1, capabilities: ['capture/append', 'capture/batch'], user_id: 'owner',
    });
    if (action !== 'capture/append') return;
    const events = body.events ?? [body.event];
    batches.push(events.map(e => e.step));
    const results = [];
    for (const event of events) {
      const refusal = intercept?.(event);
      if (refusal) {
        results.push(refusal);
        break;
      }
      results.push({ code: 0, data: {
        event_id: ['agy-' + id, event.step, event.fragment].join(':'),
        channel: body.channel, duplicate: false, record_id: 'record-' + event.step,
      } });
    }
    return body.events ? reply({ results }) : res.end(JSON.stringify(results[0]));
  };
  return batches;
}

test('batch retries only the unconfirmed suffix and leaves denied entries pending for the next Stop', async (t) => {
  const { call, hook, id, log, faults } = await fixture(t);
  await writeFile(log, input(0) + input(1) + input(2) + input(3));
  const batches = batchServer(faults, id, event => {
    if (event.step === 1 && batches.length === 1)
      return { code: 409, message: 'IN_PROGRESS', data: { retryable: true, retry_after_ms: 1 } };
    if (event.step === 2 && batches.length === 2)
      return { code: 403, message: 'ASSET_TYPE_DISABLED', data: { retryable: false } };
  });
  const denied = await call(['sync', '--session', id], {}, 1);
  assert.deepEqual(batches, [[0, 1, 2, 3], [1, 2, 3]]);
  assert.match(denied.errors[0].message, /ASSET_TYPE_DISABLED/);
  assert.deepEqual(denied.summary, { scanned: 4, confirmed: 2, skipped: 0, pending: 2, errors: 1 });
  assert.equal((await call(['status'])).pending[0].step, 2);
  assert.doesNotMatch((await hook().done).err, /\[tdam\]/);
  assert.deepEqual(batches.at(-1), [2, 3]);
  assert.deepEqual((await call(['status'])).pending, []);
});

test('Stop caps capture at 100 events and batches are bounded by count and encoded bytes', async (t) => {
  const { call, hook, id, log, faults, requests } = await fixture(t);
  const batches = batchServer(faults, id);
  const rows = Array.from({ length: 201 }, (_, step) => {
    const line = input(step);
    return step < 30 ? line.replace('private body', '冰'.repeat(4000)) : line;
  });
  await writeFile(log, rows.join(''));
  assert.doesNotMatch((await hook().done).err, /\[tdam\]/);
  assert.deepEqual(batches.flat(), Array.from({ length: 100 }, (_, i) => i));
  assert.ok(batches.length >= 2);
  assert.equal((await call(['status'])).pending[0].step, 100);
  assert.equal((await call(['sync', '--session', id])).summary.confirmed, 101);
  assert.deepEqual(batches.slice(-2).map(xs => xs.length), [100, 1]);
  assert.deepEqual(batches.flat(), Array.from({ length: 201 }, (_, i) => i));
  for (const { data } of requests.filter(r => r.data.events))
    assert.ok(Buffer.byteLength(JSON.stringify(data.events)) <= 256 * 1024);
});

test('Stop resumes within a 101-fragment message without resending the first 100', async (t) => {
  const { log, hook, id, faults, call, requests } = await fixture(t);
  batchServer(faults, id);
  await writeFile(log, input(5).replace('private body', 'x'.repeat(4096 * 100 + 1)));
  await hook().done;
  assert.equal((await call(['status'])).pending[0].fragment, 100);
  await hook().done;
  assert.deepEqual((await call(['status'])).pending, []);
  const fragments = requests.filter(r => r.data.channel).flatMap(r => r.data.events ?? [r.data.event]).map(e => e.fragment);
  assert.deepEqual(fragments, Array.from({ length: 101 }, (_, i) => i));
});

test('damaged JSON cannot reset the binding or upload anything', async (t) => {
  const { state, id, log, hook, requests } = await fixture(t);
  await writeFile(log, input(0));
  await hook().done;
  const original = await loadState(state, id);
  requests.length = 0;
  for (const bad of ['{"private body"', JSON.stringify({ ...original, target: null })]) {
    await writeFile(jsonFile(state, id), bad);
    assert.match((await hook().done).err, /INVALID_SESSION_STATE/);
    assert.equal(requests.length, 0);
    assert.equal(await readFile(jsonFile(state, id), 'utf8'), bad);
  }
});

test('fresh capture and replay work with SQLite disabled', async (t) => {
  const { state, id, hook, log, requests } = await fixture(t);
  const env = { NODE_OPTIONS: '--no-experimental-sqlite' };
  await writeFile(log, input(0));
  for (let i = 0; i < 2; i++) {
    const result = await hook({}, env).done;
    assert.equal(result.code, 0, result.err);
    assert.doesNotMatch(result.err, /\[tdam\]/);
  }
  assert.equal(requests.filter(r => r.data.event).length, 1);
  assert.equal(Object.values((await loadState(state, id)).cursors)[0].offset, Buffer.byteLength(input(0)));
});

test('v4 migration preserves target, verified offset and disabled Skill ranges without a receipt table', async (t) => {
  const { state, env, id, hook, log, requests, call } = await fixture(t);
  const { stat } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  await writeFile(log, input(0));
  const file = await realpath(log);
  const info = await stat(file);
  const binding = { session_id: 'agy-' + id, team_id: 'team', agent_id: 'agent' };
  const target = [env.TDAI_PANEL_URL, 'service', binding];
  const identity = digest(info.dev, info.ino, info.birthtimeMs);
  const witness = createHash('sha256').update(input(0)).digest('hex');
  await mkdir(state);
  const old = new DatabaseSync(join(state, 'confirmed.sqlite'));
  try {
    old.exec('PRAGMA user_version=4; CREATE TABLE bindings(session,target,actor);' +
      'CREATE TABLE offsets(source,identity,offset,witness,size,modified);' +
      'CREATE TABLE skill_observations(source,identity,size,gaps)');
    old.prepare('INSERT INTO bindings VALUES (?,?,?)').run(binding.session_id, digest(...target), digest('user', 'owner'));
    old.prepare('INSERT INTO offsets VALUES (?,?,?,?,?,?)').run(
      digest('jsonl-1', file, ...target, 'chat'), identity, info.size, witness, info.size, info.mtimeMs);
    old.prepare('INSERT INTO skill_observations VALUES (?,?,?,?)').run(
      digest(file, ...target), identity, info.size, JSON.stringify([[0, info.size]]));
  } finally {
    old.close();
  }
  await appendFile(log, input(1));
  assert.match((await hook({}, { TDAI_AGENT_ID: 'other' }).done).err, /BINDING_CONFLICT/);
  assert.equal(requests.length, 0);
  assert.doesNotMatch((await hook({}, { TDAI_AGY_CAPTURE_SKILL: 'true' }).done).err, /\[tdam\]/);
  const sync = await call(['sync', '--session', id, '--extract', 'both']);
  assert.equal(sync.summary.skipped, 3);
  assert.deepEqual(requests.filter(r => r.data.event).map(r => r.data.event.step), [1, 1]);
  assert.equal(Object.keys((await loadState(state, id)).cursors).length, 2);
});
