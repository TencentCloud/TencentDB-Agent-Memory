/**
 * antigravity AgentStrategy —— 与 pi / hermes / openclaw 同组 header-only 约束。
 *
 * adapter 有独立实现（agent-adapters/antigravity.ts），strategy 层补
 * supportsSessionForm=false + bypassOnPresetFail=true；stageGates 走 full，
 * 与其余 10 个 agent 保持一致（见 types.ts STAGE_PRESETS 注释）。
 */
import { antigravityAdapter } from "../../../agent-adapters/antigravity.js";
import { STAGE_PRESETS, type AgentStrategy } from "./types.js";

export const antigravityStrategy: AgentStrategy = {
  ...antigravityAdapter,
  supportsSessionForm: false,
  bypassOnPresetFail: true,
  stageGates: STAGE_PRESETS.full,
};
