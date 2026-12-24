/**
 * CodeBuddy Session Init — Extractor.
 *
 * 解析用户从 `ask_followup_question` form 的回复。
 *
 * ── 为什么看上去像在解析 XML，但跨 team 多轮 form 也能用 ──
 *
 * 当前只解析 `<question_answer>` XML（CodeBuddy 旧格式）。
 * 实测中 CodeBuddy 实际回写格式是 `role: "tool"` 消息中的 `multi_question_result` JSON
 * （详见 cleaner.ts 头部注释中的抓包格式），但 extractor 的 substring 兜底匹配
 * 能在无关 user 消息文本中"碰巧"匹配到 team/agent/task 名，使得 session init 侥幸成功。
 * 这是 fragile 依赖，不是精确解析。如需可靠提取，需增加 JSON 解析路径。
 *
 * 不含任何 Claude Code 逻辑（不解析 JSON tool_result）。
 */

import type { SessionInitData, TeamOption } from "../types.js";
import { SKIP_LABEL, PATH_SEP, ASSET_CONFIRM_YES, ASSET_CONFIRM_NO } from "./form.js";

// ── Markers ────────────────────────────────────────────────────────────────────

// SKIP_RE（`/跳过|不关联|skip/i` 自由文本正则）已于 2026-09-21 删除：它历史
// 上作为"用户自由文本回复 → BYPASS"的兜底路径，但 team/agent/task 阶段的
// form 现在**不再提供主动跳过按钮**（唯一入口是 asset_confirm 的
// ASSET_CONFIRM_NO），这条兜底既无正当业务场景又会误伤 —— WB / opencode /
// dsh 客户端把 form 问题原文（含"若选择跳过..."提示语）+ 用户答案一起
// replay 回来时，正则会命中问题原文里的"跳过"字样 → 整个 session 被误 bypass、
// 客户端看不到 agent 选择表单。删除后契约变成：extractor 只识别 SKIP_LABEL
// 精确文本；匹配失败一律 return null → 上层 attemptCount ≥ maxRetries 兜底。
export const BYPASS_MARKER = "__bypass__" as const;

const CB_SKIP_HINT =
  "（请选择最匹配的选项，当前暂不支持自定义输入。若选择跳过，本次 Session 将不注入团队资产）";

const DECLINED_RECEIPT_RE =
  /The user chose not to answer these questions|No one is available to answer questions|The user says they have already given enough answers|The user declined this tool use|User declined to answer questions/i;

/**
 * 解析 CodeBuddy 5.1.0 `AskUserQuestion` 文本回执：` · <question> → <answer>`（或 ` -> `）。
 * 优先按 `CB_SKIP_HINT` 切分，避免 Team 名或答案（如 `"更多 →"`）含 `→` 时误切。
 */
export function extractBulletQaAnswer(content: string): string | null {
  const answers: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const m = line.match(/^\s*[·•]\s+(.+)$/);
    if (!m) continue;
    const body = m[1].trim();
    const hintIdx = body.indexOf(CB_SKIP_HINT);
    const tail = hintIdx !== -1 ? body.slice(hintIdx + CB_SKIP_HINT.length) : null;
    const sep = tail?.match(/^\s*(?:→|->)\s+(.+)$/) ?? body.match(/^.+?\s+(?:→|->)\s+(.+)$/);
    if (sep?.[1]?.trim()) answers.push(sep[1].trim());
  }
  return answers.length > 0 ? answers.join(" | ") : null;
}

/**
 * 解析旧版 CodeBuddy `multi_question_result` 及 `{ answers }` JSON 回执，
 * 仅提取用户实际答案，避免对含全量 `questions[].options` 的整段 JSON 做子串匹配。
 *
 * 返回值：
 *   - 非空 string：提取到的真实答案
 *   - `""`：确认为已知 JSON 提问回执，但未含有效答案（调用方应视为未识别 return null）
 *   - `null`：非已知 JSON 封包，继续走其他格式解析
 */
