import { z } from "zod";
import type { L1RecordRow } from "./types.js";

const utcDateTime = z.iso.datetime();
const utcSeconds = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/;

function splitUtcTime(value: string) {
  const parts = utcSeconds.exec(value);
  if (!parts) return undefined;
  const [, second, digits = ""] = parts;
  // 去掉尾零后可直接按文本比较任意精度的小数。整秒取空串，保留前导零。
  let end = digits.length;
  while (end > 0 && digits[end - 1] === "0") end--;
  return { second, fraction: digits.slice(0, end) };
}

/** 仅识别含秒的 UTC 边界，count 允许的其他字符串仍按原文比较。 */
export function parseL1TimeBoundary(value: string) {
  return utcDateTime.safeParse(value).success ? splitUtcTime(value) : undefined;
}

/** 仅同秒且双方均为 UTC Z 格式时修正小数。带偏移、含 NUL 等旧值仍按原文比较。 */
export function l1TimeFilter(operator: ">=" | "<=", bound: string) {
  const utc = parseL1TimeBoundary(bound);
  const matches = (a: string, b: string) => operator === ">=" ? a >= b : a <= b;
  return ({ updated_time }: L1RecordRow) => {
    if (utc && typeof updated_time === "string" && updated_time.startsWith(utc.second)) {
      const row = splitUtcTime(updated_time);
      if (row) return matches(row.fraction, utc.fraction);
    }
    return matches(updated_time, bound);
  };
}
