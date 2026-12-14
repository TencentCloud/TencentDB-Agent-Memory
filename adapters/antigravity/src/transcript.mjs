import { createReadStream } from 'node:fs';

function toolText(text) {
  return text.slice(0, 8192).replace(/[\uD800-\uDBFF]$/, '');
}

// Count bytes, including CR/LF. Only a newline closes a durable record. Keep
// chunks as buffers so a multibyte character split across chunks stays intact.
async function* chunks(file, start, end, signal) {
  while (start < end) {
    signal?.throwIfAborted();
    const bytes = Buffer.allocUnsafe(Math.min(65536, end - start));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
    if (!bytesRead) throw Error('LOG_CHANGED');
    start += bytesRead;
    yield bytes.subarray(0, bytesRead);
  }
}

async function* rows(path, progress, { start = 0, end, signal, file } = {}) {
  let offset = start;
  let tail = [];
  if (end !== undefined && start >= end) return;
  const stream = file
    ? chunks(file, start, end, signal)
    : createReadStream(path, { start, end: end === undefined ? undefined : end - 1, signal });
  for await (const chunk of stream) {
    let from = 0;
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, from)) {
      const part = chunk.subarray(from, i);
      const bytes = tail.length ? Buffer.concat([...tail, part]) : part;
      tail = [];
      from = i + 1;
      const pos = offset;
      offset += bytes.length + 1;
      const line = bytes.toString('utf8');
      let row, issue;
      if (line.trim()) {
        try {
          row = JSON.parse(line);
          if (typeof row?.type !== 'string') issue = 'unknown transcript format';
        } catch {
          issue = 'invalid transcript JSON record';
        }
      }
      yield { row, issue, start: pos, end: offset };
    }
    if (from < chunk.length) tail.push(chunk.subarray(from));
  }
  if (tail.length || (end !== undefined && offset < end)) progress.incomplete = true;
}

function userText(text) {
  if (typeof text !== 'string' || !text.startsWith('<USER_REQUEST>')) return;
  const close = '</USER_REQUEST>';
  const at = text.indexOf(close);
  if (at < 0 || text.indexOf(close, at + close.length) !== -1) return;
  const suffix = text.slice(at + close.length).trimStart();
  if (suffix && !suffix.startsWith('<')) return;
  // Ignore everything after the request, including future host metadata.
  return text.slice('<USER_REQUEST>'.length, at).replace(/^\r?\n|\r?\n$/g, '');
}

function message(row) {
  if (row?.status !== 'DONE') return {};
  let role, content;
  if (row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL') {
    if (typeof row.content !== 'string' || row.tool_calls?.length) return {};
    role = 'assistant';
    content = row.content;
  } else if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT') {
    role = 'user';
    content = userText(row.content);
    if (content === undefined) return { issue: 'unknown user input framing' };
  } else return {};
  if (!validStep(row)) return { issue: 'invalid step index' };
  const events = [];
  const chars = [...content];
  for (let i = 0; i < chars.length; i += 4096) {
    events.push({
      step: row.step_index,
      fragment: i / 4096,
      role,
      content: chars.slice(i, i + 4096).join(''),
    });
  }
  return { events };
}

const validStep = (row) => Number.isSafeInteger(row.step_index) && row.step_index >= 0;
const callId = (row) => row.tool_call_id ?? row.toolCallId ?? row.call_id ?? row.callId;

// Only these coding tools may contribute arguments and output to Skill.
// Unknown calls still occupy their original positions in an identified batch.
const skillTools = new Set(['read_file', 'run_command', 'edit_file', 'write_file', 'grep_search']);