function parseJsonQuestionEnvelope(content: string): Record<string, unknown> | null {
  const trimmed = content.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  const envelope = (
    root.result && typeof root.result === "object" && !Array.isArray(root.result)
      ? root.result
      : root
  ) as Record<string, unknown>;
  const isKnownEnvelope =
    envelope.type === "multi_question_result" ||
    (envelope.answers !== undefined && typeof envelope.answers === "object" && envelope.answers !== null);
  return isKnownEnvelope ? envelope : null;
}

export function isJsonQuestionEnvelope(content: string): boolean {
  return parseJsonQuestionEnvelope(content) !== null;
}

function extractJsonAnswer(content: string, preferredIds?: string[], strictKey = false): string | null {
  const envelope = parseJsonQuestionEnvelope(content);
  if (!envelope) return null;

  const readVal = (v: unknown): string | null => {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (Array.isArray(v)) {
      const hit = v.find((x) => typeof x === "string" && x.trim());
      if (typeof hit === "string") return hit.trim();
    }
    return null;
  };

  if (envelope.answers && typeof envelope.answers === "object" && !Array.isArray(envelope.answers)) {
    const map = envelope.answers as Record<string, unknown>;
    if (preferredIds) {
      for (const id of preferredIds) {
        const hit = readVal(map[id]);
        if (hit) return hit;
      }
    }
    const enforceStrictKey = strictKey && envelope.type === "multi_question_result";
    if (!enforceStrictKey) {
      for (const [k, v] of Object.entries(map)) {
        if (k.startsWith("_")) continue;
        const hit = readVal(v);
        if (hit) return hit;
      }
    }
  }

  if (Array.isArray(envelope.questions)) {
    for (const q of envelope.questions) {
      if (!q || typeof q !== "object") continue;
      const qo = q as Record<string, unknown>;
      const qid = typeof qo.id === "string" ? qo.id.trim().toLowerCase() : "";
      if (preferredIds && (qid ? !preferredIds.includes(qid) : strictKey)) {
        continue;
      }
      const hit = readVal(qo.answer ?? qo.answers ?? qo.selected ?? qo.selectedOption ?? qo.value);
      if (hit) return hit;
    }
  }

  return "";
}

// ── opencode tool-result 剥壳 ───────────────────────────────────────────────
//
// opencode CLI 的原生 `question` tool 收到用户选择后，把答案以纯文本形式回给
// model 作为 tool-result，格式为：
//   User has answered your questions: "问题描述..."="用户答案"[, "问题2"="答案2"]
//
// 剥壳保留意义：把 answer 段抠出来做后续精确匹配（SKIP_LABEL / team-name /
// short-id 等），不再被问题描述文本干扰。非 opencode 场景（CB XML / codex
// 裸文本 / wb 直接 answer）不含此包裹层，helper 返回 null，走原始 content。
//
// asset_confirm 场景不用这个 helper，因为 extractAssetConfirm 是"先找肯定
// 标记再找否定标记"的白名单式匹配，问题描述里的"跳过"字样天然无害。
//
// 匹配 `="value"` 中的 value——注意 value 里可能出现被 opencode 转义过的
// 内层引号，实测（2026-08-19）opencode 客户端遇到内层引号会输出转义后的
// `\"` 或直接透传全角引号 `"`，为最大兼容用 `[^"]*` 简易匹配即可（覆盖
// 我们 form.ts 里所有 label——纯 label 文本没有裸英文引号）。
function extractOpencodeAnswers(content: string): string | null {
  if (!content.includes("User has answered your questions:")) return null;
  const answers: string[] = [];
  const re = /"[^"]*"="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    if (m[1]) answers.push(m[1]);
  }
  return answers.length > 0 ? answers.join(" | ") : null;
}

