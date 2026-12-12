import { z } from "zod";
import type { L1RecordRow } from "./types.js";

const utcDateTime = z.iso.datetime();

// 去掉尾零后可直接按文本比较任意精度的小数。整秒取空串，保留前导零。
function fractionKey(timestamp: string): string {
  const digits = timestamp.slice(20, -1);
  let end = digits.length;
  while (end > 0 && digits[end - 1] === "0") end--;
  return digits.slice(0, end);
}

/** 仅识别含秒的 UTC 边界，count 允许的其他字符串仍按原文比较。 */
export function parseL1TimeBoundary(value: string) {
  if (value[16] !== ":" || !utcDateTime.safeParse(value).success) return undefined;
  return { second: value.slice(0, 19), fraction: fractionKey(value) };
}

/** 无分页能力的存储沿用与 SQLite 相同的边界秒比较规则。 */
export function l1TimeFilter(operator: ">=" | "<=", bound: string) {
  const utc = parseL1TimeBoundary(bound);
  const matches = (a: string, b: string) => operator === ">=" ? a >= b : a <= b;
  return ({ updated_time }: L1RecordRow) => {
    if (utc && typeof updated_time === "string" && updated_time.startsWith(utc.second)
      && /^(?:\.[0-9]+)?Z$/.test(updated_time.slice(19))) {
      return matches(fractionKey(updated_time), utc.fraction);
    }
    return matches(updated_time, bound);
  };
}
