const quote = /^ {0,3}> ?/;
const listItem = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?: {1,4}(?! )| |$)/;

/** 引用需要逐行匹配 >，列表项则按项目符号和空格的总宽度匹配后续缩进。 */
function stripContainers(line: string, prefixes: string[], inFence: boolean) {
  // Tab 对齐到下一个 4 列制表位，项目符号后的 Tab 和下一行开头的 Tab 宽度不同。
  let extra = 0;
  let text = line.replace(/\t/g, (_, offset: number) => {
    const width = 4 - ((offset + extra) % 4);
    extra += width - 1;
    return " ".repeat(width);
  });
  let depth = 0;
  for (const prefix of prefixes) {
    if (prefix === ">") {
      const marker = quote.exec(text);
      if (!marker) break;
      text = text.slice(marker[0].length);
    } else {
      if (!text.startsWith(prefix) && text.trim()) break;
      text = text.slice(prefix.length);
    }
    depth++;
  }

  const exited = depth < prefixes.length;
  prefixes.length = depth;
  // 围栏内的 > 或列表符号是示例内容，不能开启新的容器。
  if (!inFence || exited) {
    let match;
    while ((match = quote.exec(text) ?? listItem.exec(text))) {
      const prefix = match[0];
      prefixes.push(prefix.includes(">") ? ">" : " ".repeat(prefix.length));
      text = text.slice(prefix.length);
    }
  }
  return { text, exited };
}

/**
 * 建图和删页都要跳过围栏代码块，避免把 TOML 的 [[servers]] 等示例当成链接。
 * 只在识别围栏时剥离列表和引用前缀，输出始终按原文切片，保留缩进与换行。
 */
export function* splitCodeFences(content: string) {
  if (!content.includes("```") && !content.includes("~~~")) {
    yield { text: content, code: false };
    return;
  }

  const prefixes: string[] = [];
  let start = 0;
  let fence = "";
  for (const line of content.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)) {
    const { text, exited } = stripContainers(line[1], prefixes, !!fence);
    if (fence && exited) {
      // 未闭合的围栏只延续到所在列表项或引用的末尾。
      yield { text: content.slice(start, line.index), code: true };
      start = line.index;
      fence = "";
    }

    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (!match) continue;
    const [, marker, rest] = match;
    if (!fence) {
      if (marker[0] === "`" && rest.includes("`")) continue;
      yield { text: content.slice(start, line.index), code: false };
      fence = marker;
      start = line.index;
    } else if (marker.startsWith(fence) && /^[ \t]*$/.test(rest)) {
      // 闭合围栏必须同字符且至少与起始围栏等长。
      const end = line.index + line[1].length;
      yield { text: content.slice(start, end), code: true };
      fence = "";
      start = end;
    }
  }
  yield { text: content.slice(start), code: !!fence };
}