/**
 * 从用户答复中提取 asset_confirm 选择。
 * 返回 true=是（关联资产），false=否（bypass），null=未识别。
 *
 * ── 剥答案 + 精确匹配 + 安全阀 (2026-09-22 fix, 对齐 CC extractAssetConfirm) ──
 *
 * 老实现直接对整段 content 跑 `/是.*关联|关联.*是/i` 等宽松正则,会命中 form
 * 问题原文里的 "是否要**关联**团队资产" (WB / opencode replay 把 form 问题原文
 * 与用户答案粘一起送回来) —— 用户选"否，本次不关联"也被误判为 YES → 继续弹
 * team form,而非走 bypass。
 *
 * 修法与 CC (session/claude-code/extractor.ts:extractAssetConfirm) 完全对齐:
 *   1. 先剥出真实 answer 段 (XML → opencode → naked eq → content 兜底);
 *   2. 精确匹配 ASSET_CONFIRM_YES / ASSET_CONFIRM_NO 完整字符串;
 *   3. 长度 ≤ 80 字符的短 answer 才允许锚点式宽松正则 (自由文本 "是/y/否/n" 兜底);
 *   4. 宽松正则用 `^(?:是|确认)[，,\s]` 锚点必须开头, 避免命中 "是否/不是" 等。
 */
export function extractAssetConfirm(content: string): boolean | null {
  if (DECLINED_RECEIPT_RE.test(content)) return false;

  // 1. XML parsing (CB 老客户端 <question_answer>)
  const xml = parseQuestionAnswerXml(content);
  let answer = xml?.teamAnswer ?? xml?.agentAnswer ?? xml?.taskAnswer ?? null;

  // 1.5 CodeBuddy 5.1.0 AskUserQuestion 文本问答回执 (` · Q → A`)
  if (!answer) {
    answer = extractBulletQaAnswer(content);
  }

  // 1.6 旧版 CodeBuddy `multi_question_result` / `{ answers }` JSON 回执：
  // 优先取 result.answers，避免含全量 options 的整段 JSON 落入下方 includes(ASSET_CONFIRM_YES) 误判。
  if (!answer) {
    const jsonAns = extractJsonAnswer(content, ["asset_confirm"], true);
    if (jsonAns === "") return null;
    if (jsonAns !== null) answer = jsonAns;
  }

  // 2. opencode tool-result 剥壳 (User has answered your questions: "Q"="A")
  if (!answer) {
    const oc = extractOpencodeAnswers(content);
    if (oc !== null) answer = oc;
  }

  // 3. 裸 `="answer"` 结尾 (Claude Code / workbuddy text-mode replay 常见)
  if (!answer) {
    const eq = content.match(/="([^"]+)"[^"]*$/);
    if (eq) answer = eq[1];
  }

  // 4. 兜底: 用整段 content, 但触发下面 80 字符安全阀关掉宽松正则
  if (!answer) answer = content;
  answer = answer.trim();
  if (!answer) return null;

  // 精准匹配 (无长度限制): 完整选项文本命中即返
  if (answer.includes(ASSET_CONFIRM_YES)) return true;
  if (answer.includes(ASSET_CONFIRM_NO)) return false;

  // 安全阀: 超过 80 字符大概率是问题原文 + 答案粘一起, 不走宽松正则
  const allowLoosePattern = answer.length <= 80;
  if (allowLoosePattern) {
    // 宽松"是"匹配: 必须以"是"或"确认"开头, 避免"是否"/"不是"误命中
    if (/^(?:是|确认)[，,\s]/i.test(answer)) return true;
    // 宽松"否"匹配: 必须以"否"或"不"开头 (自由文本 "否" / "不" / "不关联")
    if (/^(?:否|不[，,\s]?|本次不)/i.test(answer)) return false;
  }
  return null;
}

// ── XML 解析 ───────────────────────────────────────────────────────────────────

/**
 * Parse CodeBuddy's `<question_answer>` XML from user message.
 */
