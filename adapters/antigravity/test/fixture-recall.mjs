// Exercise the CLI → L0 → extraction worker → L1 → CLI path offline.
// Only the model response is fixed. This test does not evaluate inference.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

let matched = 0;
const server = createServer(async (request, response) => {
  if (request.url !== '/v1/chat/completions') return response.writeHead(404).end();
  let raw = '';
  for await (const data of request.setEncoding('utf8')) raw += data;
  const { messages } = JSON.parse(raw);
  const prompt = JSON.stringify(messages);
  const hit = prompt.includes('项目主题色统一使用冰川蓝') && prompt.includes('glacier blue');
  const ids = prompt.match(/msg-[a-f0-9]{32}/g) ?? [];
  const scenes = [];
  if (hit) {
    matched++;
    scenes.push({
      scene_name: 'Project theme',
      message_ids: ids,
      memories: [{
        content: 'Use glacier blue for the project theme.',
        type: 'instruction', priority: 90, source_message_ids: ids, metadata: {},
      }],
    });
  }
  const message = { role:'assistant', content:JSON.stringify(scenes) };
  response.writeHead(200, { 'content-type':'application/json' }).end(JSON.stringify({
    id:'fixture', object:'chat.completion', created:Math.floor(Date.now()/1000), model:'fixture',
    choices:[{ index:0, message, finish_reason:'stop' }],
  }));
});
server.listen(0,'127.0.0.1');
await once(server, 'listening');
try {
  const script = fileURLToPath(new URL('./smoke.mjs', import.meta.url));
  const child = spawn(process.execPath, [script, '--model-recall'], {
    stdio: 'inherit', windowsHide: true,
    env: { ...process.env, TDAI_TEST_FIXED_L1:'true', TDAI_TEST_LLM_BASE_URL:'http://127.0.0.1:' + server.address().port + '/v1' },
  });
  const [code] = await once(child,'close');
  assert.equal(code,0);
  assert.ok(matched > 0, 'no matching extraction prompt received');
} finally {
  server.closeAllConnections();
  server.close();
}
