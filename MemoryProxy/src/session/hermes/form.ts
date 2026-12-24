/**
 * Hermes Session Init Form — `clarify` tool_use / tool_calls renderer.
 *
 * Reuses the CodeBuddy session-init state machine (`session/codebuddy/init.ts`)
 * and renders `FormData` as Hermes-native `clarify` tool calls across both
 * Anthropic `/v1/messages` and OpenAI `/v1/chat/completions`, with `computePagination`
 * (<=4 choices/page) and DeepSeek thinking-mode placeholders (hermes-agent #17992).
 */

import type { TeamOption } from "../types.js";
import { computePagination } from "../claude-code/pagination.js";
import { MORE_LABEL } from "../claude-code/form.js";
import { ASSET_CONFIRM_YES, ASSET_CONFIRM_NO } from "../codebuddy/form.js";

export const TOOL_NAME = "clarify";
export const TOOLCALL_PREFIX = "call_hermes_session_init_";

const SKIP_HINT =
  "（请选择最匹配的选项，当前暂不支持自定义输入。若选择跳过，本次 Session 将不注入团队资产）";
const REASONING_PLACEHOLDER = "[proxy session-init form]";
// Matches sanitizeThinkingBlocks (base64, len >= 40, non-UUID) for DeepSeek Anthropic thinking mode.
const THINKING_SIGNATURE_PLACEHOLDER =
  "UHJveHlIZXJtZXNTZXNzaW9uSW5pdEZha2VUaGlua2luZ1BsYWNlaG9sZGVyU2ln";

const SSE_HEADERS = { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" };
const JSON_HEADERS = { "Content-Type": "application/json" };

export type FormStage = "asset_confirm" | "team" | "agent_select" | "agent_task" | "task_select";

export interface FormData {
  teams: TeamOption[];
  stage: FormStage;
  selectedTeamId?: string;
  selectedAgentId?: string;
  pageIndex?: number;
  retry?: boolean;
  stream?: boolean;
  modelId?: string;
  protocol?: "openai" | "anthropic";
  notice?: string;
}

interface HermesClarifyQuestion {
  question: string;
  choices: string[];
  multi_select: boolean;
}

function buildPagedQuestion<T>(
  items: T[],
  pageIndex: number,
  formatLabel: (item: T) => string,
  titlePrefix: string,
  promptBase: string,
  stageLabel: string,
): HermesClarifyQuestion {
  const page = computePagination(items.length, pageIndex);
  const choices = items.slice(page.start, page.end).map(formatLabel);
  if (!page.isLastPage) choices.push(MORE_LABEL);
  if (choices.length < 2) {
    throw new Error(`[hermes form] ${stageLabel} stage requires >=2 options.`);
  }
  const clampedPage = Math.min(pageIndex, page.totalPages - 1);
  const pageSuffix = page.totalPages > 1 ? `（第 ${clampedPage + 1}/${page.totalPages} 页）` : "";
  return {
    question: `${titlePrefix}${promptBase}${pageSuffix}：${SKIP_HINT}`,
    choices,
    multi_select: false,
  };
}

export function buildClarifyArgs(data: FormData): { questions: HermesClarifyQuestion[] } {
  const { teams, stage, selectedTeamId, retry, notice } = data;
  const pageIndex = Math.max(0, data.pageIndex ?? 0);
  const titlePrefix = (retry ? "⚠️ " : "") + (notice ? `ℹ️ ${notice} ` : "");

  if (stage === "asset_confirm") {
    return {
      questions: [{
        question: `${titlePrefix}本次对话是否要关联团队资产？${SKIP_HINT}`,
        choices: [ASSET_CONFIRM_YES, ASSET_CONFIRM_NO],
        multi_select: false,
      }],
    };
  }

  if (stage === "team") {
    return {
      questions: [buildPagedQuestion(
        teams, pageIndex, (t) => `${t.team_name} (${t.team_id.slice(-8)})`,
        titlePrefix, "请选择本次会话所属的 Team", "team",
      )],
    };
  }

  const team = teams.find((t) => t.team_id === selectedTeamId) ?? teams[0];
  if (!team) return { questions: [] };

  if (stage === "agent_select" || stage === "agent_task") {
    return {
      questions: [buildPagedQuestion(
        team.agents, pageIndex, (a) => `${a.agent_name} (${a.agent_id.slice(-8)})`,
        titlePrefix, `请选择「${team.team_name}」下要使用的 Agent`, "agent",
      )],
    };
  }

  if (stage === "task_select") {
    return {
      questions: [buildPagedQuestion(
        team.tasks, pageIndex, (t) => (t.isDefault ? t.task_name : `${t.task_name} (${t.task_id.slice(-8)})`),
        titlePrefix, `请选择「${team.team_name}」下要关联的任务`, "task",
      )],
    };
  }

  return { questions: [] };
}

export function buildFormResponse(data: FormData): Response {
  const model = data.modelId ?? "unknown";
  const ts = Date.now();
  const toolCallId = `${TOOLCALL_PREFIX}${ts}`;
  const input = buildClarifyArgs(data);

  if (data.protocol === "anthropic") {
    return buildAnthropicResponse(`msg_hermes_session_init_${ts}`, model, toolCallId, input, data.stream !== false);
  }
  return buildOpenAIResponse(`hermes-session-init-${ts}`, Math.floor(ts / 1000), model, toolCallId, JSON.stringify(input), data.stream === true);
}

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
}