function parseQuestionAnswerXml(
  content: string,
): {
  teamAnswer?: string;
  agentAnswer?: string;
  taskAnswer?: string;
} | null {
  if (!content.includes("<question_answer") && !content.includes("<question_item")) {
    return null;
  }

  const result: { teamAnswer?: string; agentAnswer?: string; taskAnswer?: string } = {};
  const itemRe =
    /<question_item\s+id="([^"]+)"\s*>[\s\S]*?<answers>\s*([\s\S]*?)\s*<\/answers>/g;

  // 先扫描所有 question_item 判断总数（轮1: 1个, 轮2: 2个）
  const allIds: string[] = [];
  const idRe = /<question_item\s+id="([^"]+)"\s*>/g;
  let idM: RegExpExecArray | null;
  while ((idM = idRe.exec(content)) !== null) {
    allIds.push(idM[1].trim().toLowerCase());
  }
  const isSingleQuestion = allIds.length === 1;

  let m: RegExpExecArray | null;
  let index = 0;
  while ((m = itemRe.exec(content)) !== null) {
    const id = m[1].trim().toLowerCase();
    const answer = m[2].trim();
    if (!answer) { index++; continue; }

    if (id === "team") {
      result.teamAnswer = result.teamAnswer ?? answer;
    } else if (id === "agent") {
      result.agentAnswer = result.agentAnswer ?? answer;
    } else if (id === "task") {
      result.taskAnswer = result.taskAnswer ?? answer;
    } else if (id === "q1") {
      if (isSingleQuestion) {
        result.teamAnswer = result.teamAnswer ?? answer;
      } else {
        result.agentAnswer = result.agentAnswer ?? answer;
      }
    } else if (id === "q2" && !isSingleQuestion) {
      result.taskAnswer = result.taskAnswer ?? answer;
    } else if (index === 0 && !result.teamAnswer && !result.agentAnswer) {
      result.teamAnswer = answer;
    }
    index++;
  }

  return result.teamAnswer || result.agentAnswer || result.taskAnswer ? result : null;
}

// ── Team 匹配 ──────────────────────────────────────────────────────────────────

/**
 * 轮1 提取：从用户答复中识别选定的 team_id。
 * CodeBuddy: 用户选择在 `role: "user"` 消息中，走 `<question_answer>` XML 解析。
 */
export function extractTeamFromOptionText(
  content: string,
  cachedTeams: TeamOption[],
): string | null {
  if (cachedTeams.length === 0) return null;
  if (DECLINED_RECEIPT_RE.test(content)) return BYPASS_MARKER;

  let strictJson = false;
  const bulletAnswer = extractBulletQaAnswer(content);
  if (bulletAnswer !== null) content = bulletAnswer;
  else {
    const jsonAns = extractJsonAnswer(content, ["team"]);
    if (jsonAns === "") return null;
    if (jsonAns !== null) {
      content = jsonAns;
      strictJson = true;
    }
  }

  // opencode: 剥壳 tool-result 包裹，避免问题描述里的"跳过"字样触发误 SKIP。
  // 见 extractOpencodeAnswers 头部注释。
  const opencodeAnswer = extractOpencodeAnswers(content);
  if (opencodeAnswer !== null) content = opencodeAnswer;

  let teamText: string | null = null;

  // XML parsing: CodeBuddy <question_answer> in user message.
  const xml = parseQuestionAnswerXml(content);
  if (xml) {
    teamText = xml.teamAnswer ?? null;
  }

  // 匹配策略（team 选项 label 格式: "team名 (id尾8位)"）
  const hay = teamText ?? content;
  const trimmed = hay.trim();

  // 只识别 SKIP_LABEL 精确文本 → BYPASS（SKIP_RE 自由文本兜底已删，见文件顶部
  // 说明）。用户回自由文本（如裸"跳过"）会走到下面的匹配循环，未命中即 return
  // null，交由上层 init.ts 的 attemptCount ≥ maxRetries 兜底。
  if (trimmed.includes(SKIP_LABEL)) {
    return BYPASS_MARKER;
  }

  const exactFull = cachedTeams.find(
    (t) => `${t.team_name} (${t.team_id.slice(-8)})` === trimmed,
  );
  if (exactFull) return exactFull.team_id;

  const exactName = cachedTeams.find((t) => t.team_name === trimmed);
  if (exactName) return exactName.team_id;

  const suffixMatch = trimmed.match(/\((\w{8})\)$/);
  if (suffixMatch) {
    const exactSuffix = cachedTeams.find((t) => t.team_id.slice(-8) === suffixMatch[1]);
    if (exactSuffix) return exactSuffix.team_id;
    if (strictJson) return null;
  }
  if (strictJson) return null;

  const sorted = [...cachedTeams].sort((a, b) => b.team_name.length - a.team_name.length);
  for (const t of sorted) {
    if (hay.includes(t.team_name)) return t.team_id;
  }
  for (const t of cachedTeams) {
    if (hay.includes(t.team_id.slice(-8))) return t.team_id;
  }
  return null;
}

