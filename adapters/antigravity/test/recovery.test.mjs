import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { fixture, reply, sandbox, src, transcript } from './panel-fixture.mjs';
import { execFile } from 'node:child_process';
import { access, appendFile, copyFile, mkdir, open, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { digest, withSession } from '../src/state.mjs';

const jsonFile = (state, id) => join(state, 'sessions', id + '.json');
const loadState = async (state, id) => JSON.parse(await readFile(jsonFile(state, id), 'utf8'));

const input = (step_index, content = '<USER_REQUEST>\nprivate body\n</USER_REQUEST>') =>
  JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', step_index, content }) + '\n';
const modelRow = (step_index, fields) =>
  JSON.stringify({ source: 'MODEL', status: 'DONE', step_index, ...fields }) + '\n';
const startEvent = { hookEventName: 'SessionStart' };
const turnEvent = lastUserInput => ({ hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput });
const withSkill = { TDAI_AGY_CAPTURE_SKILL: 'true' };
const denyCapture = (action, _, res) => action === 'capture/append' && reply(res, { code: 403 });

test('two waiters reclaim a reused PID without removing each other’s session lock', async t => {
  const directory = sandbox(t), id = randomUUID();
  const lock = jsonFile(directory, id) + '.lock';
  await mkdir(lock, { recursive: true });
  // Simulate a dead owner whose PID now belongs to a different, live process.
  const old = process.ppid + '-' + randomUUID();
  await writeFile(join(lock, old), '1000000000000');
  const increment = () => withSession({ directory }, id, async (state, save) => {
    const [owner] = await readdir(lock);
    assert.notEqual(owner, old);
    assert.equal(Number(await readFile(join(lock, owner), 'utf8')), Math.ceil(performance.timeOrigin));
    state.count = (state.count ?? 0) + 1;
    save();
  });
  await Promise.all([increment(), increment()]);
  assert.equal((await loadState(directory, id)).count, 2);
  await assert.rejects(access(lock), { code: 'ENOENT' });
});

test('live and unverifiable session owners retain their locks', async t => {
  const directory = sandbox(t), id = randomUUID();
  const lock = jsonFile(directory, id) + '.lock';
  const busy = wait => assert.rejects(withSession({ directory }, id, assert.fail, wait), /SESSION_BUSY/);
  await withSession({ directory }, id, async () => {
    await busy(0);
    await busy(350);
  });
  await mkdir(lock);
  const marker = join(lock, process.pid + '-' + randomUUID());
  await writeFile(marker, '1000000000000');
  t.mock.method(process, 'kill', () => { throw Object.assign(Error('denied'), { code: 'EPERM' }); });
  await busy(350);
  assert.equal(await readFile(marker, 'utf8'), '1000000000000');
});

test('concurrent Stop and import share IDs, merge two host copies and isolate a partial Skill failure', async (t) => {
  const { rows, faults, log, other, hook, call, id, pending } = await fixture(t);
  for (const file of [log, other]) await writeFile(file, input(0) + input(1));
  const [a, b, preview] = await Promise.all([hook().done, hook().done, call(['import', '--all'])]);
  assert.deepEqual([a.code, b.code, a.value, b.value], [0, 0, {}, {}]);
  assert.equal(preview.sessions.length, 1);
  assert.equal(preview.summary.scanned, 2);
  assert.equal(rows.size, 2);
  faults.event = (event, channel) => channel === 'skill' && event.step === 1
    ? { code: 409, message: 'EVENT_CONFLICT', request_id: 'trace-123' } : undefined;
  const failed = await call(['import', '--all', '--extract', 'both'], {}, 1);
  assert.deepEqual(failed.summary, { scanned: 4, confirmed: 1, skipped: 2, pending: 1, errors: 1 });
  assert.match(failed.errors[0].message, /EVENT_CONFLICT/);
  assert.equal(rows.size, 3);
  assert.deepEqual((await call(['status'], { TDAI_USER_KEY: '' })).pending, [
    { session: id, channel: 'skill', step: 1, fragment: 0, trace_id: 'trace-123' },
  ]);
  delete faults.event;
  const recovered = await call(['import', '--session', id, '--extract', 'both']);
  assert.deepEqual(recovered.summary, { scanned: 4, confirmed: 1, skipped: 3, pending: 0, errors: 0 });
  assert.equal(rows.size, 4);
  assert.deepEqual(await pending(), []);
});

test('exiting before and after remote commit keeps the pointer until a confirmed replay', async (t) => {
  const { rows, requests, faults, hook, call, id, pending } = await fixture(t, { initial: input(0) + input(1) });
  for (const phase of ['before', 'after']) {
    const child = hook();
    faults[phase] = action => (phase === 'after' || action === 'capture/append') && child.proc.kill();
    assert.notEqual((await child.done).code, 0);
    delete faults[phase];
    assert.equal(rows.size, phase === 'before' ? 0 : 1);
    assert.equal((await pending())[0].step, 0);
  }
  const replay = await call(['sync', '--session', id]);
  assert.deepEqual(replay.summary, { scanned: 2, confirmed: 1, skipped: 1, pending: 0, errors: 0 });
  const submitted = requests.filter(({ data }) => data.event?.step === 0);
  assert.equal(submitted.length, 3);
  assert.equal(new Set(submitted.map((r) => JSON.stringify(r))).size, 1);
  assert.equal(rows.size, 2);
  assert.deepEqual(await pending(), []);
});

test('an old Panel cannot capture, rotated keys resume but other accounts and targets cannot', async (t) => {
  const { rows, faults, log, hook, call, requests, state, id } = await fixture(t, { initial: input(0) });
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
  const other = { TDAI_USER_KEY: 'another-user' };
  assert.match((await hook({}, other).done).err, /ACCOUNT_CHANGED/);
  const moved = await call(['sync', '--all'], { TDAI_AGENT_ID: 'different' }, 1);
  assert.match(moved.errors[0].message, /BINDING_CONFLICT/);
  assert.deepEqual((await hook(turnEvent('private body'), other).done).value, {});
  assert.ok(!requests.some((r) => r.action === 'context'));
  const rotated = await call(['sync', '--all'], { TDAI_USER_KEY: 'rotated' });
  assert.equal(rotated.summary.confirmed, 1);
  assert.equal(rotated.summary.skipped, 1);
  assert.equal(requests.filter((r) => r.action === 'capture/append').length, 2);
  const onDisk = await readFile(jsonFile(state, id));
  assert.ok(!onDisk.includes('private body') && !onDisk.includes('private-key'));
});

test('warm turns reuse identity under the capture lock and recheck permissions even after key rotation', async t => {
  const { state, id, requests, hook, faults } = await fixture(t);
  await hook(startEvent).done;
  const turn = turnEvent('ice');
  await withSession({ directory: state }, id, async () => {
    requests.length = 0;
    const { err } = await hook(turn).done;
    assert.equal(requests[0]?.action, 'context', err);
    assert.equal(requests[0].data.user_id, 'owner');
  });
  faults.before = (action, _, res) => action !== 'binding/resolve' &&
    reply(res, { code: 403, message: 'ASSET_NOT_BOUND' }, 403);
  for (const [key, actions] of [[{}, ['context']], [{ TDAI_USER_KEY: 'rotated' }, ['binding/resolve', 'context']]]) {
    requests.length = 0;
    assert.deepEqual((await hook(turn, key).done).value, {});
    assert.deepEqual(requests.map(r => r.action), actions);
    assert.equal(requests.at(-1).data.include_assets, true);
    assert.equal(requests.at(-1).data.user_id, 'owner');
  }
});

test('turn reads memory and visible skills together, pages past filtered rows and supports v1', async (t) => {
  const { requests, hook, faults } = await fixture(t);
  const turn = turnEvent('glacier');
  const skill = { asset_type: 'skill', asset_id: 'ice', name: 'glacier' };
  await hook(startEvent).done;
  for (const [content, page, offsets] of [
    ['blue skill', { items: [skill], total: 1 }, []],
    ['blue filtered', { items: [], total: 101 }, [100]],
    ['blue v1', undefined, [0, 100]],
    ['blue unavailable', null, []],
  ]) {
    faults.before = (action, _, res) => action !== 'binding/resolve' && reply(res, {
      code: 0, data: action === 'context'
        ? { items: [{ content }], asset_page: page }
        : { items: [skill], total: 101 },
    });
    requests.length = 0;
    const result = await hook(turn).done;
    const text = result.value.injectSteps[0].systemMessage.systemMessage;
    assert.ok(text.includes('Memory: ' + content));
    assert.equal(text.includes('Skill ice: glacier'), page !== null);
    assert.equal(requests[0].action, 'context');
    assert.deepEqual(requests.slice(1).map(r => r.data.offset), offsets);
  }
  requests.length = 0;
  assert.deepEqual((await hook({ ...turn, invocationNum: 1 }).done).value, {});
  assert.equal(requests.length, 0);
});

test('Stop and sync retain incomplete JSONL until completion and wait for an idle Stop', async t => {
  const { rows, events, log, hook, call, id, pending } = await fixture(t, { initial: input(0) + input(1).trimEnd() });
  await hook().done;
  assert.equal(rows.size, 1);
  const tail = await pending();
  assert.equal(tail.length, 1);
  const sync = () => call(['sync', '--session', id]);
  const partial = await sync();
  assert.equal(partial.summary.incomplete, 1);
  assert.equal(partial.sessions[0].incomplete, true);
  assert.deepEqual(await pending(), tail);
  await appendFile(log, '\n');
  assert.equal((await sync()).summary.confirmed, 1);
  assert.deepEqual(await pending(), []);
  await appendFile(log, input(2));
  for (const fullyIdle of [false, true]) {
    await hook({ fullyIdle, continuationActive: true }).done;
    assert.equal((await pending()).length, fullyIdle ? 0 : 1);
    assert.equal(rows.size, 3);
    assert.equal(events().length, 3);
  }
  await appendFile(log, '{"invalid":"private body"}\n');
  const failed = await call(['import', '--all'], {}, 1);
  assert.match(failed.errors[0].message, /unknown transcript format/);
  assert.equal(failed.summary.skipped, 3);
  assert.equal(rows.size, 3);
});

test('permission failures and mismatched receipts cannot advance a local acknowledgment', async (t) => {
  const { rows, faults, log, hook, call, requests, pending } = await fixture(t, { initial: input(0) });
  await call(['setup', '--no-recall', '--no-capture']);
  assert.deepEqual((await hook().done).value, {});
  assert.equal(requests.length, 0);
  await call(['setup']);
  await appendFile(log, input(1));
  for (const status of [403, 200]) {
    faults.before = (action, _, res) => action === 'capture/append' &&
      reply(res, { code: 403, message: 'TARGET_NOT_WRITABLE', trace_id: 'denied' }, status);
    const rejected = await call(['sync', '--all'], {}, 1);
    assert.equal(rejected.summary.pending, 1);
    assert.equal(rejected.summary.skipped, 0);
    assert.equal((await pending())[0].trace_id, 'denied');
    assert.equal(rows.size, 0);
  }
  delete faults.before;
  faults.after = (_, res) => reply(res, {
    code: 0, data: { channel: 'chat', event_id: 'unrelated', duplicate: false, record_id: 'wrong' },
  });
  const mismatch = await call(['sync', '--all'], {}, 1);
  assert.equal(mismatch.summary.pending, 1);
  assert.equal(rows.size, 1);
  delete faults.after;
  const replay = await call(['sync', '--all']);
  assert.equal(replay.summary.skipped, 1);
  assert.equal(rows.size, 1);
  assert.deepEqual(await pending(), []);
});

test('one overall Hook deadline also covers a stalled second read', async (t) => {
  const { faults, hook, requests } = await fixture(t);
  faults.before = (action) => action !== 'binding/resolve';
  const start = Date.now();
  const results = await Promise.all([hook(startEvent).done, hook(turnEvent('private body')).done]);
  assert.ok(requests.some((r) => r.action === 'context'));
  assert.deepEqual(results.map(r => [r.code, r.value]), [[0, {}], [0, {}]]);
  assert.ok(Date.now() - start < 4000, 'stalled reads exceeded the Hook budget plus process overhead');
});

test('IDE Stop isolates unreadable input and archives later rows, repaired input can be synced', async (t) => {
  const { env, id, rows, hook, call, events } = await fixture(t);
  const ide = transcript(env.HOME, 'antigravity-ide', id);
  const initial =
    input(0) + input(1, '<USER_REQUEST>inline</USER_REQUEST>\n<ATTACHMENTS>hidden</ATTACHMENTS>');
  await writeFile(ide, initial + input(2, 'unframed private body') + input(3));
  const stop = () => hook({ transcriptPath: ide }).done;
  assert.match((await stop()).err, /unknown user input framing/);
  assert.deepEqual(events().map(e => e.content), ['private body', 'inline', 'private body']);
  assert.equal((await call(['status'])).isolated[0].step, 2);
  await appendFile(ide, input(4));
  await stop();
  assert.equal(rows.size, 4);
  await writeFile(ide, initial + input(2) + input(3) + input(4));
  assert.equal((await call(['sync', '--all'])).summary.confirmed, 1);
  assert.deepEqual((await call(['status'])).isolated, []);
  assert.equal(rows.size, 5);
  const bad = transcript(env.HOME, 'antigravity-ide-other', id);
  await writeFile(bad, input(5));
  assert.match((await hook({ transcriptPath: bad }).done).err, /Unexpected transcript path/);
  assert.equal(rows.size, 5);
});

test('Stop seeks past 24 MiB, keeps separate channel cursors and resets on rewrite or rotation', async (t) => {
  const { state, log, hook, steps, rows, id } = await fixture(t);
  const both = () => hook({}, withSkill).done;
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
  assert.deepEqual(steps(), [0, 0, 1]);
  // The line completed while the Skill channel was off.
  assert.equal(rows.size, 3);
  for (const [content, count, rotate] of [
    [input(2), 5],
    [input(3) + input(4), 9],
    [input(5) + input(6), 13, true],
  ]) {
    if (rotate) await rename(log, log + '.old');
    await writeFile(log, content);
    await both();
    assert.equal(rows.size, count);
  }
});

test('Stop and import share coding tool IDs and never send tool output to Chat', async (t) => {
  const { log, hook, events, call } = await fixture(t);
  const names = ['run_command', 'edit_file', 'write_file', 'grep_search'];
  const rows = [
    { type: 'PLANNER_RESPONSE', tool_calls: names.map((name) => ({ name, args: name })) },
    ...names.map((name) => ({ type: 'GENERIC', tool_name: name, content: 'output-' + name })),
  ];
  const batch = start => rows.map((row, i) => modelRow(start + i, row)).join('');
  await writeFile(log, batch(0));
  await hook().done;
  assert.deepEqual(events(), []);
  await hook({}, withSkill).done;
  assert.deepEqual(events(), [], 'enabling the environment flag cannot backfill disabled calls');
  await appendFile(log, batch(10));
  await hook({}, withSkill).done;
  assert.deepEqual(events('chat'), []);
  assert.deepEqual(events('skill').map(e => [e.fragment, e.tool_name, e.result]),
    names.map((name, i) => [i, name, 'output-' + name]));
  const all = ['--all', '--extract', 'both'];
  for (const flags of [['--dry-run'], []]) {
    const { summary } = await call(['sync', ...all, ...flags]);
    assert.equal(summary.scanned, names.length);
    assert.equal(summary.confirmed, 0);
    assert.equal(events().length, names.length);
  }
  const { summary } = await call(['import', ...all]);
  assert.equal(summary.skipped, names.length);
  assert.equal(summary.confirmed, names.length);
  assert.equal(events().length, 2 * names.length);
});

test('unresolved tool batch is reread after append and a failed channel does not skip its event', async (t) => {
  const initial = input(0) + modelRow(1, { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', id: 'f' }] });
  const { log, hook, rows, faults, events } = await fixture(t, { initial });
  const both = () => hook({}, withSkill).done;
  await both();
  assert.equal(rows.size, 2);
  await appendFile(log, modelRow(2, { type: 'GENERIC', tool_call_id: 'f', content: 'ok' }) + input(3));
  faults.event = event => event.step === 1 ? { code: 503 } : undefined;
  await both();
  assert.equal(rows.size, 3);
  delete faults.event;
  await both();
  assert.equal(rows.size, 5);
  assert.equal(events('chat').filter(e => e.step === 3).length, 1);
  assert.equal(events('skill').filter(e => e.role === 'tool_pair').length, 2);
});

test('configured recall survives a slow context, limits paging and renders authorized shared sources', async (t) => {
  const { faults, requests, hook, call } = await fixture(t);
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
  const page = { items: [skill], total: 501 };
  const context = (content, res) => reply(res, {
    code: 0, data: { items: [{ content }], shared: [source], asset_page: page },
  });
  faults.before = (action, _, res) => action === 'context' && context('start', res);
  const startup = (await hook(startEvent).done).value.injectSteps[0].systemMessage.systemMessage;
  assert.match(startup, /Shared \[borrowed\] Profile: guest profile/);
  assert.match(startup, /guest\.md/);
  for (const fail of [false, true]) {
    faults.before = (action, _, res) => {
      if (action === 'context') return setTimeout(() => context((fail ? 'y' : 'x').repeat(4500), res), 750);
      if (action === 'assets/query') return fail ? reply(res, { code: 503 }, 503)
        : reply(res, { code: 0, data: { items: [], total: 501 } });
    };
    requests.length = 0;
    const turn = await hook(turnEvent('ice')).done;
    const text = turn.value.injectSteps[0].systemMessage.systemMessage;
    assert.match(text, /Shared \[borrowed\] Memory: cobalt/);
    assert.match(text, /Skill skill-id: ice/);
    assert.ok(text.length <= 4000);
    assert.deepEqual(requests.map(r => r.action), ['context', 'assets/query']);
    assert.ok(requests[0].data.read_timeout_ms > 750 && requests[0].data.read_timeout_ms <= 2600);
    assert.equal(requests[1].data.offset, 100);
  }
  await call(['setup', '--turn-timeout-ms', '99999'], {}, 1);
});

test('24,000 messages leave one small JSON checkpoint and a warm Stop sends nothing', async (t) => {
  const { state, log, hook, call, id, batches } = await fixture(t, { batch: true });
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

async function legacyDatabase(state, version, seed) {
  await mkdir(state);
  const file = join(state, 'confirmed.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA user_version=' + version);
    seed(db);
  } finally {
    db.close();
  }
  return file;
}

function legacyPending(state, version, id, channel, step, trace) {
  return legacyDatabase(state, version, db => {
    db.exec('CREATE TABLE pending (session TEXT, channel TEXT, attempt TEXT NOT NULL, ' +
      'step INTEGER, fragment INTEGER, trace_id TEXT, PRIMARY KEY (session, channel))');
    db.prepare('INSERT INTO pending VALUES (?,?,?,?,?,?)').run(id, channel, 'v' + version, step, 0, trace);
  });
}

test('v1 upgrade keeps pending work and leaves the legacy database untouched', async (t) => {
  const { state, hook, id, requests, pending } = await fixture(t);
  const path = await legacyPending(state, 1, id, 'skill', 5, null);
  await hook(startEvent).done;
  assert.equal((await pending())[0].step, 5);
  const watch = new DatabaseSync(path, { readOnly: true });
  assert.equal(watch.prepare('PRAGMA user_version').get().user_version, 1);
  try {
    const version = () => watch.prepare('PRAGMA data_version').get().data_version;
    const before = version();
    requests.length = 0;
    await hook(turnEvent('ice')).done;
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

test('MCP validates the published input schemas and treats an empty skill query as omitted', async t => {
  const { child, requests, faults } = await fixture(t);
  const rpc = async (method, params) => {
    const { value } = await child('mcp.mjs', [], { jsonrpc: '2.0', id: 1, method, params }).done;
    return value.result;
  };
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  const { tools } = await rpc('tools/list');
  const schema = name => tools.find(tool => tool.name === name).inputSchema;
  assert.deepEqual(schema('skill_find').properties.query, { type: 'string' });
  assert.deepEqual(schema('skill_find').required, []);
  assert.equal(schema('mem_find').properties.query.minLength, 1);

  const kb = { asset_id: 'kb', tool: 'search' };
  for (const [name, args] of [
    ['skill_find', null], ['skill_find', false], ['skill_find', { query: 0 }],
    ['skill_find', { unknown: '' }], ['mem_find', {}], ['mem_find', { query: '' }],
    ['skill_read', { asset_id: 'skill', path: '' }],
    ['kb_read', { ...kb, params: null }], ['kb_read', { ...kb, params: [] }],
  ]) assert.equal((await call(name, args)).isError, true, JSON.stringify({ name, args }));
  assert.equal(requests.length, 0);

  const items = [{ asset_type: 'skill', asset_id: 'ice', name: 'glacier' }];
  faults.before = (_, data, res) => data.operation === 'assets.list' && reply(res, { code: 0, data: { items, total: 1 } });
  const all = await call('skill_find');
  assert.deepEqual(JSON.parse(all.content[0].text), items);
  assert.deepEqual(await call('skill_find', { query: '' }), all);
  const params = { offset: 0, include_archived: false };
  await call('kb_read', { ...kb, params });
  assert.deepEqual(requests.at(-1).data.params, params);
});

test('capture resumes after the off interval, retaining older failed sends and skipping a partial line', async (t) => {
  const { call, hook, log, requests, steps, faults, id, pending } = await fixture(t);
  await call(['setup']);
  await writeFile(log, input(0));
  faults.before = denyCapture;
  await hook().done;
  assert.equal((await pending())[0].step, 0);
  delete faults.before;
  await call(['setup', '--no-capture', '--no-recall']);
  requests.length = 0;
  await appendFile(log, input(1) + input(2).trimEnd());
  await hook().done;
  assert.equal(requests.length, 0);
  await call(['setup']);
  await appendFile(log, '\n' + input(3));
  await hook().done;
  assert.deepEqual(steps(), [0, 3]);
  assert.deepEqual(await pending(), []);
  // No Stop during the second pause. Repeating setup cannot discard the gap.
  await call(['setup', '--no-capture']);
  await appendFile(log, input(4));
  const { profile } = await call(['setup']);
  const policyId = async () => JSON.parse(await readFile(profile, 'utf8')).policyId;
  const active = await policyId();
  await call(['setup']);
  assert.equal(await policyId(), active);
  await appendFile(log, input(5));
  await hook().done;
  assert.deepEqual(steps(), [0, 3, 5]);
  assert.equal((await call(['sync', '--session', id])).summary.confirmed, 0);
  assert.deepEqual(steps(), [0, 3, 5]);
  assert.equal((await call(['import', '--session', id, '--extract', 'memory'])).summary.confirmed, 3);
  assert.deepEqual(steps(), [0, 3, 5, 1, 2, 4]);
});

test('back-to-back pauses without Stop preserve separate Chat and Skill windows', async (t) => {
  const { call, log, id, steps } = await fixture(t);
  await call(['setup']);
  await writeFile(log, input(0));
  await call(['setup', '--no-capture', '--skill']);
  await appendFile(log, input(1));
  await call(['setup']);
  await call(['setup', '--no-capture']);
  await appendFile(log, input(2));
  await call(['setup', '--skill']);
  await appendFile(log, input(3));
  await call(['sync', '--session', id, '--extract', 'both']);
  assert.deepEqual(steps('chat'), [0, 3]);
  assert.deepEqual(steps('skill'), [1, 3]);
});

test('enabling Skill never backfills earlier tool results or a pair spanning activation', async (t) => {
  const { call, hook, log, steps, id } = await fixture(t, { initial: input(0) });
  const tool = (n) => modelRow(n, { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', id: String(n) }] });
  const result = (n) => modelRow(n + 1, { type: 'GENERIC', tool_call_id: String(n), content: 'result-' + n });
  await call(['setup']);
  await appendFile(log, input(1) + tool(2) + result(2) + tool(4));
  await hook().done;
  await call(['setup', '--skill']);
  await appendFile(log, result(4) + tool(6) + result(6) + input(8));
  const applied = await hook().done;
  assert.equal(applied.code, 0, applied.err);
  assert.doesNotMatch(applied.err, /\[tdam\]/);
  assert.deepEqual(steps('chat'), [1, 8]);
  assert.deepEqual(steps('skill'), [6, 8]);
  await call(['import', '--session', id, '--extract', 'skill']);
  assert.deepEqual(steps('skill'), [6, 8, 0, 1, 2, 4]);
});

test('a shorter replica cannot acknowledge a pending event in another log', async (t) => {
  const { call, hook, id, log, other, faults, rows, pending } = await fixture(t, { initial: input(0) + input(1) });
  await hook().done;
  await appendFile(log, input(2));
  faults.before = denyCapture;
  await hook().done;
  delete faults.before;
  const before = (await call(['status', '--session', id])).pending;
  assert.equal(before[0].step, 2);
  await writeFile(other, input(0) + input(1));
  await hook({ transcriptPath: other }).done;
  assert.deepEqual((await call(['status', '--session', id])).pending, before);
  assert.equal(rows.size, 2);
  assert.equal((await call(['sync', '--session', id])).summary.confirmed, 1);
  assert.deepEqual(await pending(), []);
  assert.equal(rows.size, 3);
});

test('read-only turns limit injection, recover a lost binding once and never retry a denial', async t => {
  const { call, requests, faults, hook } = await fixture(t);
  await call(['setup', '--no-capture']);
  const turn = turnEvent('ice');
  const check = async (actions, inject = false) => {
    requests.length = 0;
    const { code, value, err } = await hook(turn).done;
    assert.equal(code, 0, err);
    assert.deepEqual(requests.map(r => r.action), actions);
    if (!inject) return assert.deepEqual(value, {});
    const text = value.injectSteps[0].systemMessage.systemMessage;
    assert.match(text, /healed/);
    assert.ok(text.endsWith('[truncated]') && text.length <= 4000);
  };
  faults.before = (_, __, res) => reply(res, { code: 503 }, 503);
  assert.deepEqual((await hook(startEvent).done).value, {});
  await check(['binding/resolve']);
  const content = 'healed ' + 'x'.repeat(10000);
  for (const [responses, actions, inject] of [
    [[200], ['binding/resolve', 'context'], true],
    [[404, 200], ['context', 'binding/resolve', 'context']],
    [[404, 404], ['context', 'binding/resolve', 'context']],
    [[403], ['context']],
  ]) {
    faults.before = (action, _, res) => {
      if (action !== 'context') return;
      const status = responses.shift();
      if (status === 200) return reply(res, { code: 0, data: { items: [{ content }], asset_page: null } });
      return reply(res, { code: status, message: status === 404 ? 'BINDING_NOT_FOUND' : 'FORBIDDEN' }, status);
    };
    await check(actions, inject);
  }
});

test('v2 pending positions survive upgrade and only a full replay with that event clears them', async (t) => {
  const { call, hook, state, id, log, other, pending } = await fixture(t);
  await legacyPending(state, 2, id, 'chat', 1, 'old');
  await writeFile(other, input(0));
  await hook({ transcriptPath: other }).done;
  assert.equal((await pending())[0].trace_id, 'old');
  await call(['sync', '--session', id]);
  assert.equal((await pending())[0].step, 1);
  await writeFile(log, input(0) + input(1));
  await call(['sync', '--session', id]);
  assert.deepEqual(await pending(), []);
});

test('a changed disabled prefix fails closed until the log is explicitly reviewed', async (t) => {
  const { call, hook, log, rows, id, pending } = await fixture(t);
  await call(['setup', '--no-capture']);
  await writeFile(log, input(0));
  await call(['setup']);
  await writeFile(log, input(9) + input(10));
  const { err } = await hook().done;
  assert.match(err, /CAPTURE_BOUNDARY_CHANGED/);
  assert.equal(rows.size, 0);
  assert.equal((await pending()).length, 1);
  const explicit = await call(['import', '--session', id]);
  assert.equal(explicit.summary.confirmed, 2);
  await appendFile(log, input(11));
  assert.doesNotMatch((await hook().done).err, /CAPTURE_BOUNDARY_CHANGED/);
  assert.equal(rows.size, 3);
  assert.deepEqual(await pending(), []);
});

test('a Stop and a normal sync cannot retire a denied explicit import outside the capture window', async (t) => {
  const { call, hook, id, log, faults, steps, pending } = await fixture(t, { initial: input(0) });
  await call(['setup']);
  faults.event = () => ({ code: 4291, message: 'MEMORY_LIMIT_EXCEEDED', data: { retryable: false } });
  const denied = await call(['import', '--session', id], {}, 1);
  assert.match(denied.errors[0].message, /4291 MEMORY_LIMIT_EXCEEDED/);
  delete faults.event;
  await appendFile(log, input(1));
  await hook().done;
  await call(['sync', '--session', id]);
  assert.deepEqual(steps(), [0, 1]);
  assert.equal((await pending())[0].step, 0);
  assert.equal((await call(['import', '--session', id])).summary.confirmed, 1);
  assert.deepEqual(await pending(), []);
});

test('only a definite first binding denial permits correcting the target', async (t) => {
  const { hook, call, requests, faults, env } = await fixture(t, { initial: input(0) });
  faults.before = (action, _, res) => action === 'binding/resolve' &&
    reply(res, { code: 403, message: 'TARGET_NOT_WRITABLE' }, 403);
  assert.match((await hook({}, { TDAI_AGENT_ID: 'wrong' }).done).err, /TARGET_NOT_WRITABLE/);
  delete faults.before;
  assert.equal((await call(['sync', '--all'])).summary.confirmed, 1);
  assert.deepEqual(requests.filter(r => r.data.event).map(r => r.data.agent_id), ['agent']);
  assert.match((await hook({}, { TDAI_AGENT_ID: 'wrong' }).done).err, /BINDING_CONFLICT/);
  const other = randomUUID();
  const file = transcript(env.HOME, 'antigravity', other);
  await writeFile(file, input(1));
  faults.before = (_, __, res) => reply(res, { code: 503 }, 503);
  const event = { conversationId: other, transcriptPath: file };
  assert.match((await hook(event).done).err, /503/);
  delete faults.before;
  assert.match((await hook(event, { TDAI_AGENT_ID: 'wrong' }).done).err, /BINDING_CONFLICT/);
});

test('history preview reports the effective target and execution checks every expected field before I/O', async (t) => {
  const { call, child, env, requests } = await fixture(t, { initial: input(0) });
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
  const project = join(sandbox(t), 'project');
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
  const script = `
    import { checkSession, withSession, pending, isolated } from './state.mjs';
    import { profile, target } from './client.mjs';
    const directory = process.env.HOME + '/scoped';
    const cfg = await profile(undefined, { env: { ...process.env, TDAI_AGY_STATE_DIR: directory } });
    const id = process.argv[1];
    const ref = target(cfg, id);
    await checkSession(cfg, ref);
    const resume = await checkSession(cfg, ref, { resume: true });
    await withSession(cfg, id, (state, save) => {
      state.pending['chat:file'] = {session:id, channel:'chat'};
      state.isolated['file:0'] = {session:id, channel:'chat', offset:0, message:'issue'};
      save();
    });
    console.log(JSON.stringify([resume, pending(id, directory).length, isolated(id, directory).length]));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, id],
    { env, cwd: src, windowsHide: true });
  assert.deepEqual(JSON.parse(stdout), [true, 1, 1]);
  await assert.rejects(access(state), { code: 'ENOENT' });
});

test('recall avoids cold policy data, rechecks permissions and injects only changed content', async (t) => {
  const { call, log, hook, id, requests, faults } = await fixture(t, { initial: input(0) });
  const { profile } = await call(['setup']);
  const saved = JSON.parse(await readFile(profile, 'utf8'));
  assert.equal(saved.capturePolicy, undefined);
  const policy = profile + '.' + saved.policyId + '.policy';
  assert.ok((await readFile(policy, 'utf8')).includes(id));
  await rm(policy);
  let content = 'first';
  faults.before = (action, _, res) => action === 'context' && reply(res, {
    code: 0, data: { profile: { content }, items: [{ content }], asset_page: null },
  });
  for (const event of [startEvent, turnEvent('question')]) {
    assert.match(JSON.stringify((await hook(event).done).value), /first/);
    assert.deepEqual((await hook(event).done).value, {});
  }
  content = 'updated';
  assert.match(JSON.stringify((await hook(turnEvent('question')).done).value), /updated/);
  assert.equal(requests.filter(r => r.action === 'context').length, 5);
  await appendFile(log, input(1));
  assert.match((await hook().done).err, /ENOENT/);
  assert.ok(!requests.some(r => r.action === 'capture/append'));
});

test('batch retries only the unconfirmed suffix and leaves denied entries pending for the next Stop', async (t) => {
  const initial = input(0) + input(1) + input(2) + input(3);
  const { call, hook, id, faults, batches, pending } = await fixture(t, { batch: true, initial });
  faults.event = event => {
    if (event.step === 1 && batches.length === 1)
      return { code: 409, message: 'IN_PROGRESS', data: { retryable: true, retry_after_ms: 1 } };
    if (event.step === 2 && batches.length === 2)
      return { code: 403, message: 'ASSET_TYPE_DISABLED', data: { retryable: false } };
  };
  const denied = await call(['sync', '--session', id], {}, 1);
  assert.deepEqual(batches, [[0, 1, 2, 3], [1, 2, 3]]);
  assert.match(denied.errors[0].message, /ASSET_TYPE_DISABLED/);
  assert.deepEqual(denied.summary, { scanned: 4, confirmed: 2, skipped: 0, pending: 2, errors: 1 });
  assert.equal((await pending())[0].step, 2);
  assert.doesNotMatch((await hook().done).err, /\[tdam\]/);
  assert.deepEqual(batches.at(-1), [2, 3]);
  assert.deepEqual(await pending(), []);
});

test('Stop caps capture at 100 events and batches are bounded by count and encoded bytes', async (t) => {
  const large = '<USER_REQUEST>' + '冰'.repeat(4000) + '</USER_REQUEST>';
  const initial = Array.from({ length: 201 }, (_, step) => input(step, step < 30 ? large : undefined)).join('');
  const { call, hook, id, batches, requests, pending } = await fixture(t, { batch: true, initial });
  assert.doesNotMatch((await hook().done).err, /\[tdam\]/);
  assert.deepEqual(batches.flat(), Array.from({ length: 100 }, (_, i) => i));
  assert.ok(batches.length >= 2);
  assert.equal((await pending())[0].step, 100);
  assert.equal((await call(['sync', '--session', id])).summary.confirmed, 101);
  assert.deepEqual(batches.slice(-2).map(xs => xs.length), [100, 1]);
  assert.deepEqual(batches.flat(), Array.from({ length: 201 }, (_, i) => i));
  for (const { data } of requests.filter(r => r.data.events))
    assert.ok(Buffer.byteLength(JSON.stringify(data.events)) <= 256 * 1024);
});

test('Stop resumes within a 101-fragment message without resending the first 100', async (t) => {
  const initial = input(5, '<USER_REQUEST>' + 'x'.repeat(4096 * 100 + 1) + '</USER_REQUEST>');
  const { hook, events, pending } = await fixture(t, { batch: true, initial });
  await hook().done;
  assert.equal((await pending())[0].fragment, 100);
  await hook().done;
  assert.deepEqual(await pending(), []);
  assert.deepEqual(events().map(e => e.fragment), Array.from({ length: 101 }, (_, i) => i));
});

test('damaged JSON cannot reset the binding or upload anything', async (t) => {
  const { state, id, hook, requests } = await fixture(t, { initial: input(0) });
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
  const { state, id, hook, events } = await fixture(t, { initial: input(0) });
  const env = { NODE_OPTIONS: '--no-experimental-sqlite' };
  for (let i = 0; i < 2; i++) {
    const result = await hook({}, env).done;
    assert.equal(result.code, 0, result.err);
    assert.doesNotMatch(result.err, /\[tdam\]/);
  }
  assert.equal(events().length, 1);
  assert.equal(Object.values((await loadState(state, id)).cursors)[0].offset, Buffer.byteLength(input(0)));
});

test('v4 migration preserves target, verified offset and disabled Skill ranges without a receipt table', async (t) => {
  const { state, env, id, hook, log, requests, steps, call } = await fixture(t, { initial: input(0) });
  const file = await realpath(log);
  // v4 used fstat. On Windows, Node 22 can return dev=0 for stat(path).
  const handle = await open(file, 'r');
  const info = await handle.stat().finally(() => handle.close());
  const binding = { session_id: 'agy-' + id, team_id: 'team', agent_id: 'agent' };
  const target = [env.TDAI_PANEL_URL, 'service', binding];
  const identity = digest(info.dev, info.ino, info.birthtimeMs);
  const witness = createHash('sha256').update(input(0)).digest('hex');
  await legacyDatabase(state, 4, old => {
    old.exec('CREATE TABLE bindings(session,target,actor);' +
      'CREATE TABLE offsets(source,identity,offset,witness,size,modified);' +
      'CREATE TABLE skill_observations(source,identity,size,gaps)');
    old.prepare('INSERT INTO bindings VALUES (?,?,?)').run(binding.session_id, digest(...target), digest('user', 'owner'));
    old.prepare('INSERT INTO offsets VALUES (?,?,?,?,?,?)').run(
      digest('jsonl-1', file, ...target, 'chat'), identity, info.size, witness, info.size, info.mtimeMs);
    old.prepare('INSERT INTO skill_observations VALUES (?,?,?,?)').run(
      digest(file, ...target), identity, info.size, JSON.stringify([[0, info.size]]));
  });
  await appendFile(log, input(1));
  assert.match((await hook({}, { TDAI_AGENT_ID: 'other' }).done).err, /BINDING_CONFLICT/);
  assert.equal(requests.length, 0);
  assert.doesNotMatch((await hook({}, withSkill).done).err, /\[tdam\]/);
  const sync = await call(['sync', '--session', id, '--extract', 'both']);
  assert.equal(sync.summary.skipped, 3);
  assert.deepEqual(steps(), [1, 1]);
  assert.equal(Object.keys((await loadState(state, id)).cursors).length, 2);
});
