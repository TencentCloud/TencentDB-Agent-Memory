import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { tsImport } from 'tsx/esm/api';

// The HTTP test runs the default instance with embeddings disabled. Seed the
// same records and lexical index Core uses, without invoking an external LLM.
export async function seedL1(dataDir, facts) {
  const path = join(dataDir, 'vectors.db');
  await access(path);
  const { VectorStore } = await tsImport('../../src/core/store/sqlite/memory-store.ts', import.meta.url);
  const store = new VectorStore(path, 0);
  try {
    const { reason } = store.init();
    assert.ok(store.isFtsAvailable(), reason ?? 'SQLite full-text search unavailable');
    const now = new Date().toISOString();
    for (const fact of facts) {
      const saved = store.upsertL1({
        id: randomUUID(), type: 'episodic', content: fact.content, priority: 50, scene_name: '',
        source_message_ids: [], metadata: {}, timestamps: [now], createdAt: now, updatedAt: now,
        sessionKey: fact.session_id, sessionId: fact.session_id, taskId: fact.task_id,
        teamId: fact.team_id, userId: fact.user_id, agentId: fact.agent_id,
      }, undefined);
      assert.ok(saved, 'Failed to seed SQLite L1 memory');
    }
  } finally {
    store.close();
  }
}
