/**
 * SSE frame helpers: the one place that parses and rebuilds `data` fields.
 *
 * Used by the pipeline runners (thinking fix, usage parsing) and by the CFQ
 * settle collector and stripper, so an SSE edge-case fix lands in one place.
 */

/**
 * Value of an SSE `data` field, or null when the line is not one.
 *
 * The space after the colon is optional framing per the SSE spec, so only one
 * leading space is removed and `data:{...}` is accepted as well as `data: {...}`.
 */
export function sseDataValue(line: string): string | null {
  if (!line.startsWith("data:")) return null;
  return line.slice(line.startsWith("data: ") ? 6 : 5);
}

/** Lines of one SSE event block, accepting both `\n` and `\r\n` line ends. */
export function splitSseLines(block: string): string[] {
  return block.split(/\r?\n/);
}

/**
 * Data of one SSE frame: every `data` line joined with `\n`, as the spec
 * requires. Null when the frame has no `data` line.
 */
export function sseFrameData(lines: readonly string[]): string | null {
  let values: string[] | null = null;
  for (const line of lines) {
    const value = sseDataValue(line);
    if (value !== null) (values ??= []).push(value);
  }
  return values ? values.join("\n") : null;
}

/** `sseFrameData` for an event block that has not been split into lines yet. */
export function joinSseData(block: string): string | null {
  return sseFrameData(splitSseLines(block));
}

/**
 * Replace all `data` lines of a frame with a single one, at the position of
 * the first. Other fields (`event`, `id`, comments) are kept as they are.
 */
export function replaceSseFrameData(lines: readonly string[], data: string): string[] {
  const first = lines.findIndex((l) => sseDataValue(l) !== null);
  return lines.flatMap((l, i) => {
    if (i === first) return [`data: ${data}`];
    return sseDataValue(l) === null ? [l] : [];
  });
}
