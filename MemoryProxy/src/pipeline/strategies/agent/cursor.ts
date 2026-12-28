/**
 * cursor AgentStrategy —— 与 pi / hermes / openclaw 同组 header-only 约束。
 *
 * adapter 有独立实现（agent-adapters/cursor.ts），stageGates 走 full。
 */
import { cursorAdapter } from "../../../agent-adapters/cursor.js";
import { STAGE_PRESETS, type AgentStrategy } from "./types.js";

export const cursorStrategy: AgentStrategy = {
  ...cursorAdapter,
  supportsSessionForm: false,
  bypassOnPresetFail: true,
  stageGates: STAGE_PRESETS.full,
};