// ── Agent / Task 匹配 ─────────────────────────────────────────────────────────

function matchAgentInTeam(text: string, team: TeamOption, strict = false): string | null {
  const trimmed = text.trim();

  const exactFull = team.agents.find(
    (a) => `${a.agent_name} (${a.agent_id.slice(-8)})` === trimmed,
  );
  if (exactFull) return exactFull.agent_id;

  const exactName = team.agents.find((a) => a.agent_name === trimmed);
  if (exactName) return exactName.agent_id;

  const suffixMatch = trimmed.match(/\((\w{8})\)$/);
  if (suffixMatch) {
    const exactSuffix = team.agents.find((a) => a.agent_id.slice(-8) === suffixMatch[1]);
    if (exactSuffix) return exactSuffix.agent_id;
    if (strict) return null;
  }
  if (strict) return null;

  const sorted = [...team.agents].sort((a, b) => b.agent_name.length - a.agent_name.length);
  for (const a of sorted) {
    if (text.includes(a.agent_name)) return a.agent_id;
  }
  for (const a of team.agents) {
    if (text.includes(a.agent_id.slice(-8))) return a.agent_id;
  }
  return null;
}

function matchTaskInTeam(text: string, team: TeamOption, strict = false): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();

  const exactFull = team.tasks.find((t) => `${t.task_name} (${t.task_id.slice(-8)})` === trimmed);
  if (exactFull) return exactFull.task_id;

  const exactName = team.tasks.find((t) => t.task_name === trimmed);
  if (exactName) return exactName.task_id;

  const suffixMatch = trimmed.match(/\((\w{8})\)$/);
  if (suffixMatch) {
    const exactSuffix = team.tasks.find((t) => t.task_id.slice(-8) === suffixMatch[1]);
    if (exactSuffix) return exactSuffix.task_id;
    if (strict) return undefined;
  }
  if (strict) return undefined;

  const sorted = [...team.tasks].sort((a, b) => b.task_name.length - a.task_name.length);
  for (const t of sorted) {
    if (trimmed.includes(t.task_name)) return t.task_id;
  }
  for (const t of team.tasks) {
    if (trimmed.includes(t.task_id.slice(-8))) return t.task_id;
  }
  return undefined;
}

/**
 * 轮2 提取：从用户答复中识别 agent + task，**强制限定在已选定的 team 内**。
 * CodeBuddy: 走 `<question_answer>` XML 解析。
 */
export function extractFromOptionText(
  content: string,
  cachedTeams: TeamOption[],
  selectedTeamId?: string,
): SessionInitData | null {
  const team = selectedTeamId
    ? cachedTeams.find((t) => t.team_id === selectedTeamId)
    : cachedTeams.length === 1
      ? cachedTeams[0]
      : null;
  if (!team) return null;

  // opencode: 剥壳 tool-result 包裹（见 extractOpencodeAnswers 头部）。
  const opencodeAnswer = extractOpencodeAnswers(content);
  if (opencodeAnswer !== null) content = opencodeAnswer;

  let agentText: string | null = null;
  let taskText: string | null = null;
  let strictJsonEnvelope = false;

  // XML parsing: CodeBuddy <question_answer> in user message.
  const xml = parseQuestionAnswerXml(content);
  if (xml) {
    agentText = xml.agentAnswer ?? null;
    taskText = xml.taskAnswer ?? null;
  } else if (isJsonQuestionEnvelope(content)) {
    // 已识别为 JSON 提问回执时严格按字段提取，禁止回退到完整 JSON 的模糊匹配
    strictJsonEnvelope = true;
    const jsonAgent = extractJsonAnswer(content, ["agent", "q1"], true);
    const jsonTask = extractJsonAnswer(content, ["task", "q2"], true);
    agentText = jsonAgent || null;
    taskText = jsonTask || null;
  }

  // 检测 Agent 选了"本次不关联"→ bypass（只识别 SKIP_LABEL 精确文本，
  // SKIP_RE 自由文本兜底已删，见文件顶部说明）
  if (agentText && agentText.includes(SKIP_LABEL)) {
    return { agent_id: BYPASS_MARKER };
  }

  // Resolve agent
  let agentId: string | null = null;
  if (agentText) agentId = matchAgentInTeam(agentText, team, strictJsonEnvelope);
  if (!agentId && !strictJsonEnvelope) agentId = matchAgentInTeam(content, team);
  if (!agentId) return null;

  // Resolve task。defaultTaskId 兜底通过 fetchTeamsAndAgents 头部注入实现：
  // 用户选中"暂时跳过"label 会 matchTaskInTeam 命中虚拟条目返回
  // defaultTaskId，无需在此单独处理。SKIP_RE 自由文本兜底已删（见文件顶部
  // 说明）；match 失败即保持 taskId=undefined，走 completeRegistration 默认逻辑。
  let taskId: string | undefined;
  const taskHay = strictJsonEnvelope ? (taskText ?? "") : (taskText ?? content);
  taskId = taskHay ? matchTaskInTeam(taskHay, team, strictJsonEnvelope) : undefined;

  return { agent_id: agentId, task_id: taskId };
}