function startBatch(row, start) {
  const calls = row.tool_calls;
  if (
    row.type !== 'PLANNER_RESPONSE' ||
    row.source !== 'MODEL' ||
    row.status !== 'DONE' ||
    !validStep(row) ||
    !Array.isArray(calls) ||
    !calls.length ||
    calls.length > 128 ||
    !calls.every((c) => typeof c?.name === 'string') ||
    !calls.some((c) => skillTools.has(c.name))
  )
    return;
  const ids = calls.map((c) => callId(c) ?? c.id);
  // Never infer order when only some calls carry IDs, or one ID is reused.
  const identified = ids.some((id) => id !== undefined);
  if (identified && (new Set(ids).size !== calls.length || ids.some((id) => typeof id !== 'string' || !id)))
    return { issue: 'ambiguous tool call ids' };
  if (!identified && calls.some((call) => !skillTools.has(call.name)))
    return { issue: 'ambiguous tool results' };
  return {
    step: row.step_index,
    nextStep: row.step_index + 1,
    start,
    calls,
    ids: identified ? ids : null,
    requireName: !identified && calls.some((call) => call.name !== calls[0].name),
    results: new Map(),
  };
}

function pair(batch, row) {
  if (
    row.type !== 'GENERIC' ||
    row.source !== 'MODEL' ||
    row.status !== 'DONE' ||
    !validStep(row) ||
    row.step_index <= batch.step
  )
    return false;
  const id = callId(row);
  const i = batch.ids ? batch.ids.indexOf(id) : batch.results.size;
  // Legacy captures have no IDs. Only the verified contiguous layout is safe.
  if (
    i < 0 ||
    batch.results.has(i) ||
    (!batch.ids && (id !== undefined || row.step_index !== batch.nextStep)) ||
    ((batch.requireName || row.tool_name !== undefined) && row.tool_name !== batch.calls[i].name)
  )
    return false;
  batch.nextStep = row.step_index + 1;
  batch.results.set(i, row.content);
  return true;
}

function pairedEvents(batch) {
  const events = [];
  for (const [fragment, call] of batch.calls.entries()) {
    const result = batch.results.get(fragment);
    // A redacted Stop snapshot may have no result body. Do not fabricate it.
    if (!skillTools.has(call.name) || typeof result !== 'string') continue;
    events.push({
      step: batch.step,
      fragment,
      role: 'tool_pair',
      tool_name: call.name,
      content: toolText(typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {})) || '{}',
      result: toolText(result),
    });
  }
  return events;
}

// A frame is the smallest range safe to checkpoint. Never advance through
// half a tool batch or one fragment of a message split for the gateway.
export async function* transcriptFrames(path, progress = {}, options) {
  let batch;
  for await (const { row, issue, start, end } of rows(path, progress, options)) {
    if (batch) {
      if (!issue && row && pair(batch, row)) {
        if (batch.results.size === batch.calls.length) {
          yield { start: batch.start, end, events: pairedEvents(batch) };
          batch = undefined;
        }
        continue;
      }
      if (!issue && !row) continue;
      if (
        !issue &&
        ['SYSTEM_MESSAGE', 'APPROVAL', 'TOOL_APPROVAL'].includes(row.type) &&
        (batch.ids || (row.source === 'SYSTEM' && row.step_index === batch.nextStep))
      ) {
        batch.nextStep++;
        continue;
      }
      yield {
        start: batch.start,
        end: start,
        step: batch.step,
        issue: 'ambiguous tool results',
        toolOnly: true,
      };
      batch = undefined;
    }
    const step = validStep(row ?? {}) ? row.step_index : undefined;
    if (issue || !row) {
      yield { start, end, step, issue };
      continue;
    }
    const next = startBatch(row, start);
    if (next?.issue) yield { start, end, step, issue: next.issue, toolOnly: true };
    else if (next) batch = next;
    else yield { start, end, step, ...message(row) };
  }
  if (batch) progress.incomplete = true;
}

export async function* captureEvents(path, progress = {}) {
  for await (const frame of transcriptFrames(path, progress)) {
    if (frame.issue)
      (progress.issues ??= []).push({ offset: frame.start, step: frame.step, message: frame.issue });
    yield* frame.events ?? [];
  }
}

export async function* transcriptMessages(path) {
  for await (const event of captureEvents(path)) if (event.role !== 'tool_pair') yield event;
}
