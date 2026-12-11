// Executed as an ES module from MemoryKnowledge so it uses the service's dependencies.
import { createApp } from '../../../MemoryKnowledge/src/server.ts';
import { indexProject } from '../../../MemoryKnowledge/src/engines/code/bridge.ts';
import { createRequire } from 'node:module';
const { serve } = createRequire(new URL('../../../MemoryKnowledge/package.json', import.meta.url))(
  '@hono/node-server',
);
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const { app, knowledgeModule } = createApp();
const { store, instancePool } = knowledgeModule;
const work = process.env.KNOWLEDGE_DATA_DIR;
const source = join(work, 'fixture-project');
await mkdir(source, { recursive: true });
await writeFile(
  join(source, 'colors.ts'),
  'export function chooseColor() { return "glacier blue"; }\nexport function paint() { return chooseColor(); }\n',
);
const identity = {
  service_id: 'default',
  team_id: process.env.TEST_TEAM,
  owner_user_id: process.env.TEST_USER,
};
const graph = store.createCodeGraph({
  ...identity,
  repo_url: 'https://example.invalid/colors.git',
  branch: 'main',
}).row.code_graph_id;
const indexed = await indexProject(source);
instancePool.set(graph, indexed);
store.updateCodeGraphStatus('default', graph, { status: 'ready' });
const wiki = store.createWiki({ ...identity, name: 'Conventions' }).row.wiki_id;
store.updateWikiStatus('default', wiki, { status: 'ready' });
await writeFile(join(work, 'fixture-ids.json'), JSON.stringify({ wiki, graph }));
serve({ fetch: app.fetch, hostname: '127.0.0.1', port: Number(process.env.PORT) });