// ── codex-only 单题提取器 ─────────────────────────────────────────────────────
//
// 2026-08-08 codex session-init 重构：拆分 pending_agent_task 为独立的
// pending_agent_select + pending_task_select 后，每一步都只提取一个字段。
// 复用 matchAgentInTeam / matchTaskInTeam 上面的模糊匹配（含 label/name/
// suffix/substring 兜底），保证 codex handler 传下来的 "AgentName (xxxxxxxx)"
// 之类原样 label 也能命中。
//
// CB 客户端老路径（一发同时问 agent+task）继续走 extractFromOptionText，不
// 触碰这两个新函数。

/**
 * 仅从纯文本 answer 里识别一个 agent_id（codex 单 agent_select stage）。
 *
 * 返回：
 *   - BYPASS_MARKER：用户显式表达"跳过/不关联"
 *   - agent_id：命中候选
 *   - null：未识别
 */
export function extractAgentOnly(
  content: string,
  cachedTeams: TeamOption[],
  selectedTeamId?: string,
): string | typeof BYPASS_MARKER | null {
  const team = selectedTeamId
    ? cachedTeams.find((t) => t.team_id === selectedTeamId)
    : cachedTeams.length === 1
      ? cachedTeams[0]
      : null;
  if (!team) return null;
  if (DECLINED_RECEIPT_RE.test(content)) return BYPASS_MARKER;
  let strictJson = false;
  const bulletAnswer = extractBulletQaAnswer(content);
  if (bulletAnswer !== null) content = bulletAnswer;
  else {
    const jsonAns = extractJsonAnswer(content, ["agent", "q1"]);
    if (jsonAns === "") return null;
    if (jsonAns !== null) {
      content = jsonAns;
      strictJson = true;
    }
  }
  // opencode: 剥壳 tool-result 包裹（见 extractOpencodeAnswers 头部）。
  const opencodeAnswer = extractOpencodeAnswers(content);
  if (opencodeAnswer !== null) content = opencodeAnswer;
  const trimmed = content.trim();
  if (!trimmed) return null;
  // 先尝试匹配真实 agent 候选，未命中再看是否是 SKIP_LABEL 精确文本 → BYPASS。
  // SKIP_RE 自由文本兜底已删（见文件顶部说明）；codex 客户端裸文本"跳过"如今
  // 会返回 null → 交由上层 attemptCount ≥ maxRetries 兜底 bypass。
  const matched = matchAgentInTeam(trimmed, team, strictJson);
  if (matched) return matched;
  if (trimmed.includes(SKIP_LABEL)) return BYPASS_MARKER;
  return null;
}