function buildAnthropicResponse(
  msgId: string,
  model: string,
  toolUseId: string,
  input: { questions: HermesClarifyQuestion[] },
  stream: boolean,
): Response {
  if (!stream) {
    return new Response(JSON.stringify({
      id: msgId, type: "message", role: "assistant", model,
      content: [
        { type: "thinking", thinking: "", signature: THINKING_SIGNATURE_PLACEHOLDER },
        { type: "tool_use", id: toolUseId, name: TOOL_NAME, input },
      ],
      stop_reason: "tool_use", stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    }), { status: 200, headers: JSON_HEADERS });
  }

  const enc = new TextEncoder();
  const sse = (event: string, d: unknown) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(d)}\n\n`);
  return new Response(streamOf([
    sse("message_start", {
      type: "message_start",
      message: { id: msgId, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    }),
    sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
    sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } }),
    sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: THINKING_SIGNATURE_PLACEHOLDER } }),
    sse("content_block_stop", { type: "content_block_stop", index: 0 }),
    sse("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: toolUseId, name: TOOL_NAME, input: {} } }),
    sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }),
    sse("content_block_stop", { type: "content_block_stop", index: 1 }),
    sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 0 } }),
    sse("message_stop", { type: "message_stop" }),
  ]), { status: 200, headers: SSE_HEADERS });
}

function buildOpenAIResponse(
  id: string,
  created: number,
  model: string,
  toolCallId: string,
  argsStr: string,
  stream: boolean,
): Response {
  if (!stream) {
    return new Response(JSON.stringify({
      id, object: "chat.completion", created, model,
      choices: [{
        index: 0,
        message: {
          role: "assistant", content: null, reasoning_content: REASONING_PLACEHOLDER,
          tool_calls: [{ id: toolCallId, type: "function", function: { name: TOOL_NAME, arguments: argsStr } }],
        },
        finish_reason: "tool_calls",
      }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }), { status: 200, headers: JSON_HEADERS });
  }

  const enc = new TextEncoder();
  const chunk = (choice: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    enc.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, ...choice }], ...extra })}\n\n`);
  return new Response(streamOf([
    chunk({
      delta: {
        role: "assistant", content: null, reasoning_content: REASONING_PLACEHOLDER,
        tool_calls: [{ index: 0, id: toolCallId, type: "function", function: { name: TOOL_NAME, arguments: "" } }],
      },
      finish_reason: null,
    }),
    chunk({ delta: { tool_calls: [{ index: 0, function: { arguments: argsStr } }] }, finish_reason: null }),
    chunk({ delta: {}, finish_reason: "tool_calls" }, { usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }),
    enc.encode("data: [DONE]\n\n"),
  ]), { status: 200, headers: SSE_HEADERS });
}
