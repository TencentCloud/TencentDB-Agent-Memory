import { describe, expect, it } from "vitest";
import { buildFormResponse } from "../form.js";
import { extractFromOptionText, extractTaskOnly } from "../../codebuddy/extractor.js";
import { DEFAULT_TASK_LABEL, type TeamOption } from "../../types.js";

const TEAM_ID = "team-1234567890abcdef";
const AGENT_ID = "agent-abcdef1234567890";
const DEFAULT_TASK_ID = "default";
const BUILD_TASK_ID = "task-build-12345678";

function makeTeams(): TeamOption[] {
  return [
    {
      team_id: TEAM_ID,
      team_name: "Team A",
      agents: [{ agent_id: AGENT_ID, agent_name: "Agent A" }],
      tasks: [
        { task_id: DEFAULT_TASK_ID, task_name: DEFAULT_TASK_LABEL, isDefault: true },
        { task_id: BUILD_TASK_ID, task_name: "Build" },
      ],
    },
  ];
}

async function buildTaskSelectLabels(locale: "zh" | "en"): Promise<string[]> {
  const res = buildFormResponse({
    teams: makeTeams(),
    stage: "task_select",
    selectedTeamId: TEAM_ID,
    selectedAgentId: AGENT_ID,
    locale,
    stream: false,
  });
  const body = await res.json();
  const args = JSON.parse(body.choices[0].message.tool_calls[0].function.arguments);
  return args.questions[0].options.map((o: { label: string }) => o.label);
}

describe("dsh task_select default task label", () => {
  it("en locale renders the virtual default task in English", async () => {
    const labels = await buildTaskSelectLabels("en");
    expect(labels[0]).toBe("Skip for now");
    expect(labels[1]).toMatch(/^Build \(/);
  });

  it("en round-trip: first option parses back to defaultTaskId", async () => {
    const labels = await buildTaskSelectLabels("en");
    expect(extractTaskOnly(labels[0], makeTeams(), TEAM_ID)).toBe(DEFAULT_TASK_ID);
    expect(extractTaskOnly(labels[1], makeTeams(), TEAM_ID)).toBe(BUILD_TASK_ID);
  });

  it("zh locale keeps the legacy label and it still parses to defaultTaskId", async () => {
    const labels = await buildTaskSelectLabels("zh");
    expect(labels[0]).toBe(DEFAULT_TASK_LABEL);
    expect(extractTaskOnly(labels[0], makeTeams(), TEAM_ID)).toBe(DEFAULT_TASK_ID);
  });

  it("extractTaskOnly accepts both languages regardless of the rendered locale", () => {
    expect(extractTaskOnly("Skip for now", makeTeams(), TEAM_ID)).toBe(DEFAULT_TASK_ID);
    expect(extractTaskOnly(DEFAULT_TASK_LABEL, makeTeams(), TEAM_ID)).toBe(DEFAULT_TASK_ID);
  });

  it("combined agent+task answer keeps the selected agent with the en default task", () => {
    const agentLabel = `Agent A (${AGENT_ID.slice(-8)})`;
    const picked = extractFromOptionText(`${agentLabel} Skip for now`, makeTeams(), TEAM_ID);
    expect(picked).toEqual({ agent_id: AGENT_ID, task_id: DEFAULT_TASK_ID });
  });
});
