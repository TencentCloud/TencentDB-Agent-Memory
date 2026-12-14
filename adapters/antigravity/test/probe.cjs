// Use only in a disposable workspace with a new synthetic test conversation.
// AGY_PROBE_DIR must be outside version control. Raw files contain local paths and prompts.
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.AGY_PROBE_DIR;
if (dir) {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(dir, 'events.ndjson'), JSON.stringify(event) + '\n', { mode: 0o600 });
  if (event.hookEventName === 'Stop' && event.transcriptPath && fs.existsSync(event.transcriptPath)) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(event.conversationId)) {
      throw new Error('invalid sample conversation ID');
    }
    const snapshots = path.join(dir, 'snapshots', event.conversationId);
    fs.mkdirSync(snapshots, { recursive: true, mode: 0o700 });
    fs.copyFileSync(event.transcriptPath, path.join(snapshots, 'transcript_full.jsonl'));
  }
}
process.stdout.write('{}');
