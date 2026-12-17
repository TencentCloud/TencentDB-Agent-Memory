/**
 * zcode AgentStrategy。
 *
 * zcode 属 HEADER_ONLY_AGENTS: 客户端 body.tools 只有 bash 等基础工具,
 * 不挂 ask_followup_question。preset 失败/mismatch 必须 bypass,不能弹表单
 * ——否则 proxy 伪造的 ask_followup_question tool_call 会被客户端当未知工具报错。
 *
 * 身份靠 x-team-id / x-agent-id / x-task-id 请求头预选;未带这些头时 session-init
 * bypass(不注入记忆)。接入方需按 agents/zcode/README.md 配置请求头。
 */

import { zcodeAdapter } from "../../../agent-adapters/zcode.js";
import { defaultStrategy } from "./default.js";
import type { AgentStrategy } from "./types.js";

export const zcodeStrategy: AgentStrategy = {
  ...defaultStrategy,
  ...zcodeAdapter,
  agentKind: "zcode",
  supportsSessionForm: false,
  bypassOnPresetFail: true,
};
