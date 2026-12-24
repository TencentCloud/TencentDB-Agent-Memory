/**
 * 建图和删页都要跳过围栏代码块，避免把 TOML 的 [[servers]] 等示例当成链接。
 * 按原文切片，保留围栏、缩进和换行；未闭合的围栏一直延续到文末。
 */
export function* splitCodeFences(content: string) {
  let start = 0;
  let fence = "";
  for (const line of content.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gm)) {
    const [, marker, rest] = line;
    if (!fence) {
      if (marker[0] === "`" && rest.includes("`")) continue;
      yield { text: content.slice(start, line.index), code: false };
      fence = marker;
      start = line.index;
    } else if (marker.startsWith(fence) && /^[ \t]*$/.test(rest)) {
      // 闭合围栏必须同字符且至少与起始围栏等长。
      const end = line.index + line[0].length;
      yield { text: content.slice(start, end), code: true };
      fence = "";
      start = end;
    }
  }
  yield { text: content.slice(start), code: !!fence };
}
