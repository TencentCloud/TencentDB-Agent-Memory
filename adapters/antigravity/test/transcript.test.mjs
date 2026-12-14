import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transcriptMessages } from '../src/transcript.mjs';

test('preserves distinct inputs, ignores system rows and partial tails, splits Unicode safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-parser-'));
  try {
    const text = '🗻'.repeat(4097);
    const user = {
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      step_index: 0,
      content:
        '<USER_REQUEST>\n' + text + '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>',
    };
    const rows = [user, { ...user, source: 'SYSTEM' }, { ...user, step_index: 2 }];
    const path = join(dir, 'transcript_full.jsonl');
    await writeFile(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n{"type":');
    const events = await Array.fromAsync(transcriptMessages(path));
    assert.deepEqual(
      events.map((e) => [e.step, e.fragment]),
      [
        [0, 0],
        [0, 1],
        [2, 0],
        [2, 1],
      ],
    );
    assert.equal(events[0].content.length, 8192);
    assert.equal(events[0].content + events[1].content, text);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('reads the desktop user and visible assistant reply as distinct roles', async () => {
  const path = new URL('./fixtures/desktop/transcript.jsonl', import.meta.url);
  assert.deepEqual(await Array.fromAsync(transcriptMessages(path)), [
    { step: 8, fragment: 0, role: 'user', content: '请只回复 AGY_DESKTOP_OK_7319' },
    { step: 9, fragment: 0, role: 'assistant', content: 'AGY_DESKTOP_OK_7319' },
  ]);
});

test('archives cancelled input and resumed answer without model thinking or either tool result', async () => {
  const path = new URL('./fixtures/agy-1.5.28/transcript.jsonl', import.meta.url);
  const events = await Array.fromAsync(transcriptMessages(path));
  assert.deepEqual(
    events.map((e) => [e.step, e.role]),
    [
      [0, 'user'],
      [1, 'user'],
      [7, 'assistant'],
    ],
  );
  assert.match(events[0].content, /^TDAM_CANCEL_SAMPLE/);
  assert.match(events[1].content, /^TDAM_RESUME_SAMPLE/);
  assert.match(events[2].content, /glacier blue/);
  assert.match(events[2].content, /hexagon/);
  assert.ok(events.every((e) => !e.content.includes('[redacted]')));
});

test('resumed desktop Stop keeps the two identical replies at distinct positions', async () => {
  const events = await Array.fromAsync(
    transcriptMessages(new URL('./fixtures/desktop-stop/transcript.jsonl', import.meta.url)),
  );
  assert.deepEqual(
    events.map((e) => [e.step, e.fragment, e.role]),
    [
      [0, 0, 'user'],
      [4, 0, 'assistant'],
      [5, 0, 'user'],
      [9, 0, 'assistant'],
    ],
  );
  assert.equal(events[1].content, events[3].content);
});

test('pair results by call ID across system and approval steps, never by mixed or ambiguous IDs', async (t) => {
  const { captureEvents } = await import('../src/transcript.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'agy-tool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'tools.jsonl');
  const model = { status: 'DONE', source: 'MODEL' };
  const calls = ['a', 'b'].map((id) => ({ name: 'read_file', id, args: 'read-' + id }));
  const request = { ...model, type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: calls };
  const result = (i, id) => ({
    ...model,
    type: 'GENERIC',
    step_index: i,
    tool_call_id: id,
    content: 'file-' + id,
  });
  const system = {
    status: 'DONE',
    source: 'SYSTEM',
    type: 'SYSTEM_MESSAGE',
    step_index: 2,
    content: 'hidden',
  };
  async function parse(rows) {
    await writeFile(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    return Array.fromAsync(captureEvents(path));
  }
  const forward = await parse([request, result(2, 'a'), result(3, 'b')]);
  assert.deepEqual(
    forward.map((e) => [e.step, e.fragment, e.content, e.result]),
    [
      [1, 0, 'read-a', 'file-a'],
      [1, 1, 'read-b', 'file-b'],
    ],
  );
  assert.deepEqual(
    await parse([
      request,
      system,
      result(3, 'b'),
      { ...system, type: 'APPROVAL', step_index: 4 },
      result(5, 'a'),
    ]),
    forward,
  );
  const legacy = { ...request, tool_calls: [{ name: 'read_file' }] };
  assert.equal((await parse([legacy, system, result(3, undefined)]))[0].result, 'file-undefined');
  for (const rows of [
    [request, result(2, 'a'), result(3, 'a')],
    [request, result(2, undefined), result(3, 'b')],
    [request, result(2, 'c'), result(3, 'b')],
    [{ ...request, tool_calls: [calls[0], calls[0]] }, result(2, 'a'), result(3, 'a')],
    [legacy, system, result(4, undefined)],
  ])
    assert.deepEqual(await parse(rows), []);
});

test('Skill keeps coding tool pairs by ID and excludes unlisted tools and mismatched results', async (t) => {
  const { captureEvents } = await import('../src/transcript.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'agy-code-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'tools.jsonl');
  const model = { status: 'DONE', source: 'MODEL' };
  const names = ['run_command', 'unknown_tool', 'edit_file', 'write_file', 'grep_search', 'read_file'];
  const calls = names.map((name, i) => ({ name, id: 'id-' + i, args: { i } }));
  const request = { ...model, type: 'PLANNER_RESPONSE', step_index: 0, tool_calls: calls };
  const results = calls.map(({ id, name }, i) => ({
    ...model, type: 'GENERIC', step_index: calls.length - i, tool_call_id: id, tool_name: name,
    content: 'output-' + i,
  })).reverse();
  async function parse(rows) {
    await writeFile(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    return Array.fromAsync(captureEvents(path));
  }
  const events = await parse([request, ...results]);
  assert.deepEqual(events, [0, 2, 3, 4, 5].map((i) => ({
    role: 'tool_pair', tool_name: names[i], step: 0, fragment: i,
    content: JSON.stringify({ i }), result: 'output-' + i,
  })));
  assert.deepEqual(await Array.fromAsync(transcriptMessages(path)), []);
  assert.deepEqual(await parse([request, { ...results[0], tool_name: 'edit_file' }, ...results.slice(1)]), []);
  const mixed = { ...request, tool_calls: [{ name: 'run_command' }, { name: 'edit_file' }] };
  const unnamed = [1, 2].map((step_index) => ({ ...model, type: 'GENERIC', step_index, content: 'done' }));
  assert.deepEqual(await parse([mixed, ...unnamed]), []);
  assert.deepEqual(await parse([{ ...request, tool_calls: [{ name: 'write_file' }] },
    { ...model, type: 'GENERIC', step_index: 1 }]), []);
  for (const name of names) {
    const events = await parse([
      { ...request, tool_calls: [{ name, args: name }] },
      { ...model, type: 'GENERIC', step_index: 1, content: 'done' },
    ]);
    assert.deepEqual(events.map((e) => e.tool_name), name === 'unknown_tool' ? [] : [name]);
  }
});
