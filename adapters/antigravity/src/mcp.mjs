import { createInterface } from 'node:readline';
import { installedWorkspace, profile, readTarget, post, assets, matchingSkills } from './client.mjs';

const string = { type: 'string', minLength: 1 };
// Keep each schema next to its Panel operation. Only publish the schema to MCP.
const definitions = {
  status: ['Show the current authorized memory binding', {}, []],
  mem_find: ['Search atomic memory', { query: string, asset_id: string }, ['query'], 'memory.find'],
  chat_find: ['Search conversation messages', { query: string, asset_id: string }, ['query'], 'chat.find'],
  scene_read: ['Read a scene file', { path: string, asset_id: string }, ['path'], 'scene.read'],
  skill_find: ['Find visible bound skills', { query: { type: 'string' } }, []],
  skill_read: ['Read a bound skill or one of its attachments', { asset_id: string, path: string }, ['asset_id'], 'skill.read'],
  kb_list: ['List bound knowledge resources', {}, []],
  kb_tools: ['List registered knowledge operations', { asset_id: string }, ['asset_id'], 'kb.tools'],
  kb_read: ['Call a registered read-only knowledge operation',
    { asset_id: string, tool: string, params: { type: 'object' } }, ['asset_id', 'tool', 'params'], 'kb.read'],
};
const tools = Object.entries(definitions).map(([name, [description, properties, required]]) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
}));
const workspace = installedWorkspace();
const protocols = ['2025-06-18', '2025-03-26', '2024-11-05'];
async function invoke(name, args = {}) {
  if (typeof name !== 'string' || !Object.hasOwn(definitions, name) ||
      args === null || typeof args !== 'object' || Array.isArray(args)) throw Error('Invalid tool request');
  const [, properties, required, operation] = definitions[name];
  for (const key of required) if (!Object.hasOwn(args, key)) throw Error('Missing ' + key);
  for (const [key, value] of Object.entries(args)) {
    const spec = properties[key];
    if (!Object.hasOwn(properties, key) || value === null || typeof value !== spec.type || Array.isArray(value) ||
        (spec.minLength !== undefined && value.length < spec.minLength))
      throw Error('Invalid ' + key);
  }
  const cfg = await profile(workspace);
  const binding = readTarget(cfg);
  if (name === 'status') return post(cfg, binding, 'binding/check');
  if (name === 'skill_find') return matchingSkills(await assets(cfg, binding), args.query ?? '');
  if (name === 'kb_list')
    return (await assets(cfg, binding)).filter((x) => ['llm_wiki', 'code_graph'].includes(x.asset_type));
  return post(cfg, binding, 'assets/query', { ...args, operation });
}
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let message;
  let reply;
  try {
    message = JSON.parse(line);
    if (message.id === undefined) continue;
    let result;
    if (message.method === 'initialize') {
      const version = message.params?.protocolVersion;
      result = {
        protocolVersion: protocols.includes(version) ? version : protocols[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'mem', version: '0.2.0' },
      };
    } else if (message.method === 'ping') result = {};
    else if (message.method === 'tools/list') result = { tools };
    else if (message.method === 'tools/call') {
      try {
        const value = JSON.stringify(await invoke(message.params.name, message.params.arguments));
        const text = value.length > 32000 ? value.slice(0, 31980) + '\n[truncated]' : value;
        result = { content: [{ type: 'text', text }] };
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
