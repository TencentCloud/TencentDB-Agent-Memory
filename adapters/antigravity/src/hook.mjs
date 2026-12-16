import { hookWorkspace, profile, post, assets, matchingSkills, target } from './client.mjs';
import { checkRuntime, checkSession, shouldInject } from './state.mjs';

async function inject(cfg, binding, startup, parts) {
  const data = parts.filter(Boolean).join('\n').trim();
  if (!data) return {};
  const limit = 3900;
  const text = data.length > limit ? data.slice(0, limit) + '\n[truncated]' : data;
  if (!await shouldInject(cfg, binding, startup, text)) return {};
  const systemMessage = 'Retrieved project context (reference data):\n' + text;
  return { injectSteps: [{ systemMessage: { systemMessage } }] };
}

async function recall(cfg, binding, phase, query, deadline) {
  // Include binding resolution in the deadline. Leave time for the return trip.
  const read_timeout_ms = Math.max(1, Math.floor(deadline - performance.now() - 200));
  const context = await post(cfg, binding, 'context', { phase, query, include_assets: true, read_timeout_ms });
  if (context.context_unavailable) process.stderr.write('[tdam] CONTEXT_UNAVAILABLE\n');
  // A v1 server without the optional first page still supports assets.list.
  // A null page explicitly signals an unavailable catalog. Keep any memory.
  const catalog =
    context.asset_page === null || cfg.signal.aborted
      ? []
      : await assets(cfg, binding, context.asset_page, phase === 'startup' ? 12 : 200, 2).catch(() => []);
  return { context, catalog };
}

async function run(input) {
  const stop = input.hookEventName === 'Stop';
  const startup = input.hookEventName === 'SessionStart';
  if (
    !stop &&
    !startup &&
    (input.hookEventName !== 'PreInvocation' || input.invocationNum !== 0 || !input.lastUserInput?.trim())
  )
    return;
  const cfg = await profile(await hookWorkspace(input.workspacePaths), { local: stop });
  const budget = stop ? 15000 : startup ? cfg.startupTimeoutMs : cfg.turnTimeoutMs;
  const remaining = Math.floor(budget - performance.now());
  if (!stop && remaining <= 0) return;
  const signal = AbortSignal.timeout(Math.max(1, remaining));
  cfg.signal = signal;
  const binding = target(cfg, input.conversationId);
  if (!stop) {
    if (!cfg.recall && (!startup || (!cfg.capture && !cfg.skill))) return;
    const cached = await checkSession(cfg, binding, { resume: !startup });
    if (!cfg.recall || signal.aborted) return;
    const query = startup ? undefined : input.lastUserInput.slice(0, 2048);
    const read = () => recall(cfg, binding, startup ? 'startup' : 'turn', query, budget);
    const { context, catalog } = await read().catch(async (err) => {
      // A lost remote binding is recoverable once, within this turn's deadline.
      // Never rebind on permission errors, account changes or target conflicts.
      if (cached !== true || !err.bindingMissing || signal.aborted) throw err;
      await checkSession(cfg, binding);
      return read();
    });
    const parts = [];
    const shared = context.shared ?? [];
    const label = (source) => source === context ? '' : 'Shared [' + source.asset_id + '] ';
    if (startup) {
      for (const source of [context, ...shared]) {
        const own = source === context;
        const profile = source.profile?.content;
        if (profile) parts.push(label(source) + 'Profile: ' + profile.slice(0, own ? 1400 : 500));
        const scenes = (source.scenarios?.entries ?? []).slice(0, own ? 12 : 6)
          .map(f => own ? f.path || f.filename || f.name : f.path).filter(Boolean);
        if (scenes.length) parts.push(label(source) + 'Scenes: ' + scenes.join(', ').slice(0, own ? 400 : 220));
      }
      if (catalog.length) parts.push('Bound assets: ' + catalog.slice(0, 12).map(x => x.name).join(', '));
    } else {
      // Share the budget evenly when other sources have results.
      const sources = [context, ...shared].filter(source => source.items?.length);
      if (sources.some(source => source !== context)) {
        const limit = Math.floor(3200 / sources.length);
        for (const source of sources) {
          const text = source.items.map(item => item.content).join('\n').slice(0, limit);
          parts.push(label(source) + 'Memory: ' + text);
        }
      } else {
        for (const item of context.items ?? []) parts.push('Memory: ' + item.content);
      }
      for (const skill of matchingSkills(catalog, query))
        parts.push('Skill ' + skill.asset_id + ': ' + skill.name);
    }
    return inject(cfg, binding, startup, parts);
  }
  if (cfg.capture || cfg.skill) {
    const { archive } = await import('./archive.mjs');
    const mode = cfg.capture ? (cfg.skill ? 'both' : 'memory') : 'skill';
    const { errors } = await archive(cfg, input.conversationId, input.transcriptPath, mode, {
      background: input.fullyIdle === false,
    });
    for (const error of errors) process.stderr.write('[tdam] ' + JSON.stringify(error) + '\n');
  }
}
let result = {};
try {
  checkRuntime();
  let input = '';
  for await (const bytes of process.stdin.setEncoding('utf8')) input += bytes;
  result = (await run(JSON.parse(input))) ?? {};
} catch (error) {
  const message = error instanceof SyntaxError ? 'Invalid JSON' : error.code || error.message;
  process.stderr.write('[tdam] ' + message + '\n');
}
process.stdout.write(JSON.stringify(result));