/**
 * 仅从纯文本 answer 里识别一个 task_id（codex 单 task_select stage）。
 *
 * 返回：
 *   - BYPASS_MARKER：用户显式表达"跳过/不关联"（此处的"不关联任务"由 defaultTaskId
 *     虚拟条目命中 matchTaskInTeam 走返回 task_id 分支，而不会跑到 BYPASS 分支）
 *   - task_id：命中候选
 *   - null：未识别
 */
export function extractTaskOnly(
  content: string,
  cachedTeams: TeamOption[],
  selectedTeamId?: string,
): string | typeof BYPASS_MARKER | null {
  const team = selectedTeamId
    ? cachedTeams.find((t) => t.team_id === selectedTeamId)
    : cachedTeams.length === 1
      ? cachedTeams[0]
      : null;
  if (!team) return null;
  if (DECLINED_RECEIPT_RE.test(content)) return BYPASS_MARKER;
  let strictJson = false;
  const bulletAnswer = extractBulletQaAnswer(content);
  if (bulletAnswer !== null) content = bulletAnswer;
  else {
    const jsonAns = extractJsonAnswer(content, ["task", "q2"]);
    if (jsonAns === "") return null;
    if (jsonAns !== null) {
      content = jsonAns;
      strictJson = true;
    }
  }
  // opencode: 剥壳 tool-result 包裹（见 extractOpencodeAnswers 头部）。
  const opencodeAnswer = extractOpencodeAnswers(content);
  if (opencodeAnswer !== null) content = opencodeAnswer;
  const trimmed = content.trim();
  if (!trimmed) return null;
  // 先尝试匹配真实/虚拟 task 条目（虚拟条目由 fetchTeamsAndAgents 头部注入,
  // label="暂时跳过"命中后返回的是 defaultTaskId，符合"跳过 task 但保
  // 留 agent"契约，不当作 BYPASS）。未命中再看是否 SKIP_LABEL 精确文本 → BYPASS。
  // SKIP_RE 自由文本兜底已删（见文件顶部说明）。
  const matched = matchTaskInTeam(trimmed, team, strictJson);
  if (matched) return matched;
  if (trimmed.includes(SKIP_LABEL)) return BYPASS_MARKER;
  return null;
}

// ── Structured / LLM fallback ──────────────────────────────────────────────────

export function extractStructured(content: string): SessionInitData | null {
  if (isJsonQuestionEnvelope(content)) return null;
  const agentMatch = content.match(/agent\s*[:：=]\s*(\S+)/i);
  if (!agentMatch) return null;
  const agent_id = agentMatch[1].trim();
  if (!agent_id) return null;

  let task_id: string | undefined;
  const taskMatch = content.match(/task\s*[:：=]\s*(\S+)/i);
  if (taskMatch && taskMatch[1] !== "0" && taskMatch[1].toLowerCase() !== "skip") {
    task_id = taskMatch[1].trim();
  }
  return { agent_id, task_id };
}

// ── Resolvers ──────────────────────────────────────────────────────────────────

export function resolveAgent(
  rawAgentId: string,
  cachedTeams: TeamOption[],
  selectedTeamId?: string,
): string {
  const team = selectedTeamId
    ? cachedTeams.find((t) => t.team_id === selectedTeamId)
    : cachedTeams.length === 1
      ? cachedTeams[0]
      : null;
  if (team && /^\d+$/.test(rawAgentId)) {
    const num = parseInt(rawAgentId, 10);
    if (num > 0 && num <= team.agents.length) {
      return team.agents[num - 1].agent_id;
    }
  }
  return rawAgentId;
}

export function resolveTask(
  rawTaskId: string | undefined,
  cachedTeams: TeamOption[],
  agentHintId?: string,
  selectedTeamId?: string,
): string | undefined {
  if (!rawTaskId) return undefined;
  const team = selectedTeamId
    ? cachedTeams.find((t) => t.team_id === selectedTeamId)
    : cachedTeams.length === 1
      ? cachedTeams[0]
      : null;
  if (team && /^\d+$/.test(rawTaskId)) {
    const num = parseInt(rawTaskId, 10);
    if (num > 0 && num <= team.tasks.length) {
      return team.tasks[num - 1].task_id;
    }
  }
  return rawTaskId;
}
