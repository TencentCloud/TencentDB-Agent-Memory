/**
 * SSE frame helpers shared by the pipeline runners.
 */

/**
 * Value of an SSE `data` field, or undefined when the line is not one.
 *
 * The space after the colon is optional framing per the SSE spec, so matching
 * only `"data: "` would skip conforming frames from upstreams that omit it.
 */
export function sseDataValue(line: string): string | undefined {
  if (!line.startsWith("data:")) return undefined;
  const value = line.slice(5);
  return value.startsWith(" ") ? value.slice(1) : value;
}

/**
 * Data of one SSE frame: every `data` line joined with `\n`, as the spec
 * requires. Undefined when the frame has no `data` line.
 */
export function sseFrameData(lines: readonly string[]): string | undefined {
  const values = lines.map(sseDataValue).filter((v): v is string => v !== undefined);
  return values.length > 0 ? values.join("\n") : undefined;
}

/**
 * Replace all `data` lines of a frame with a single one, at the position of
 * the first. Other fields (`event`, `id`, comments) are kept as they are.
 */
export function replaceSseFrameData(lines: readonly string[], data: string): string[] {
  const first = lines.findIndex((l) => sseDataValue(l) !== undefined);
  return lines.flatMap((l, i) => {
    if (i === first) return [`data: ${data}`];
    return sseDataValue(l) === undefined ? [l] : [];
  });
}
