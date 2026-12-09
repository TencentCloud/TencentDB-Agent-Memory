/**
 * llm-config-yaml.ts — 网关 LLM 配置的 YAML 文本读写工具。
 *
 * 设计取舍：
 * - tdai-gateway.yaml 含大量注释与官方默认值，使用通用 YAML 序列化会丢失
 *   注释并重排结构。本模块只做「定位并替换 llm 段内 5 个标量字段」的文本级
 *   精确改写，其余内容（含注释、其他段）原样保留。
 * - 字段缺失时按模板插入；值为空串时不写入（让 env / core 默认值生效）。
 * - 单一事实源就是 tdai-gateway.yaml 本身，不引入任何旁路 JSON 配置。
 */

/** 网关 LLM 配置字段（与 core StandaloneLLMConfig 对齐的面板可编辑子集）。 */
export interface GatewayLlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  timeoutMs: number;
}

const MASK_PREFIX_LEN = 4;
const MASK_SUFFIX_LEN = 4;

/** apiKey 掩码：保留首尾各 4 位，避免明文回显到浏览器。 */
export function maskApiKey(apiKey: string): string {
  if (!apiKey) return '';
  if (apiKey.length <= MASK_PREFIX_LEN + MASK_SUFFIX_LEN) return '****';
  return `${apiKey.slice(0, MASK_PREFIX_LEN)}****${apiKey.slice(-MASK_SUFFIX_LEN)}`;
}

/** 取消掩码：含 **** 视为沿用原值，返回 null 让调用方保留旧 apiKey。 */
export function unmaskApiKey(value: string): string | null {
  return value.includes('****') ? null : value;
}

/** 解析 yaml 标量：先剥离行内注释，再去成对引号，返回原始值。 */
function parseScalar(raw: string): string {
  let value = raw.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const end = value.lastIndexOf(quote);
    if (end > 0) return value.slice(1, end);
  }
  const comment = value.indexOf(' #');
  if (comment >= 0) value = value.slice(0, comment);
  return value.trim();
}

/** 格式化写入值：字符串一律加双引号并转义内部引号。 */
function quote(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

/** 在 llm 段内读一个字段的原始字符串值；不存在返回 null。 */
function readField(lines: string[], field: string): string | null {
  const pattern = new RegExp(`^  ${field}:\\s*(.*)$`);
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match) return parseScalar(match[1] ?? '');
  }
  return null;
}

/** 定位 llm 段的起止行（到下一个顶级 key 或文件末尾）。 */
function locateLlmBlock(lines: string[]): { start: number; end: number } | null {
  const start = lines.findIndex((line) => /^llm:\s*$/.test(line));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.length > 0 && !/^\s/.test(line)) {
      end = i;
      break;
    }
  }
  return { start, end };
}

/** 从 yaml 文本解析 llm 段；字段缺失时用 core 默认值。 */
export function parseLlmConfig(yaml: string): GatewayLlmConfig {
  const lines = yaml.split('\n');
  const block = locateLlmBlock(lines);
  const num = (field: string, fallback: number): number => {
    const raw = block ? readField(lines.slice(block.start, block.end), field) : null;
    const value = raw === null ? NaN : Number(raw);
    return Number.isFinite(value) ? value : fallback;
  };
  return {
    baseUrl: fieldOr(lines, block, 'baseUrl', 'https://api.openai.com/v1'),
    apiKey: fieldOr(lines, block, 'apiKey', ''),
    model: fieldOr(lines, block, 'model', 'gpt-4o'),
    maxTokens: num('maxTokens', 4096),
    timeoutMs: num('timeoutMs', 120000),
  };
}

function fieldOr(
  lines: string[],
  block: { start: number; end: number } | null,
  field: string,
  fallback: string,
): string {
  if (!block) return fallback;
  const value = readField(lines.slice(block.start, block.end), field);
  return value === null || value === '' ? fallback : value;
}

/** 把 5 个字段写入 llm 段，返回改写后的完整 yaml 文本。 */
export function renderLlmConfig(yaml: string, config: GatewayLlmConfig): string {
  const lines = yaml.split('\n');
  let block = locateLlmBlock(lines);
  if (!block) {
    lines.push('', 'llm:');
    block = locateLlmBlock(lines);
  }
  const fields: Array<[string, string]> = [
    ['baseUrl', quote(config.baseUrl)],
    ['apiKey', quote(config.apiKey)],
    ['model', quote(config.model)],
    ['maxTokens', String(config.maxTokens)],
    ['timeoutMs', String(config.timeoutMs)],
  ];
  // push('llm:') 后 locate 必然命中，此处兜底防御性处理。
  const finalBlock = block ?? { start: lines.length - 1, end: lines.length };
  const updated = upsertFields(lines.slice(finalBlock.start, finalBlock.end), fields);
  return [...lines.slice(0, finalBlock.start), ...updated, ...lines.slice(finalBlock.end)].join('\n');
}

/** 在段内逐字段替换或追加，保留其余行（含注释）不变。 */
function upsertFields(blockLines: string[], fields: Array<[string, string]>): string[] {
  let result = [...blockLines];
  for (const [field, value] of fields) {
    const pattern = new RegExp(`^(\\s{2})${field}:\\s*(.*)$`);
    const index = result.findIndex((line) => pattern.test(line));
    const replacement = `  ${field}: ${value}`;
    if (index >= 0) result[index] = replacement;
    else result = insertField(result, replacement);
  }
  return result;
}

/** 字段缺失时插入到 llm: 段的注释之后，保留所有原有行（含注释）。 */
function insertField(blockLines: string[], replacement: string): string[] {
  let insertAt = 1;
  while (insertAt < blockLines.length && /^\s*(#|$)/.test(blockLines[insertAt] ?? '')) insertAt += 1;
  return [...blockLines.slice(0, insertAt), replacement, ...blockLines.slice(insertAt)];
}
