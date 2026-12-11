import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { profile, target, post, assets, matchingSkills } from './client.mjs';

const string = { type: 'string', minLength: 1 };
const definitions = [
  ['status', 'Show the current authorized memory binding', {}, []],
  ['mem_find', 'Search atomic memory', { query: string, asset_id: string }, ['query']],
  ['chat_find', 'Search conversation messages', { query: string, asset_id: string }, ['query']],
  ['scene_read', 'Read a scene file', { path: string, asset_id: string }, ['path']],
  ['skill_find', 'Find visible bound skills', { query: string }, []],
  [
    'skill_read',
    'Read a bound skill or one of its attachments',
    { asset_id: string, path: string },
    ['asset_id'],
  ],
  ['kb_list', 'List bound knowledge resources', {}, []],
  ['kb_tools', 'List registered knowledge operations', { asset_id: string }, ['asset_id']],
  [
    'kb_read',
    'Call a registered read-only knowledge operation',
    { asset_id: string, tool: string, params: { type: 'object' } },
    ['asset_id', 'tool', 'params'],
  ],
];
const tools = definitions.map(([name, description, properties, required]) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
}));
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workspace = dirname(dirname(root)).endsWith('.agents') ? resolve(root, '../../..') : undefined;
async function invoke(name, args) {
  const tool = tools.find((t) => t.name === name);
  if (!tool || !args || typeof args !== 'object' || Array.isArray(args))
    throw Error('Invalid tool request');
  for (const key of tool.inputSchema.required) if (!(key in args)) throw Error('Missing ' + key);
  for (const [key, value] of Object.entries(args)) {
    const spec = tool.inputSchema.properties[key];
    if (!spec || !value || typeof value !== spec.type || Array.isArray(value))
      throw Error('Invalid ' + key);
  }
  const cfg = await profile(workspace);
  const hex = createHash('sha256')
    .update(JSON.stringify(['mcp', cfg.service, cfg.team, cfg.agent, cfg.task]))
    .digest('hex');
  const binding = target(
    cfg,
    [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-'),
  );
  const bound = await post(cfg, binding, 'binding/resolve');
  if (name === 'status') return bound;
  if (name === 'skill_find') return matchingSkills(await assets(cfg, binding), args.query || '');
  if (name === 'kb_list')
    return (await assets(cfg, binding)).filter((x) => ['llm_wiki', 'code_graph'].includes(x.asset_type));
  const operation = {
    mem_find: 'memory.find',
    chat_find: 'chat.find',
    scene_read: 'scene.read',
    skill_read: 'skill.read',
    kb_tools: 'kb.tools',
    kb_read: 'kb.read',
  }[name];
  return post(cfg, binding, 'assets/query', { ...args, operation });
}
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let message;
  let reply;
  try {
    message = JSON.parse(line);
    if (message.id === undefined) continue;
    let result;
    if (message.method === 'initialize')
      result = {
        protocolVersion: ['2025-06-18', '2025-03-26', '2024-11-05'].includes(
          message.params?.protocolVersion,
        )
          ? message.params.protocolVersion
          : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'mem', version: '0.2.0' },
      };
    else if (message.method === 'ping') result = {};
    else if (message.method === 'tools/list') result = { tools };
    else if (message.method === 'tools/call') {
      try {
        const value = JSON.stringify(await invoke(message.params.name, message.params.arguments || {}));
        result = {
          content: [
            { type: 'text', text: value.length > 32000 ? value.slice(0, 31980) + '\n[truncated]' : value },
          ],
        };
      } catch (err) {
        result = { isError: true, content: [{ type: 'text', text: err.message }] };
      }
    } else throw Error('Method not found');
    reply = { result };
  } catch (err) {
    reply = { error: { code: message ? -32601 : -32700, message: err.message } };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message?.id ?? null, ...reply }) + '\n');
}
