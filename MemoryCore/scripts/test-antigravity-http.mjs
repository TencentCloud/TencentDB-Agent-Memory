// Direct HTTP contracts against isolated Panel and Core processes.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile, rm, rmdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const repo = fileURLToPath(new URL('../../', import.meta.url));

const service = 'default';
const gatewayKey = randomBytes(24).toString('hex');
async function port() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const n = server.address().port;
  await new Promise((done) => server.close(done));
  return n;
}

async function start(children, dir, entry, env, url, executable = process.execPath) {
  const child = spawn(executable, ['--import', 'tsx', ...(Array.isArray(entry) ? entry : [entry])], {
    cwd: join(repo, dir),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.push(child);
  let stderr = '';
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    if (dir === 'MemoryKnowledge') stderr = (stderr + line + '\n').slice(-1500);
    const match = /\[(agy-[\da-f-]+)\] Threshold reached \(\d+\), L1 task enqueued/i.exec(line);
    if (match && dir === 'MemoryCore') children.enqueued.add(match[1]);
  });
  child.stderr.on('data', (data) => {
    stderr = (stderr + data).slice(-1500);
  });
  for (let i = 0; i < (dir === 'MemoryKnowledge' ? 900 : 240); i++) {
    if (child.exitCode !== null) throw Error(dir + ' startup failed: ' + stderr);
    if (
      await fetch(url + '/health')
        .then((r) => r.ok)
        .catch(() => false)
    )
      return;
    await delay(250);
  }
  throw Error(dir + ' health check timed out: ' + stderr);
}
async function call(url, path, key, body, internal = false) {
  const res = await fetch(url + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-tdai-service-id': service,
      'x-tdai-user-key': key,
      ...(internal ? { authorization: 'Bearer ' + gatewayKey } : {}),
    },
    body: JSON.stringify(body),
  });
  const envelope = await res.json();
  if (!internal)
    assert.equal(
      res.status,
      envelope.code === 0 ? 200 : envelope.code >= 400 && envelope.code < 600 ? envelope.code : 502,
    );
  if (envelope.code !== 0) throw Error(path + ' ' + envelope.code + ' ' + envelope.message);
  return envelope.data;
}
export async function withNativeTestbed({ startKnowledge, verify } = {}) {
  const work = await mkdtemp(join(tmpdir(), 'tdam-smoke-'));
  const children = [];
  children.enqueued = new Set();
  const launch = (...args) => start(children, ...args);
  let mongo;
  try {
    if (process.argv.includes('--mongo')) {
      const require = createRequire(new URL('../package.json', import.meta.url));
      const { MongoMemoryReplSet } = require('mongodb-memory-server');
      mongo = await MongoMemoryReplSet.create({
        replSet: { count: 1 },
        instanceOpts: [{ launchTimeout: 90_000 }],
      });
    }
    const corePort = await port();
    const core = 'http://127.0.0.1:' + corePort;
    const cfg = join(work, 'core.yaml');
    const yaml = await readFile(join(repo, 'MemoryCore/tdai-gateway.standalone.yaml'), 'utf8');
    await writeFile(cfg, yaml.replace('https://api.openai.com/v1', 'http://127.0.0.1:1/v1'));
    await launch(
      'MemoryCore',
      'src/gateway/server.ts',
      {
        STORE_MODE: 'sqlite',
        TDAI_GATEWAY_PORT: String(corePort),
        TDAI_METADATA_MONGO_URI: mongo?.getUri() ?? '',
        TDAI_METADATA_SQLITE_BASE_DIR: mongo ? '' : join(work, 'meta'),
        TDAI_GATEWAY_CONFIG: cfg,
        TDAI_DATA_DIR: join(work, 'data'),
        TDAI_GATEWAY_HOST: '127.0.0.1',
        TDAI_GATEWAY_API_KEY: gatewayKey,
        TDAI_SKILL_ENABLED: 'true',
        TDAI_LLM_API_KEY: 'offline-test',
      },
      core,
    );
    const admin = 'sk-mem-' + randomBytes(16).toString('hex');
    const meta = (action, key, body) => call(core, '/v3/meta/' + action, key, body, true);
    await call(
      core,
      '/v3/internal/meta/user/init-admin',
      '',
      { username: 'test-admin', user_key: admin },
      true,
    );
    const user = await meta('user/create', admin, { username: 'capture-owner' });
    const other = await meta('user/create', admin, { username: 'other' });
    const key = user.default_user_key;
    const team = await meta('team/create', key, { owner_user_id: user.user_id, name: 'day-one' });
    await meta('team-member/add', key, { team_id: team.team_id, user_id: other.user_id, role: 'member' });
    let sharedSkillId;
    for (const [owner, visibility] of [
      [user, 'private'],
      [other, 'team'],
    ]) {
      const asset = {
        asset_id: randomUUID(),
        asset_type: 'skill',
        source_type: 'manual',
        visibility,
        team_id: team.team_id,
        owner_user_id: owner.user_id,
        name: visibility + ' sample',
      };
      await meta('asset/create', owner.default_user_key, asset);
      if (visibility === 'team') {
        sharedSkillId = asset.asset_id;
        assert.equal((await meta('asset/get', key, { asset_id: asset.asset_id })).asset_id, asset.asset_id);
      } else {
        await assert.rejects(
          meta('asset/get', other.default_user_key, { asset_id: asset.asset_id }),
          /not.found|404/i,
        );
      }
    }
    const agent = await meta('agent/create', key, {
      team_id: team.team_id,
      owner_user_id: user.user_id,
      name: 'capture',
    });
    const existingAssets = await meta('agent-fixed-asset/list-with-detail', key, {
      agent_id: agent.agent_id,
    });
    await meta('agent-fixed-asset/set', key, {
      agent_id: agent.agent_id,
      bindings: [
        ...existingAssets.items.map(({ asset_id, asset_type, injection_mode, priority }) => ({
          asset_id,
          asset_type,
          injection_mode,
          priority,
          created_by: user.user_id,
        })),
        {
          asset_id: sharedSkillId,
          asset_type: 'skill',
          injection_mode: 'reference',
          priority: 20,
          created_by: user.user_id,
        },
      ],
    });
    const panelPort = await port();
    const panel = 'http://127.0.0.1:' + panelPort;
    const config = join(work, 'instances.json');
    await writeFile(
      config,
      JSON.stringify({
        instances: [{ id: service, name: service, gateway_endpoint: core, api_key: gatewayKey }],
      }),
    );
    const knowledge = await startKnowledge?.({ port, launch, repo, work, gatewayKey, team, user });
    await launch(
      'MemoryPanel',
      'src/index.ts',
      {
        PORT: String(panelPort),
        HOST: '127.0.0.1',
        METADATA_INSTANCES_CONFIG: config,
        KNOWLEDGE_SERVICE_URL: knowledge ?? '',
        KNOWLEDGE_AUTH_TOKEN: gatewayKey,
      },
      panel,
    );
    const native = (action, body, credential = key) =>
      call(panel, '/api/v1/native/antigravity/' + action, credential, body);
    const session = randomUUID();
    const target = () => ({
      team_id: team.team_id,
      agent_id: agent.agent_id,
      session_id: 'agy-' + session,
    });
    const query = () =>
      call(core, '/v3/conversation/query', key, { ...target(), user_id: user.user_id }, true);
    const events = ['Use glacier blue.', '继续'].map((content, step) => ({
      content,
      step,
      fragment: 0,
      role: 'user',
    }));
    const binding = await native('binding/resolve', target());
    assert.equal(binding.protocol_version, 1);
    assert.ok(binding.capabilities.includes('skill/flush'));
    const flush = (extra = {}, credential = key) =>
      native('skill/flush', { ...target(), ...extra }, credential);
    await assert.rejects(flush({ session_id: 'agy-' + randomUUID() }), /404 BINDING_NOT_FOUND/);
    await assert.rejects(flush({ reason: 'x'.repeat(2001) }), /400 INVALID_FLUSH_REASON/);
    assert.equal((await flush()).status, 'empty');
    await call(
      core,
      '/v3/skill/conversation/add',
      key,
      {
        ...target(),
        user_id: user.user_id,
        messages: [{ role: 'user', content: 'Synthetic Skill archive fixture.' }],
      },
      true,
    );
    await assert.rejects(
      flush({ user_id: user.user_id }, other.default_user_key),
      /403 TARGET_NOT_WRITABLE/,
    );
    // A directory at the disposable task-index path makes publishing the archive fail.
    // Removing it must allow the same buffered message to be archived on retry.
    const taskIndex = join(
      work,
      'data',
      'skill_buffer',
      user.user_id,
      team.team_id,
      agent.agent_id,
      '_tasks.json',
    );
    await mkdir(taskIndex);
    try {
      await assert.rejects(flush(), /502 SKILL_ARCHIVE_FAILED/);
    } finally {
      await rmdir(taskIndex);
    }
    const archived = await flush({ reason: 'day-one contract' });
    assert.equal(archived.status, 'archived');
    assert.ok(archived.task_id && archived.archive_key);
    assert.match(
      await readFile(join(work, 'data', archived.archive_key), 'utf8'),
      /Synthetic Skill archive fixture/,
    );
    assert.equal((await flush()).status, 'empty');
    const startup = await native('context', { ...target(), phase: 'startup' });
    assert.ok(startup.profile && startup.scenarios);
    const turn = await native('context', { ...target(), phase: 'turn', query: 'glacier blue' });
    assert.ok(Array.isArray(turn.items));
    for (const [route, extra] of [
      ['binding/resolve', {}],
      ['context', { phase: 'startup' }],
      ['assets/query', { operation: 'assets.list' }],
    ]) {
      await assert.rejects(
        native(route, { ...target(), ...extra }, other.default_user_key),
        /TARGET_NOT_WRITABLE/,
      );
    }
    await assert.rejects(
      native('assets/query', { ...target(), operation: 'conversation.delete' }),
      /UNSUPPORTED_ASSET_OPERATION/,
    );
    const send = (event) => native('capture/append', { ...target(), event });
    const first = await send(events[0]);
    assert.equal(first.duplicate, false);
    assert.equal(first.event_id, [target().session_id, events[0].step, events[0].fragment].join(':'));
    assert.equal(first.channel, 'chat');
    await assert.rejects(
      native('capture/append', { ...target(), event: events[0], event_id: 'different' }),
      /INVALID_EVENT_ID/,
    );
    const list = await native('assets/query', { ...target(), operation: 'assets.list' });
    assert.ok(list.items.some((item) => item.asset_type === 'chat_memory'));
    assert.ok(list.items.some((item) => item.asset_id === sharedSkillId));
    await meta('asset/update', other.default_user_key, { asset_id: sharedSkillId, visibility: 'private' });
    const afterRevoke = await native('assets/query', { ...target(), operation: 'assets.list' });
    assert.ok(afterRevoke.items.every((item) => item.asset_id !== sharedSkillId));
    const source = await meta('agent/create', other.default_user_key, {
      team_id: team.team_id, owner_user_id: other.user_id, name: 'shared-memory-source',
    });
    const sourceTarget = { ...target(), agent_id: source.agent_id, session_id: 'agy-' + randomUUID() };
    await native('binding/resolve', sourceTarget, other.default_user_key);
    const sourceEvent = { ...events[0], content: 'shared cobalt convention' };
    await native('capture/append', { ...sourceTarget, event: sourceEvent }, other.default_user_key);
    const sourceBindings = await meta('agent-fixed-asset/list-with-detail', other.default_user_key, {
      agent_id: source.agent_id,
    });
    const sourceId = sourceBindings.items.find((item) => item.asset_type === 'chat_memory').asset_id;
    await meta('asset/update', other.default_user_key, { asset_id: sourceId, visibility: 'team' });
    const current = await meta('agent-fixed-asset/list-with-detail', key, { agent_id: agent.agent_id, apply_visibility_filter: true });
    await meta('agent-fixed-asset/set', key, {
      agent_id: agent.agent_id,
      bindings: [...current.items.map(({ asset_id, asset_type }) => ({ asset_id, asset_type, created_by: user.user_id })),
        { asset_id: sourceId, asset_type: 'chat_memory', created_by: user.user_id }],
    });
    const sharedRead = () => native('assets/query', {
      ...target(), asset_id: sourceId, operation: 'chat.find', query: 'cobalt',
    });
    assert.match(JSON.stringify(await sharedRead()), /shared cobalt convention/);
    await assert.rejects(native('capture/append', { ...sourceTarget, event: sourceEvent }), /403 TARGET_NOT_WRITABLE/);
    await meta('asset/update', other.default_user_key, { asset_id: sourceId, visibility: 'private' });
    await assert.rejects(sharedRead(), /403 ASSET_NOT_BOUND/);
    console.log('PASS shared Chat Memory read, denied source Agent write and revoked read');
    const history = await native('assets/query', { ...target(), operation: 'conversation.query' });
    assert.deepEqual(
      history.messages.map((m) => m.id),
      [first.record_id],
    );
    // Simulate a lost client acknowledgement after the real server committed the next event.
    await send(events[1]);
    const previous = await native('capture/status', { ...target(), event: events[1] });
    const retried = await send(events[1]);
    assert.equal(previous.status, 'confirmed');
    assert.equal(retried.duplicate, true);
    assert.equal(retried.replay, true);
    assert.equal(retried.record_id, previous.record_id);
    assert.equal((await send(events[0])).record_id, first.record_id);
    assert.equal(
      (await native('capture/status', { ...target(), event: events[0] })).record_id,
      first.record_id,
    );
    await send({ ...events[1], step: events[1].step + 10 });
    await assert.rejects(send({ ...events[0], content: 'changed' }), /EVENT_CONFLICT/);
    await assert.rejects(
      native('capture/append', { ...target(), event: events[0] }, other.default_user_key),
      /TARGET_NOT_WRITABLE/,
    );
    const secondAgent = await meta('agent/create', key, {
      team_id: team.team_id,
      owner_user_id: user.user_id,
      name: 'other-target',
    });
    await assert.rejects(
      native('binding/resolve', { ...target(), agent_id: secondAgent.agent_id }),
      /BINDING_CONFLICT/,
    );
    const saved = await query();
    assert.equal(saved.messages.length, 3);
    assert.equal(saved.messages.filter((m) => m.content === events[1].content).length, 2);
    await verify?.({
      work,
      repo,
      core,
      panel,
      knowledge,
      service,
      gatewayKey,
      team,
      agent,
      user,
      key,
      meta,
      native,
      call,
      firstSession: target().session_id,
      enqueued: children.enqueued,
    });
    console.log(
      'PASS five Panel HTTP contracts including archived Skill buffer with',
      mongo ? 'MongoDB' : 'SQLite',
      'metadata, duplicate ID, conflict and denied writer',
    );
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
    await rm(work, { recursive: true, force: true, maxRetries: 4 }).catch((error) => {
      if (error.code !== 'EBUSY') throw error;
      console.warn('Workspace watcher retained the temporary directory:', work);
    });
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await withNativeTestbed();
