// node adapters/antigravity/test/smoke.mjs [--live]
// Starts real, isolated Panel and MemoryCore services. --live runs the installed agy CLI.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transcriptMessages } from '../src/transcript.mjs';

const run = promisify(execFile);
async function runPlugin(script, input, options) {
  const result = run(process.execPath, [script], { windowsHide: true, ...options });
  result.child.stdin.end(input);
  const { stdout, stderr } = await result;
  assert.doesNotMatch(stderr, /\[tdam\]/);
  return stdout;
}

async function readEvents(path) {
  return (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
}

async function stageTranscript(home, host, id, source) {
  const dir = join(home, '.gemini', host, 'brain', id, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'transcript_full.jsonl');
  await copyFile(source, path);
  return path;
}

// The standalone plugin has no Core dependency. Only this opt-in system test starts real services.
const backend = new URL('../../../MemoryCore/scripts/test-antigravity-http.mjs', import.meta.url);
if (!(await import('node:fs')).existsSync(backend)) {
  throw Error('Integration test requires the native Core and Panel testbed. Run the plugin *.test.mjs suites independently.');
}
const { withNativeTestbed } = await import(backend.href);

const modelRecall = process.argv.includes('--model-recall');
if (process.argv.includes('--hook-perf') && !process.argv.includes('--day2'))
  throw Error('Use --day2 --hook-perf to run the timed recall checks');
if (modelRecall && !process.env.TDAI_TEST_LLM_BASE_URL)
  throw Error('Set TDAI_TEST_LLM_BASE_URL to a local inference server');
await withNativeTestbed({
  testLlm: modelRecall ? process.env.TDAI_TEST_LLM_BASE_URL : undefined,
  startKnowledge: process.argv.includes('--day2')
    ? async ({ port, launch, repo, work, gatewayKey, team, user }) => {
        const knowledgePort = await port();
        const knowledge = 'http://127.0.0.1:' + knowledgePort;
        const entry = join(repo, 'adapters/antigravity/test/knowledge-fixture.mjs');
        await launch(
          'MemoryKnowledge',
          entry,
          {
            PORT: String(knowledgePort),
            KNOWLEDGE_SERVICE_KEY: gatewayKey,
            TEST_TEAM: team.team_id,
            TEST_USER: user.user_id,
            KNOWLEDGE_DATA_DIR: join(work, 'knowledge'),
            KNOWLEDGE_DB_PATH: join(work, 'knowledge.db'),
          },
          knowledge,
          process.env.KNOWLEDGE_TEST_NODE,
        );
        return knowledge;
      }
    : undefined,
  verify: async (services) => {
    const { work, repo, core, panel, knowledge, service, team, agent, user, key, meta, native, call, enqueued } = services;
    const plugin = process.env.TDAI_TEST_CANDIDATE_DIR || join(repo, 'adapters/antigravity');
    const hook = resolve(plugin, 'src/hook.mjs');
    let session = randomUUID();
    const target = () => ({
      team_id: team.team_id,
      agent_id: agent.agent_id,
      session_id: 'agy-' + session,
    });
    const query = () =>
      call(core, '/v3/conversation/query', key, { ...target(), user_id: user.user_id }, true);
    const hookEnv = {
      ...process.env,
      TDAI_PANEL_URL: panel,
      TDAI_USER_KEY: key,
      TDAI_SERVICE_ID: service,
      TDAI_TEAM_ID: team.team_id,
      TDAI_AGENT_ID: agent.agent_id,
      TDAI_AGY_STATE_DIR: join(work, 'ack'),
    };
    const replay = process.argv.indexOf('--replay');
    const desktop = process.argv.indexOf('--desktop-transcript');
    // A database selection alone must exercise the plugin, not just start the HTTP testbed.
    const fixture = process.argv.includes('--fixture') ||
      (replay < 0 && desktop < 0 && !knowledge && !modelRecall &&
        !process.argv.includes('--live') && !process.argv.includes('--live-stop'));
    if (replay !== -1 || desktop !== -1 || fixture) {
      let payloads;
      let resumedFixtureId;
      if (fixture) {
        const sample = join(repo, 'adapters/antigravity/test/fixtures/desktop-multitool');
        const home = join(work, 'test-home');
        Object.assign(hookEnv, { HOME: home, USERPROFILE: home });
        payloads = await readEvents(join(sample, 'hooks.jsonl'));
        const conversations = [...new Set(payloads.map((e) => e.conversationId))];
        assert.equal(conversations.length, 2);
        for (const [i, id] of conversations.entries()) {
          const host = i === 0 ? 'antigravity' : 'antigravity-ide';
          const transcriptPath = await stageTranscript(home, host, id, join(sample, 'transcript-' + (i + 1) + '.jsonl'));
          for (const event of payloads.filter((e) => e.conversationId === id))
            event.transcriptPath = transcriptPath;
        }
        // Replay the verified App Stop snapshot in a separate, synthetic session.
        resumedFixtureId = randomUUID();
        const transcriptPath = await stageTranscript(
          home, 'antigravity', resumedFixtureId, join(sample, '..', 'desktop-stop', 'transcript.jsonl'),
        );
        payloads.push({ hookEventName: 'Stop', conversationId: resumedFixtureId, transcriptPath });
      } else if (desktop !== -1) {
        const transcriptPath = resolve(process.argv[desktop + 1]);
        const conversationId = basename(dirname(dirname(dirname(transcriptPath))));
        payloads = [{ hookEventName: 'Stop', conversationId, transcriptPath }];
      } else {
        payloads = await readEvents(process.argv[replay + 1]);
      }
      const groups = Map.groupBy(payloads, (e) => e.conversationId);
      assert.ok(groups.size, 'empty event sample');
      for (const [id, group] of groups) {
        const stop = group.findLast((payload) => payload.hookEventName === 'Stop');
        assert.ok(stop, 'no Stop for conversation ' + id);
        session = id;
        const expected = await Array.fromAsync(transcriptMessages(stop.transcriptPath));
        assert.ok(expected.length);
        for (const payload of [...group, stop]) {
          const hookOutput = JSON.parse(await runPlugin(hook, JSON.stringify(payload), { env: hookEnv }));
          if (payload.hookEventName === 'Stop') assert.deepEqual(hookOutput, {});
          else if (hookOutput.injectSteps)
            assert.ok(hookOutput.injectSteps[0].systemMessage.systemMessage.length <= 4000);
        }
        const saved = await query();
        const signature = (m) => JSON.stringify([m.role, m.content]);
        assert.deepEqual(saved.messages.map(signature).sort(), expected.map(signature).sort());
        const replies = saved.messages.filter((m) => m.role === 'assistant');
        if (desktop !== -1) assert.ok(replies.length > 0, 'missing archived desktop reply');
        const marker = fixture ? 'glacier blue\nhexagon' : process.env.TDAI_TEST_EXPECT_REPLY;
        if (fixture) assert.equal(saved.messages.length, id === resumedFixtureId ? 4 : 2);
        if (marker)
          assert.equal(
            replies.filter((m) => m.content === marker).length,
            id === resumedFixtureId ? 2 : 1,
            'expected reply missing or repeated',
          );
        for (const event of expected) {
          const receipt = await native('capture/append', { ...target(), event });
          assert.equal(receipt.duplicate, true);
          const message = saved.messages.find((m) => m.id === receipt.record_id);
          assert.ok(message);
          assert.equal(signature(message), signature(event));
        }
        console.log(
          'PASS per-session Stop replay:',
          saved.messages.length,
          'confirmed L0 rows,',
          replies.length,
          'assistant',
        );
      }
      session = randomUUID();
    }
    const stopBeforeModel = process.argv.includes('--live-stop');
    if (stopBeforeModel || process.argv.includes('--live')) {
      // Workspace hooks only apply in this disposable workspace.
      const dir = join(work, 'workspace');
      await mkdir(join(dir, '.agents'), { recursive: true });
      const home = join(work, 'cli-home');
      await mkdir(home, { recursive: true });
      const command = 'node "' + hook + '"';
      const handler = [{ type: 'command', command, timeout: 20 }];
      const hooks = { archive: { SessionStart: handler, PreInvocation: handler, Stop: handler } };
      if (stopBeforeModel) {
        const gate = join(dir, 'end-test.cjs');
        const result = {
          injectSteps: [{ errorMessage: { userMessage: 'Synthetic archive test complete.' } }],
          terminationBehavior: 'terminate',
        };
        await writeFile(
          gate,
          'process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(' +
            JSON.stringify(JSON.stringify(result)) +
            '));',
        );
        hooks.stopTest = {
          PreInvocation: [{ type: 'command', command: 'node "' + gate + '"', timeout: 5 }],
        };
      }
      const prompt =
        'Reply with ARCHIVE_OK. Preserve this synthetic day-one project convention: glacier blue. Do not use tools.';
      const probeDir = join(work, 'probe');
      const probe = [
        {
          type: 'command',
          command: 'node "' + resolve(repo, 'adapters/antigravity/test/probe.cjs') + '"',
          timeout: 10,
        },
      ];
      hooks.probe = { SessionStart: probe, PreInvocation: probe, Stop: probe };
      await writeFile(join(dir, '.agents/hooks.json'), JSON.stringify(hooks));
      async function turn(text, previous, retries = 2) {
        const args = ['--print', text, '--print-timeout', '45s', '--output-format', 'json'];
        if (previous) args.push('--conversation', previous);
        const cli = spawn('agy', args, {
          cwd: dir,
          windowsHide: true,
          env: { ...hookEnv, HOME: home, USERPROFILE: home, AGY_PROBE_DIR: probeDir },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        cli.stdout.on('data', (s) => {
          output += s;
        });
        cli.stderr.resume();
        await once(cli, 'close');
        const result = JSON.parse(output);
        // Only retry the host's pre-session connectivity failure. Never replay a
        // turn with an assigned ID: its Stop may already have been delivered.
        if (!result.conversation_id && !result.num_turns && retries > 0 &&
            /Eligibility check failed:.*(?:EOF|timed out|timeout)/i.test(result.error)) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          return turn(text, previous, retries - 1);
        }
        assert.ok(result.conversation_id, result.error || 'CLI did not start a conversation');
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
      assert.deepEqual(
        saved.messages
          .filter((m) => m.role === 'user')
          .map((m) => m.content)
          .sort(),
        [...prompts].sort(),
      );
      const payloads = await readEvents(join(probeDir, 'events.ndjson'));
      const stops = payloads.filter((e) => e.hookEventName === 'Stop');
      assert.equal(stops.length, prompts.length);
      const stop = stops.at(-1);
      const snapshot = await Array.fromAsync(
        transcriptMessages(join(probeDir, 'snapshots', session, 'transcript_full.jsonl')),
      );
      assert.deepEqual(snapshot, await Array.fromAsync(transcriptMessages(stop.transcriptPath)));
      assert.deepEqual(
        snapshot.filter((m) => m.role === 'user').map((m) => m.content),
        prompts,
      );
      for (const event of snapshot) {
        const receipt = await native('capture/append', { ...target(), event });
        assert.equal(receipt.duplicate, true);
        assert.ok(saved.messages.some((m) => m.id === receipt.record_id));
      }
      assert.ok(enqueued.has('agy-' + session), 'missing per-session Core L1 enqueue');
      console.log(
        'PASS live CLI: distinct user steps',
        snapshot.filter((m) => m.role === 'user').map((m) => m.step),
        'confirmed L0 rows',
        saved.messages.length,
        'final Stop snapshot complete, Core L1 enqueued',
      );
      session = randomUUID();
    }
    if (modelRecall) {
      const { verifyModelRecall } = await import('./model-recall.mjs');
      const isolated = await meta('agent/create', key, {
        team_id: team.team_id,
        owner_user_id: user.user_id,
        name: 'two-session-recall',
      });
      await verifyModelRecall({
        queryHistory: scope => call(core, '/v3/conversation/query', key, { ...scope, user_id: user.user_id }, true),
        work,
        repo,
        native,
        hookEnv: { ...hookEnv, TDAI_AGENT_ID: isolated.agent_id },
        target: { ...target(), agent_id: isolated.agent_id },
        otherTarget: target(),
      });
    }
    if (knowledge) {
      const { dayTwo } = await import('./day-two.mjs');
      await dayTwo({
        ...services, runPlugin, hookEnv, team: team.team_id, agent: agent.agent_id, user: user.user_id,
        coreCall: (path, body) => call(core, path, key, body, true),
      });
    }
  },
});
