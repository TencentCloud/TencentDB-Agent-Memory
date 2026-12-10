import { createReadStream } from 'node:fs';

// CLI 1.5.25 writes a newline after each complete record. A partial tail
// belongs to the next Stop. Unknown step types carry no archival authority.
export async function* userMessages(path) {
  let tail = '';
  for await (const chunk of createReadStream(path, { encoding: 'utf8' })) {
    const lines = (tail + chunk).split('\n');
    tail = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { throw new Error('invalid transcript JSON record'); }
      if (row.type !== 'USER_INPUT' || row.status !== 'DONE' || row.source !== 'USER_EXPLICIT') continue;
      if (!Number.isSafeInteger(row.step_index) || row.step_index < 0) throw new Error('invalid step index');
      if (typeof row.content !== 'string') throw new Error('invalid user input');
      const match = /^<USER_REQUEST>\r?\n([\s\S]*)\r?\n<\/USER_REQUEST>(?:\r?\n<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>|\s*$)/u.exec(row.content);
      if (!match) throw new Error('unknown user input framing');
      const chars = [...match[1]];
      // 4096 Unicode code points fit the gateway's 8192 UTF-16 unit limit.
      for (let i = 0; i < chars.length; i += 4096) {
        yield { step: row.step_index, fragment: i / 4096, role: 'user', content: chars.slice(i, i + 4096).join('') };
      }
    }
  }
}
