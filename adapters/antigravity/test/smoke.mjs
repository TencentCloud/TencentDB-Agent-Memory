// node adapters/antigravity/test/smoke.mjs [--live]
// Starts real, isolated Panel and MemoryCore services. --live runs the installed agy CLI.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { copyFile, mkdtemp, mkdir, readFile, writeFile, rm, rmdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { transcriptMessages } from '../src/transcript.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const work = await mkdtemp(join(tmpdir(), 'tdam-smoke-'));
const children = [];
const service = 'default';
const gatewayKey = randomBytes(24).toString('hex');
async function port() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const n = server.address().port;
  await new Promise(done => server.close(done));
  return n;
}
const enqueued = new Set();
async function start(dir, entry, env, url) {
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    cwd: join(repo, dir), env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  children.push(child);
  let stderr = '';
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const match = /\[(agy-[\da-f-]+)\] Threshold reached \(\d+\), L1 task enqueued/i.exec(line);
    if (match && dir === 'MemoryCore') enqueued.add(match[1]);
  });
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-1500); });
  for (let i = 0; i < 180; i++) {
    if (child.exitCode !== null) throw Error(dir + ' startup failed: ' + stderr);
    if (await fetch(url + '/health').then(r => r.ok).catch(() => false)) return;
    await delay(250);
  }
  throw Error(dir + ' health check timed out: ' + stderr);
}
async function call(url, path, key, body, internal = false) {
  const res = await fetch(url + path, { method: 'POST', headers: {
    'content-type': 'application/json', 'x-tdai-service-id': service, 'x-tdai-user-key': key,
    ...(internal ? { authorization: 'Bearer ' + gatewayKey } : {}),
  }, body: JSON.stringify(body) });
  const envelope = await res.json();
  assert.equal(res.status, envelope.code === 0 ? 200 : envelope.code >= 400 && envelope.code < 600 ? envelope.code : 502);
  if (envelope.code !== 0) throw Error(path + ' ' + envelope.code + ' ' + envelope.message);
  return envelope.data;
}
let mongo;
try {
  if (process.argv.includes('--mongo')) {
    const require = createRequire(new URL('../../../MemoryCore/package.json', import.meta.url));
    const { MongoMemoryReplSet } = require('mongodb-memory-server');
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 90_000 }] });
  }
  const corePort = await port();
  const core = 'http://127.0.0.1:' + corePort;
  const cfg = join(work, 'core.yaml');
  const yaml = await readFile(join(repo, 'MemoryCore/tdai-gateway.standalone.yaml'), 'utf8');
  await writeFile(cfg, yaml.replace('https://api.openai.com/v1', 'http://127.0.0.1:1/v1'));
  await start('MemoryCore', 'src/gateway/server.ts', { STORE_MODE: 'sqlite', TDAI_GATEWAY_PORT: String(corePort),
    TDAI_METADATA_MONGO_URI: mongo?.getUri() ?? '', TDAI_METADATA_SQLITE_BASE_DIR: mongo ? '' : join(work, 'meta'),
    TDAI_GATEWAY_CONFIG: cfg, TDAI_DATA_DIR: join(work, 'data'), TDAI_GATEWAY_HOST: '127.0.0.1',
    TDAI_GATEWAY_API_KEY: gatewayKey, TDAI_SKILL_ENABLED: 'true', TDAI_LLM_API_KEY: 'offline-test' }, core);
  const admin = 'sk-mem-' + randomBytes(16).toString('hex');
  const meta = (action, key, body) => call(core, '/v3/meta/' + action, key, body, true);
  await call(core, '/v3/internal/meta/user/init-admin', '', { username: 'test-admin', user_key: admin }, true);
  const user = await meta('user/create', admin, { username: 'capture-owner' });
  const other = await meta('user/create', admin, { username: 'other' });
  const key = user.default_user_key;
  const team = await meta('team/create', key, { owner_user_id: user.user_id, name: 'day-one' });
  await meta('team-member/add', key, { team_id: team.team_id, user_id: other.user_id, role: 'member' });
  let sharedSkillId;
  for (const [owner, visibility] of [[user, 'private'], [other, 'team']]) {
    const asset = { asset_id: randomUUID(), asset_type: 'skill', source_type: 'manual', visibility,
      team_id: team.team_id, owner_user_id: owner.user_id, name: visibility + ' sample' };
    await meta('asset/create', owner.default_user_key, asset);
    if (visibility === 'team') {
      sharedSkillId = asset.asset_id;
      assert.equal((await meta('asset/get', key, { asset_id: asset.asset_id })).asset_id, asset.asset_id);
    } else {
      await assert.rejects(meta('asset/get', other.default_user_key, { asset_id: asset.asset_id }), /not.found|404/i);
    }
  }
  const agent = await meta('agent/create', key, { team_id: team.team_id, owner_user_id: user.user_id, name: 'capture' });
  const existingAssets = await meta('agent-fixed-asset/list-with-detail', key, { agent_id: agent.agent_id });
  await meta('agent-fixed-asset/set', key, { agent_id: agent.agent_id, bindings: [
    ...existingAssets.items.map(({ asset_id, asset_type, injection_mode, priority }) =>
      ({ asset_id, asset_type, injection_mode, priority, created_by: user.user_id })),
    { asset_id: sharedSkillId, asset_type: 'skill', injection_mode: 'reference', priority: 20, created_by: user.user_id },
  ] });
  const panelPort = await port();
  const panel = 'http://127.0.0.1:' + panelPort;
  const config = join(work, 'instances.json');
  await writeFile(config, JSON.stringify({instances: [{id: service, name: service, gateway_endpoint: core, api_key: gatewayKey}]}));
  await start('MemoryPanel', 'src/index.ts', { PORT: String(panelPort), HOST: '127.0.0.1', METADATA_INSTANCES_CONFIG: config }, panel);
  const native = (action, body, credential = key) => call(panel, '/api/v1/native/antigravity/' + action, credential, body);
  let session = randomUUID();
  const target = () => ({ team_id: team.team_id, agent_id: agent.agent_id, session_id: 'agy-' + session });
  const query = () => call(core, '/v3/conversation/query', key, { ...target(), user_id: user.user_id }, true);
  const hookEnv = { ...process.env, TDAI_PANEL_URL: panel, TDAI_USER_KEY: key, TDAI_SERVICE_ID: service,
    TDAI_TEAM_ID: team.team_id, TDAI_AGENT_ID: agent.agent_id, TDAI_AGY_STATE_DIR: join(work, 'ack') };
  const replay = process.argv.indexOf('--replay');
  const desktop = process.argv.indexOf('--desktop-transcript');
  const fixture = process.argv.includes('--fixture');
  if (replay !== -1 || desktop !== -1 || fixture) {
    let payloads;
    let resumedFixtureId;
    if (fixture) {
      const sample = join(repo, 'adapters/antigravity/test/fixtures/desktop-multitool');
      const home = join(work, 'test-home');
      Object.assign(hookEnv, { HOME: home, USERPROFILE: home });
      const raw = await readFile(join(sample, 'hooks.jsonl'), 'utf8');
      payloads = raw.trim().split(/\r?\n/).map(line => JSON.parse(line));
      const conversations = [...new Set(payloads.map(e => e.conversationId))];
      assert.equal(conversations.length, 2);
      for (const [i, id] of conversations.entries()) {
        const logs = join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs');
        await mkdir(logs, { recursive: true });
        const transcriptPath = join(logs, 'transcript_full.jsonl');
        await copyFile(join(sample, 'transcript-' + (i + 1) + '.jsonl'), transcriptPath);
        for (const event of payloads.filter(e => e.conversationId === id)) event.transcriptPath = transcriptPath;
      }
      // Replay the verified App Stop snapshot in a separate, synthetic session.
      resumedFixtureId = randomUUID();
      const logs = join(home, '.gemini', 'antigravity', 'brain', resumedFixtureId, '.system_generated', 'logs');
      await mkdir(logs, { recursive: true });
      const transcriptPath = join(logs, 'transcript_full.jsonl');
      await copyFile(join(sample, '..', 'desktop-stop', 'transcript.jsonl'), transcriptPath);
      payloads.push({ hookEventName: 'Stop', conversationId: resumedFixtureId, transcriptPath });
    } else if (desktop !== -1) {
      const transcriptPath = resolve(process.argv[desktop + 1]);
      const conversationId = basename(dirname(dirname(dirname(transcriptPath))));
      payloads = [{ hookEventName: 'Stop', conversationId, transcriptPath }];
    } else {
      const raw = await readFile(process.argv[replay + 1], 'utf8');
      payloads = raw.trim().split(/\r?\n/).map(line => JSON.parse(line));
    }
    const groups = Map.groupBy(payloads, e => e.conversationId);
    assert.ok(groups.size, 'empty event sample');
    for (const [id, group] of groups) {
      const stop = group.findLast(payload => payload.hookEventName === 'Stop');
      assert.ok(stop, 'no Stop for conversation ' + id);
      session = id;
      const expected = await Array.fromAsync(transcriptMessages(stop.transcriptPath));
      assert.ok(expected.length);
      for (const payload of [...group, stop]) {
        const child = spawn(process.execPath, [resolve(repo, 'adapters/antigravity/src/hook.mjs')], {
          env: hookEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        });
        let stderr = '';
        let stdout = '';
        child.stderr.on('data', s => { stderr += s; });
        child.stdout.on('data', s => { stdout += s; });
        child.stdin.end(JSON.stringify(payload));
        const [code] = await once(child, 'close');
        assert.equal(code, 0);
        assert.equal(stdout, '{}');
        assert.doesNotMatch(stderr, /\[tdam\]/);
      }
      const saved = await query();
      const signature = m => JSON.stringify([m.role, m.content]);
      assert.deepEqual(saved.messages.map(signature).sort(), expected.map(signature).sort());
      const replies = saved.messages.filter(m => m.role === 'assistant');
      if (desktop !== -1) assert.ok(replies.length > 0, 'missing archived desktop reply');
      const marker = fixture ? 'glacier blue\nhexagon' : process.env.TDAI_TEST_EXPECT_REPLY;
      if (fixture) assert.equal(saved.messages.length, id === resumedFixtureId ? 4 : 2);
      if (marker) assert.equal(replies.filter(m => m.content === marker).length, id === resumedFixtureId ? 2 : 1, 'expected reply missing or repeated');
      for (const event of expected) {
        const receipt = await native('capture/status', { ...target(), event });
        assert.equal(receipt.status, 'confirmed');
        const message = saved.messages.find(m => m.id === receipt.record_id);
        assert.ok(message);
        assert.equal(signature(message), signature(event));
      }
      console.log('PASS per-session Stop replay:', saved.messages.length, 'confirmed L0 rows,', replies.length, 'assistant');
    }
    session = randomUUID();
  }
  const stopBeforeModel = process.argv.includes('--live-stop');
  if (stopBeforeModel || process.argv.includes('--live')) {
    // Workspace hooks only apply in this disposable workspace.
    const dir = join(work, 'workspace');
    await mkdir(join(dir, '.agents'), { recursive: true });
    const command = 'node "' + resolve(repo, 'adapters/antigravity/src/hook.mjs') + '"';
    const handler = [{ type: 'command', command, timeout: 20 }];
    const hooks = { archive: { SessionStart: handler, PreInvocation: handler, Stop: handler } };
    if (stopBeforeModel) {
      const gate = join(dir, 'end-test.cjs');
      const result = { injectSteps: [{ errorMessage: { userMessage: 'Synthetic archive test complete.' } }], terminationBehavior: 'terminate' };
      await writeFile(gate, 'process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(' +
        JSON.stringify(JSON.stringify(result)) + '));');
      hooks.stopTest = { PreInvocation: [{type: 'command', command: 'node "' + gate + '"', timeout: 5}] };
    }
    const prompt = 'Reply with ARCHIVE_OK. Preserve this synthetic day-one project convention: glacier blue. Do not use tools.';
    const probeDir = join(work, 'probe');
    const probe = [{ type: 'command', command: 'node "' + resolve(repo, 'adapters/antigravity/test/probe.cjs') + '"', timeout: 10 }];
    hooks.probe = { SessionStart: probe, PreInvocation: probe, Stop: probe };
    await writeFile(join(dir, '.agents/hooks.json'), JSON.stringify(hooks));
    async function turn(text, previous) {
      const args = ['--print', text, '--print-timeout', '45s', '--output-format', 'json'];
      if (previous) args.push('--conversation', previous);
      const cli = spawn('agy', args, { cwd: dir, windowsHide: true,
        env: { ...hookEnv, AGY_PROBE_DIR: probeDir }, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      cli.stdout.on('data', s => { output += s; });
      cli.stderr.resume();
      await once(cli, 'close');
      const result = JSON.parse(output);
      assert.ok(result.conversation_id);
      if (previous) assert.equal(result.conversation_id, previous);
      if (stopBeforeModel) assert.equal(result.usage?.output_tokens ?? 0, 0);
      return result.conversation_id;
    }
    session = await turn(prompt);
    const prompts = [prompt];
    if (stopBeforeModel) {
      for (const text of ['继续', '继续']) {
        await turn(text, session);
        prompts.push(text);
      }
    }
    const saved = await query();
    assert.deepEqual(saved.messages.filter(m => m.role === 'user').map(m => m.content).sort(), [...prompts].sort());
    const payloads = (await readFile(join(probeDir, 'events.ndjson'), 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
    const stops = payloads.filter(e => e.hookEventName === 'Stop');
    assert.equal(stops.length, prompts.length);
    const stop = stops.at(-1);
    const snapshot = await Array.fromAsync(transcriptMessages(join(probeDir, 'snapshots', session, 'transcript_full.jsonl')));
    assert.deepEqual(snapshot, await Array.fromAsync(transcriptMessages(stop.transcriptPath)));
    assert.deepEqual(snapshot.filter(m => m.role === 'user').map(m => m.content), prompts);
    for (const event of snapshot) {
      const receipt = await native('capture/status', { ...target(), event });
      assert.equal(receipt.status, 'confirmed');
      assert.ok(saved.messages.some(m => m.id === receipt.record_id));
    }
    assert.ok(enqueued.has('agy-' + session), 'missing per-session Core L1 enqueue');
    console.log('PASS live CLI: distinct user steps', snapshot.filter(m => m.role === 'user').map(m => m.step),
      'confirmed L0 rows', saved.messages.length, 'final Stop snapshot complete, Core L1 enqueued');
    session = randomUUID();
  }
  const events = await Array.fromAsync(transcriptMessages(fileURLToPath(new URL('./fixtures/agy-1.5.25/transcript.jsonl', import.meta.url))));
  assert.equal(events.length, 2);
  const binding = await native('binding/resolve', target());
  assert.equal(binding.protocol_version, 1);
  assert.ok(binding.capabilities.includes('skill/flush'));
  const flush = (extra = {}, credential = key) => native('skill/flush', { ...target(), ...extra }, credential);
  await assert.rejects(flush({ session_id: 'agy-' + randomUUID() }), /404 BINDING_NOT_FOUND/);
  await assert.rejects(flush({ reason: 'x'.repeat(2001) }), /400 INVALID_FLUSH_REASON/);
  assert.equal((await flush()).status, 'empty');
  await call(core, '/v3/skill/conversation/add', key, { ...target(), user_id: user.user_id,
    messages: [{ role: 'user', content: 'Synthetic Skill archive fixture.' }] }, true);
  await assert.rejects(flush({ user_id: user.user_id }, other.default_user_key), /403 TARGET_NOT_WRITABLE/);
  // A directory at the disposable task-index path makes publishing the archive fail.
  // Removing it must allow the same buffered message to be archived on retry.
  const taskIndex = join(work, 'data', 'skill_buffer', user.user_id, team.team_id, agent.agent_id, '_tasks.json');
  await mkdir(taskIndex);
  try {
    await assert.rejects(flush(), /502 SKILL_ARCHIVE_FAILED/);
  } finally {
    await rmdir(taskIndex);
  }
  const archived = await flush({ reason: 'day-one contract' });
  assert.equal(archived.status, 'archived');
  assert.ok(archived.task_id && archived.archive_key);
  assert.match(await readFile(join(work, 'data', archived.archive_key), 'utf8'), /Synthetic Skill archive fixture/);
  assert.equal((await flush()).status, 'empty');
  const startup = await native('context', { ...target(), phase: 'startup' });
  assert.ok(startup.profile && startup.scenarios);
  const turn = await native('context', { ...target(), phase: 'turn', query: 'glacier blue' });
  assert.ok(Array.isArray(turn.items));
  for (const [route, extra] of [
    ['binding/resolve', {}], ['context', { phase: 'startup' }], ['assets/query', { operation: 'assets.list' }],
  ]) {
    await assert.rejects(native(route, { ...target(), ...extra }, other.default_user_key), /TARGET_NOT_WRITABLE/);
  }
  await assert.rejects(native('assets/query', { ...target(), operation: 'conversation.delete' }), /UNSUPPORTED_ASSET_OPERATION/);
  const send = event => native('capture/append', { ...target(), event });
  const first = await send(events[0]);
  assert.equal(first.duplicate, false);
  assert.equal(first.event_id, [target().session_id, events[0].step, events[0].fragment].join(':'));
  assert.equal(first.channel, 'chat');
  await assert.rejects(native('capture/append', { ...target(), event: events[0], event_id: 'different' }), /INVALID_EVENT_ID/);
  const list = await native('assets/query', { ...target(), operation: 'assets.list' });
  assert.ok(list.items.some(item => item.asset_type === 'chat_memory'));
  assert.ok(list.items.some(item => item.asset_id === sharedSkillId));
  await meta('asset/update', other.default_user_key, { asset_id: sharedSkillId, visibility: 'private' });
  const afterRevoke = await native('assets/query', { ...target(), operation: 'assets.list' });
  assert.ok(afterRevoke.items.every(item => item.asset_id !== sharedSkillId));
  const history = await native('assets/query', { ...target(), operation: 'conversation.query' });
  assert.deepEqual(history.messages.map(m => m.id), [first.record_id]);
  // Simulate a lost client acknowledgement after the real server committed the next event.
  await send(events[1]);
  const previous = await native('capture/status', { ...target(), event: events[1] });
  const retried = await send(events[1]);
  assert.equal(previous.status, 'confirmed');
  assert.equal(retried.duplicate, true);
  assert.equal(retried.replay, true);
  assert.equal(retried.record_id, previous.record_id);
  assert.equal((await send(events[0])).record_id, first.record_id);
  assert.equal((await native('capture/status', { ...target(), event: events[0] })).record_id, first.record_id);
  await send({ ...events[1], step: events[1].step + 10 });
  await assert.rejects(send({ ...events[0], content: 'changed' }), /EVENT_CONFLICT/);
  await assert.rejects(native('capture/append', { ...target(), event: events[0] }, other.default_user_key), /TARGET_NOT_WRITABLE/);
  const secondAgent = await meta('agent/create', key, { team_id: team.team_id, owner_user_id: user.user_id, name: 'other-target' });
  await assert.rejects(native('binding/resolve', { ...target(), agent_id: secondAgent.agent_id }), /BINDING_CONFLICT/);
  const saved = await query();
  assert.equal(saved.messages.length, 3);
  assert.equal(saved.messages.filter(m => m.content === events[1].content).length, 2);
  console.log('PASS five Panel HTTP contracts including archived Skill buffer with', mongo ? 'MongoDB' : 'SQLite', 'metadata, duplicate ID, conflict and denied writer');
} finally {
  for (const child of children.reverse()) {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  }
  await mongo?.stop();
  // agy's workspace watcher may outlive the CLI on Windows.
  await rm(work, { recursive: true, force: true, maxRetries: 4 }).catch(error => {
    if (error.code !== 'EBUSY') throw error;
    console.warn('Workspace watcher retained the temporary directory:', work);
  });
}
