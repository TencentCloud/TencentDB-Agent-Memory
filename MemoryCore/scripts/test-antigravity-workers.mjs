// Run with node --import tsx from MemoryCore.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { LocalSkillAgentTaskQueue } from '../src/core/skill/conversation-add/agent-task-queue.ts';
import { SkillWorkerPool } from '../src/core/skill/conversation-add/worker-pool.ts';

// Match the concurrent workers seen during the CLI run. Only the instance
// changes between the failing Agent and the control.
const queue = new LocalSkillAgentTaskQueue();
const agent = { instance_id: 'one', space_id: 'space', user_id: 'user', team_id: 'team', agent_id: 'agent' };
const attempts = { one: 0, two: 0 };
let now = 0;
let errors = 0;
const pool = new SkillWorkerPool({
  concurrency: 60,
  brpopBlockMs: 10,
  suppressAgentTtlMs: 200,
  now: () => now,
  queue,
  logger: { info() {}, warn() {}, error() { errors++; } },
  resolveBuffer: async () => ({ readTasks: async () => ({ tasks: [] }) }),
  resolveSink: async () => ({}),
  resolveExtractor: async (id) => {
    attempts[id]++;
    if (id === 'one' && now === 0) throw Error('offline');
    return {};
  },
});

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('Worker pool did not converge. Attempts ' + JSON.stringify(attempts));
}
await queue.enqueueAgent(agent);
await queue.enqueueAgent({ ...agent, instance_id: 'two' });
pool.start();
try {
  await until(async () => errors && (await queue.scanAgentSet()).length === 1);
  assert.deepEqual(attempts, { one: 1, two: 1 });
  assert.equal(errors, 1);
  now = 200;
  await until(async () => (await queue.scanAgentSet()).length === 0);
  assert.equal(attempts.one, 2);
  // A successful attempt must not delay the next job.
  await queue.enqueueAgent(agent);
  await until(async () => (await queue.scanAgentSet()).length === 0);
  assert.deepEqual(attempts, { one: 3, two: 1 });
  assert.equal(errors, 1);
  console.log('PASS 60 workers, one failure per window, independent instances and recovery');
} finally {
  await pool.stop();
}

// Hold the first extraction beyond one suppression window. A second worker
// may contend on the real local lock. Its backoff must not delay new work.
for (const sleepMs of [1, 180]) {
  const queue = new LocalSkillAgentTaskQueue();
  const release = Promise.withResolvers();
  let clock = 0, reads = 0, contentions = 0;
  const lock = queue.acquireExtractLock.bind(queue);
  queue.acquireExtractLock = async (...args) => {
    const handle = await lock(...args);
    if (!handle) contentions++;
    return handle;
  };
  const workers = new SkillWorkerPool({
    queue, concurrency: 2, brpopBlockMs: 10, suppressAgentTtlMs: 200,
    lockContentionSleepMs: sleepMs, lockContentionSleepJitterMs: 0,
    now: () => clock, logger: { info() {}, warn() {}, error() { errors++; } },
    resolveBuffer: async () => ({ readTasks: async () => {
      if (++reads === 1) await release.promise;
      return { tasks: [] };
    } }),
    resolveSink: async () => ({}), resolveExtractor: async () => ({}),
  });
  await queue.enqueueAgent(agent);
  workers.start();
  try {
    await until(() => reads === 1);
    clock = 201;
    await until(() => contentions === 1);
    await delay(25);
    release.resolve();
    await until(async () => (await queue.scanAgentSet()).length === 0);
    await queue.enqueueAgent(agent);
    await until(() => reads === 2);
    assert.equal(contentions, 1);
    assert.equal(errors, 1);
    console.log('PASS fresh work starts immediately after a slow successful extraction');
  } finally {
    release.resolve();
    await workers.stop();
  }
}
