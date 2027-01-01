/**
 * hermes AgentStrategy.
 *
 * Interactive Hermes sessions advertise the `clarify` tool and use the shared
 * CodeBuddy session-init state machine with `session/hermes/form.ts` across both
 * Anthropic `/v1/messages` and OpenAI `/v1/chat/completions`. Headless requests
 * without `clarify` fall back to header-only behavior per request via
 * `isHermesHeadless()` in the runners.
 *
 * Reuses `defaultAdapter` for request classification (`"main"`) and user text
 * extraction (handles both string and Anthropic content blocks).
 */

import { defaultAdapter } from "../../../agent-adapters/default.js";
import { STAGE_PRESETS, type AgentStrategy } from "./types.js";

export const hermesStrategy: AgentStrategy = {
  ...defaultAdapter,
  agentKind: "hermes",
  supportsSessionForm: true, // 有 clarify 时弹表单; headless 回退 header-only (见 runner isHermesHeadless)
  stageGates: STAGE_PRESETS.full,
};
