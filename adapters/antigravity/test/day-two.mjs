import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { join, dirname, basename } from 'node:path';
import { mkdir, writeFile, readFile, copyFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
const run = promisify(execFile);

export async function dayTwo({
  work,
  repo,
  knowledge,
  service,
  gatewayKey,
  team,
  agent,
  user,
  key,
  meta,
  native,
  hookEnv,
  firstSession,
  coreCall,
}) {
  const src = process.env.TDAI_TEST_CANDIDATE_DIR || join(repo, 'adapters/antigravity');
  const home = join(work, 'home');
  const workspace = join(work, '项目 with spaces');
  const env = { ...hookEnv, HOME: home, USERPROFILE: home, TDAI_AGY_STATE_DIR: join(home, 'state') };
  // The Panel guide supplies the target only at setup. Do not mask a missing
  // or incorrect saved profile by leaking the testbed target into later Hooks.
  const setup = ['--panel', env.TDAI_PANEL_URL, '--service', service, '--team', team, '--agent', agent];
  for (const name of Object.keys(env))
    if (name.startsWith('TDAI_') && !['TDAI_AGY_STATE_DIR', 'TDAI_USER_KEY'].includes(name))
      delete env[name];
  await mkdir(workspace, { recursive: true });
  const command = async (exe, args, extra = {}) =>
    (await run(exe, args, { env, cwd: workspace, windowsHide: true, timeout: 60000, ...extra })).stdout;
  const cli = (...args) => command(process.execPath, [join(src, 'src/manage.mjs'), ...args]);
  for (const scope of [[], ['--workspace', workspace]]) {
    await cli('install', ...scope);
    await cli('setup', ...scope, ...setup, '--skill');
    assert.equal(JSON.parse(await cli('doctor', ...scope)).protocol, 1);
    await cli('upgrade', ...scope);
    assert.equal(JSON.parse(await cli('status', ...scope)).installed, true);
    if (!scope.length) {
      const plugins = await command('agy', ['plugin', 'list', '--json']);
      assert.match(plugins, /tdam/);
      await cli('uninstall');
    }
  }
  const data = join(workspace, '.agents/plugins/tdam');
  const session = randomUUID();
  const log = join(
    home,
    '.gemini/antigravity/brain',
    session,
    '.system_generated/logs/transcript_full.jsonl',
  );
  await mkdir(join(log, '..'), { recursive: true });
  await copyFile(
    join(repo, 'adapters/antigravity/test/fixtures/desktop-multitool/transcript-1.jsonl'),
    log,
  );
  await cli('setup', '--workspace', workspace, ...setup); // Start with Chat Memory only.
  const event = {
    conversationId: session,
    workspacePaths: [workspace],
    hookEventName: 'Stop',
    transcriptPath: log,
  };
  const pipe = async (script, input, extraEnv = {}) => {
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, [join(data, 'src', script)], {
      cwd: workspace,
      env: { ...env, ...extraEnv },
      windowsHide: true,
    });
    let out = '',
      err = '';
    child.stdout.on('data', (s) => (out += s));
    child.stderr.on('data', (s) => (err += s));
    const closed = new Promise((ok, fail) => {
      child.on('error', fail);
      child.on('close', (code) => (code ? fail(Error(err)) : ok()));
    });
    child.stdin.end(input);
    await closed;
    assert.doesNotMatch(err, /\[tdam\]/);
    return out
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };
  const importArgs = ['--source', 'antigravity', '--sessions', session, '--workspace', workspace];
  const importer = (...args) =>
    command(
      process.execPath,
      ['--import', 'tsx', join(repo, 'agents/asset-import.ts'), ...importArgs, ...args],
      { cwd: join(repo, 'MemoryCore') },
    );
  const preview = JSON.parse(await cli('import', '--workspace', workspace, '--session', session, '--dry-run', '--extract', 'both'));
  assert.deepEqual([preview.sessions[0].chat, preview.sessions[0].skill], [2, 4]);
  assert.deepEqual(JSON.parse(await importer('--dry-run', '--extract', 'both')).sessions, preview.sessions);
  await pipe('hook.mjs', JSON.stringify(event));
  assert.equal(JSON.parse(await cli('flush', '--workspace', workspace, '--session', session)).status, 'empty');
  const backfill = JSON.parse(await importer('--extract', 'skill'));
  assert.equal(backfill.sessions[0].confirmed, 4);
  const repeated = JSON.parse(await cli('sync', '--workspace', workspace, '--session', session, '--extract', 'both'));
  assert.equal(JSON.parse(await importer('--extract', 'both')).sessions[0].skipped, 6);
  assert.equal(repeated.sessions[0].skipped, 6);
  const freshCache = join(home, 'replay');
  const secondEnv = { ...env, TDAI_AGY_STATE_DIR: freshCache };
  await command(process.execPath, [join(src, 'src/manage.mjs'), 'setup', ...setup], { env: secondEnv });
  for (const mode of ['memory', 'skill', 'both'])
    await command(
      process.execPath,
      [join(src, 'src/manage.mjs'), 'import', '--session', session, '--extract', mode],
      { env: secondEnv },
    );
  const query = await coreCall('/v3/conversation/query', {
    session_id: 'agy-' + session,
    team_id: team,
    user_id: user,
    agent_id: agent,
  });
  assert.equal(query.messages.length, 2);
  const flushed = JSON.parse(await cli('flush', '--workspace', workspace, '--session', session));
  const archive = JSON.parse(await readFile(join(work, 'data', flushed.archive_key), 'utf8'));
  const calls = archive.messages.filter((m) => m.role === 'tool_call');
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((m) => m.tool_call_id),
    archive.messages.filter((m) => m.role === 'tool_result').map((m) => m.tool_call_id),
  );
  console.log(
    'PASS install / upgrade / doctor / import / replay / flush: two L0 messages and two tool pairs',
  );
  const identity = { team_id: team, agent_id: agent, user_id: user };
  async function ks(path, body) {
    const res = await fetch(knowledge + '/v3/' + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tdai-service-id': service,
        authorization: 'Bearer ' + gatewayKey,
      },
      body: JSON.stringify({ ...identity, ...body }),
    });
    const reply = await res.json();
    assert.equal(reply.code, 0, JSON.stringify(reply));
    return reply.data;
  }
  const { wiki, graph } = JSON.parse(await readFile(join(work, 'knowledge', 'fixture-ids.json'), 'utf8'));
  await ks('wiki/page/write', {
    wiki_id: wiki,
    pages: [{ ref: 'guide.md', content: '# Convention\nUse glacier blue.' }],
  });
  const skill = (
    await coreCall('/v3/skill/create', {
      ...identity,
      name: 'glacier-guide',
      content:
        '---\nname: glacier-guide\ndescription: Glacier color guide\n---\n# Glacier guide\nUse glacier blue.',
      resources: [{ path: 'references/tone.txt', content: 'glacier blue', encoding: 'utf-8' }],
    })
  ).skill_id;
  const fixed = await meta('agent-fixed-asset/list-with-detail', key, {
    agent_id: agent,
    apply_visibility_filter: true,
  });
  const bindings = fixed.items.map(({ asset_id, asset_type }) => ({
    asset_id,
    asset_type,
    created_by: user,
  }));
  for (const [id, type] of [
    [wiki, 'llm_wiki'],
    [graph, 'code_graph'],
  ]) {
    await meta('asset/create', key, {
      ...identity,
      asset_id: id,
      asset_type: type,
      owner_user_id: user,
      source_type: 'manual',
      visibility: 'team',
      name: type,
    });
    bindings.push({ asset_id: id, asset_type: type, created_by: user });
  }
  await meta('agent-fixed-asset/set', key, { agent_id: agent, bindings });
  await coreCall('/v3/core/write', {
    ...identity,
    session_id: firstSession,
    content: 'glacier project profile',
  });
  const dataDir = join(work, 'data');
  const persona = (await readdir(dataDir, { recursive: true })).find(
    (path) => basename(path) === 'persona.md' && path.includes(agent),
  );
  assert.ok(persona, 'missing test profile');
  const scenes = join(dataDir, dirname(persona), 'scene_blocks');
  await mkdir(scenes, { recursive: true });
  await writeFile(join(scenes, 'colors.md'), '# Project colors');
  await coreCall('/v3/scenario/write', {
    ...identity,
    session_id: firstSession,
    path: 'colors.md',
    content: 'Use glacier blue.',
  });
  // Supply the previous session's extracted L1 to the offline test (the smoke gateway has no model).
  const dbs = await readdir(join(work, 'data'), { recursive: true });
  let seeded = 0;
  for (const file of dbs.filter((f) => f.endsWith('vectors.db'))) {
    const db = new DatabaseSync(join(work, 'data', file));
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='l1_fts'").get()) continue;
      db.prepare(
        'INSERT INTO l1_fts(content,content_original,record_id,type,session_id,team_id,user_id,agent_id) VALUES(?,?,?,?,?,?,?,?)',
      ).run('glacier blue', 'Use glacier blue.', randomUUID(), 'fact', firstSession, team, user, agent);
      seeded++;
    } finally {
      db.close();
    }
  }
  assert.ok(seeded);
  const fresh = { ...event, conversationId: randomUUID() };
  const bound = { team_id: team, agent_id: agent, session_id: 'agy-' + fresh.conversationId };
  await native('binding/resolve', bound);
  const background = await native('context', { ...bound, phase: 'startup' });
  assert.match(background.profile.content, /glacier project profile/);
  assert.match(JSON.stringify(background.scenarios), /colors.md/);
  console.log('PASS authorized L2/L3 content at Panel');
  const measure = process.argv.includes('--hook-perf');
  const samples = { SessionStart: [], PreInvocation: [] };
  for (let i = 0; i < (measure ? 20 : 1); i++) {
    const conversationId = i ? randomUUID() : fresh.conversationId;
    const invoke = async (hookEventName, fields = {}) => {
      const input = JSON.stringify({ ...fresh, conversationId, hookEventName, ...fields });
      const start = performance.now();
      const output = await pipe('hook.mjs', input);
      samples[hookEventName].push(Math.ceil(performance.now() - start));
      return JSON.stringify(output);
    };
    const startup = await invoke('SessionStart');
    assert.match(startup, /glacier project profile/);
    assert.match(startup, /colors.md/);
    const turn = await invoke('PreInvocation', { invocationNum: 0, lastUserInput: 'glacier' });
    assert.match(turn, /Use glacier blue/);
    assert.match(turn, /glacier-guide/);
  }
  if (measure) {
    for (const [name, timings] of Object.entries(samples)) {
      const sorted = timings.toSorted((a, b) => a - b);
      const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1];
      console.log(name, 'wall ms', JSON.stringify(timings), 'p95', p95);
      assert.ok(p95 <= (name === 'SessionStart' ? 2000 : 1000), name + ' over budget');
    }
  }

  const rpc = async (method, params = {}) =>
    (await pipe('mcp.mjs', JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n'))[0].result;
  const names = (await rpc('tools/list')).tools.map((t) => t.name);
  assert.equal(names.length, 9);
  const tests = [
    ['status', {}, /protocol_version/],
    ['mem_find', { query: 'glacier' }, /Use glacier blue/],
    ['chat_find', { query: 'glacier' }, /glacier blue/],
    ['scene_read', { path: 'colors.md' }, /Use glacier blue/],
    ['skill_find', { query: 'glacier' }, /glacier-guide/],
    ['skill_read', { asset_id: skill }, /Glacier guide/],
    ['skill_read', { asset_id: skill, path: 'references/tone.txt' }, /glacier blue/],
    ['kb_list', {}, /llm_wiki/],
    ['kb_tools', { asset_id: graph }, /callers/],
    ['kb_read', { asset_id: wiki, tool: 'read_page', params: { refs: ['guide.md'] } }, /glacier blue/],
    ['kb_read', { asset_id: graph, tool: 'callers', params: { symbol: 'chooseColor' } }, /paint/],
  ];
  const evidence = { tools: names, calls: [], ...(measure ? { hook_ms: samples } : {}) };
  for (const [name, args, expected] of tests) {
    const result = await rpc('tools/call', { name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.match(result.content[0].text, expected);
    evidence.calls.push({ name, args, text: result.content[0].text });
    console.log('PASS MCP', name, JSON.stringify(args), result.content[0].text.slice(0, 500));
  }
  const race = randomUUID();
  const raceLog = log.replace(session, race);
  await mkdir(dirname(raceLog), { recursive: true });
  await copyFile(log, raceLog);
  const raceEvent = JSON.stringify({ ...event, conversationId: race, transcriptPath: raceLog });
  const replay = () => command(process.execPath, [
    join(src, 'src/manage.mjs'), 'import', '--workspace', workspace, '--session', race, '--extract', 'memory',
  ], { timeout: 150000 }); // Allow the full 60s lease plus backoff and I/O.
  // A losing Stop can receive IN_PROGRESS. Sync must converge on the committed IDs.
  const outcomes = await Promise.allSettled([pipe('hook.mjs', raceEvent), pipe('hook.mjs', raceEvent), replay()]);
  for (const result of outcomes) if (result.status === 'rejected')
    assert.match(result.reason.stdout || result.reason.message, /IN_PROGRESS/);
  const replayed = JSON.parse(await replay());
  assert.deepEqual(replayed.summary, { scanned: 2, confirmed: 0, skipped: 2, pending: 0, errors: 0 });
  const raced = await coreCall('/v3/conversation/query', {
    team_id: team, user_id: user, agent_id: agent, session_id: 'agy-' + race,
  });
  assert.equal(raced.messages.length, 2);
  console.log('PASS simultaneous Stop, Stop and import. L0 rows:', raced.messages.length);

  await cli('uninstall', '--workspace', workspace);
  if (process.env.TDAI_TEST_EVIDENCE)
    await writeFile(process.env.TDAI_TEST_EVIDENCE, JSON.stringify(evidence, null, 2));
  if (process.env.TDAI_TEST_HOST_DISCOVERY === 'true') {
    // The CLI writes the tool schemas it discovers before any model response.
    const dir = join(home, '.gemini', 'antigravity-cli', 'mcp', 'tdam_mem');
    await cli('install');
    const gate = join(workspace, 'finish.cjs');
    await writeFile(
      gate,
      'process.stdin.resume(); process.stdin.on("end", () => console.log(JSON.stringify({terminationBehavior:"terminate",injectSteps:[{errorMessage:{userMessage:"Discovery complete."}}]})));',
    );
    await writeFile(
      join(workspace, '.agents/hooks.json'),
      JSON.stringify({
        discovery: { PreInvocation: [{ type: 'command', command: 'node "' + gate + '"', timeout: 5 }] },
      }),
    );
    const hostResult = await command('agy', [
      '--print', 'End the discovery probe without using tools.', '--output-format', 'json',
      '--print-timeout', '45s',
    ]).catch(error => {
      // A host model error can occur after successful MCP discovery.
      // The assertion below reads schemas generated in this run's fresh home.
      if (!error.stdout || !JSON.parse(error.stdout).conversation_id) throw error;
      return error.stdout;
    });
    assert.ok(JSON.parse(hostResult).conversation_id);
    const schemas = await Promise.all(
      (await readdir(dir))
        .filter((f) => f.endsWith('.json'))
        .map(async (file) => JSON.parse(await readFile(join(dir, file), 'utf8'))),
    );
    evidence.hostTools = schemas.map((t) => t.name).sort();
    assert.deepEqual(evidence.hostTools, [...names].sort());
    await cli('uninstall');
    if (process.env.TDAI_TEST_EVIDENCE)
      await writeFile(process.env.TDAI_TEST_EVIDENCE, JSON.stringify(evidence, null, 2));
    console.log('PASS actual agy CLI tool catalog:', evidence.hostTools.join(', '));
  }
  console.log('PASS candidate tools:', names.join(', '));
}
