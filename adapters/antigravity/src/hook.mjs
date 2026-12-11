import { profile, post, assets, matchingSkills, target } from './client.mjs';
import { archive } from './archive.mjs';

function inject(parts) {
  const data = parts.filter(Boolean).join('\n').trim();
  if (!data) return {};
  const limit = 3900;
  const text = data.length > limit ? data.slice(0, limit) + '\n[truncated]' : data;
  return {
    injectSteps: [
      { systemMessage: { systemMessage: 'Retrieved project context (reference data):\n' + text } },
    ],
  };
}
async function run(input) {
  const cfg = await profile(input.workspacePaths?.[0]);
  const binding = target(cfg, input.conversationId);
  if (input.hookEventName === 'SessionStart') {
    await post(cfg, binding, 'binding/resolve');
    if (!cfg.recall) return;
    const [context, catalog] = await Promise.allSettled([
      post(cfg, binding, 'context', { phase: 'startup' }),
      assets(cfg, binding),
    ]);
    const parts = [];
    if (context.status === 'fulfilled') {
      const { profile, scenarios } = context.value;
      if (profile?.content) parts.push('Profile: ' + profile.content.slice(0, 1400));
      const names = (scenarios?.entries || [])
        .slice(0, 12)
        .map((f) => f.path || f.filename || f.name)
        .filter(Boolean);
      if (names.length) parts.push('Scenes: ' + names.join(', '));
    }
    if (catalog.status === 'fulfilled' && catalog.value.length)
      parts.push(
        'Bound assets: ' +
          catalog.value
            .slice(0, 12)
            .map((x) => x.name)
            .join(', '),
      );
    return inject(parts);
  }
  if (input.hookEventName === 'PreInvocation') {
    if (!cfg.recall || input.invocationNum !== 0 || !input.lastUserInput?.trim()) return;
    const query = input.lastUserInput.slice(0, 2048);
    const [mem, catalog] = await Promise.allSettled([
      post(cfg, binding, 'context', { phase: 'turn', query }),
      assets(cfg, binding),
    ]);
    const parts = [];
    if (mem.status === 'fulfilled')
      for (const item of mem.value.items || []) parts.push('Memory: ' + item.content);
    if (catalog.status === 'fulfilled')
      for (const skill of matchingSkills(catalog.value, query))
        parts.push('Skill ' + skill.asset_id + ': ' + skill.name);
    return inject(parts);
  }
  if (input.hookEventName === 'Stop' && (cfg.capture || cfg.skill)) {
    const mode = cfg.capture ? (cfg.skill ? 'both' : 'memory') : 'skill';
    await archive(cfg, input.conversationId, input.transcriptPath, mode);
  }
}
let result = {};
try {
  let input = '';
  for await (const bytes of process.stdin.setEncoding('utf8')) input += bytes;
  result = (await run(JSON.parse(input))) ?? {};
} catch (error) {
  process.stderr.write('[tdam] ' + error.message + '\n');
}
process.stdout.write(JSON.stringify(result));
