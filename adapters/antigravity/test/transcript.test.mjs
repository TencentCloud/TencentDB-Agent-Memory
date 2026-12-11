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
    const user = { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', step_index: 0,
      content: '<USER_REQUEST>\n' + text + '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>' };
    const rows = [user, { ...user, source: 'SYSTEM' }, { ...user, step_index: 2 }];
    const path = join(dir, 'transcript_full.jsonl');
    await writeFile(path, rows.map(r => JSON.stringify(r)).join('\n') + '\n{"type":');
    const events = await Array.fromAsync(transcriptMessages(path));
    assert.deepEqual(events.map(e => [e.step, e.fragment]), [[0, 0], [0, 1], [2, 0], [2, 1]]);
    assert.equal(events[0].content.length, 8192);
    assert.equal(events[0].content + events[1].content, text);
  } finally { await rm(dir, { recursive: true, force: true }); }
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
  assert.deepEqual(events.map(e => [e.step, e.role]), [[0, 'user'], [1, 'user'], [7, 'assistant']]);
  assert.match(events[0].content, /^TDAM_CANCEL_SAMPLE/);
  assert.match(events[1].content, /^TDAM_RESUME_SAMPLE/);
  assert.match(events[2].content, /glacier blue/);
  assert.match(events[2].content, /hexagon/);
  assert.ok(events.every(e => !e.content.includes('[redacted]')));
});

test('resumed desktop Stop keeps the two identical replies at distinct positions', async () => {
  const events = await Array.fromAsync(transcriptMessages(new URL('./fixtures/desktop-stop/transcript.jsonl', import.meta.url)));
  assert.deepEqual(events.map(e => [e.step, e.fragment, e.role]), [
    [0, 0, 'user'], [4, 0, 'assistant'], [5, 0, 'user'], [9, 0, 'assistant'],
  ]);
  assert.equal(events[1].content, events[3].content);
});
