import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { captureEvents, transcriptMessages } from '../src/transcript.mjs';
import { sandbox } from './panel-fixture.mjs';

const model = { status: 'DONE', source: 'MODEL' };
function transcriptLog(t) {
  const path = join(sandbox(t), 'transcript.jsonl');
  async function parse(rows, tail = '', read = captureEvents) {
    await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n' + tail);
    return Array.fromAsync(read(path));
  }
  return { path, parse };
}

test('preserves distinct inputs, ignores system rows and partial tails, splits Unicode safely', async (t) => {
  const { parse } = transcriptLog(t);
  const text = '🗻'.repeat(4097);
  const user = {
    source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', step_index: 0,
    content: '<USER_REQUEST>\n' + text + '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>',
  };
  const events = await parse([user, { ...user, source: 'SYSTEM' }, { ...user, step_index: 2 }], '{"type":', transcriptMessages);
  assert.deepEqual(events.map(e => [e.step, e.fragment]), [[0, 0], [0, 1], [2, 0], [2, 1]]);
  assert.equal(events[0].content.length, 8192);
  assert.equal(events[0].content + events[1].content, text);
});

const repeatedReply = 'glacier blue\nhexagon';
for (const [sample, expected] of [
  ['desktop', [[8, 'user', '请只回复 AGY_DESKTOP_OK_7319'], [9, 'assistant', 'AGY_DESKTOP_OK_7319']]],
  ['agy-1.5.28', [
    [0, 'user', /^TDAM_CANCEL_SAMPLE/], [1, 'user', /^TDAM_RESUME_SAMPLE/],
    [7, 'assistant', /glacier blue.*hexagon/s],
  ]],
  ['desktop-stop', [
    [0, 'user', /^分别读取/], [4, 'assistant', repeatedReply],
    [5, 'user', /^For the Stop snapshot test/], [9, 'assistant', repeatedReply],
  ]],
]) {
  test(sample + ' preserves visible turns and excludes system, tool and metadata content', async () => {
    const path = new URL('./fixtures/' + sample + '/transcript.jsonl', import.meta.url);
    const events = await Array.fromAsync(transcriptMessages(path));
    assert.equal(events.length, expected.length);
    for (const [i, [step, role, content]] of expected.entries()) {
      const event = events[i];
      assert.deepEqual(event, { step, fragment: 0, role, content: event.content });
      assert.doesNotMatch(event.content, /\[redacted\]|<ADDITIONAL_METADATA>/);
      if (content instanceof RegExp) assert.match(event.content, content);
      else assert.equal(event.content, content);
    }
  });
}

test('pair results by call ID across system and approval steps, never by mixed or ambiguous IDs', async (t) => {
  const { parse } = transcriptLog(t);
  const calls = ['a', 'b'].map((id) => ({ name: 'read_file', id, args: 'read-' + id }));
  const request = { ...model, type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: calls };
  const result = (step_index, id) => ({
    ...model, type: 'GENERIC', step_index, tool_call_id: id, content: 'file-' + id,
  });
  const system = { status: 'DONE', source: 'SYSTEM', type: 'SYSTEM_MESSAGE', step_index: 2, content: 'hidden' };
  const forward = await parse([request, result(2, 'a'), result(3, 'b')]);
  assert.deepEqual(forward.map(e => [e.step, e.fragment, e.content, e.result]), [
    [1, 0, 'read-a', 'file-a'], [1, 1, 'read-b', 'file-b'],
  ]);
  const approval = { ...system, type: 'APPROVAL', step_index: 4 };
  assert.deepEqual(await parse([request, system, result(3, 'b'), approval, result(5, 'a')]), forward);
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
  const { path, parse } = transcriptLog(t);
  const names = ['run_command', 'unknown_tool', 'edit_file', 'write_file', 'grep_search', 'read_file'];
  const calls = names.map((name, i) => ({ name, id: 'id-' + i, args: { i } }));
  const request = { ...model, type: 'PLANNER_RESPONSE', step_index: 0, tool_calls: calls };
  const results = calls.map(({ id, name }, i) => ({
    ...model, type: 'GENERIC', step_index: calls.length - i, tool_call_id: id, tool_name: name,
    content: 'output-' + i,
  })).reverse();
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
