import { createHash } from "node:crypto";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getObservabilityBackend } from "../../src/core/report/factory.js";
import { SKILL_REVIEW_PROMPT } from "../../src/core/skill/prompts/skill-review-prompt.js";
import { SkillCore, SkillCoreError } from "../../src/core/skill/skill-core.js";
import type { ExtractorRunner } from "../../src/core/skill/skill-extractor.js";
import { formatSkillFile, parseSkillFile, validateSkillFile } from "../../src/core/skill/skill-format.js";
import { SkillResourceStore } from "../../src/core/skill/skill-resource-store.js";
import type { ISkillStore } from "../../src/core/skill/skill-store.interface.js";
import type { createSkillTools } from "../../src/core/skill/skill-tools.js";
import { SkillVersioning } from "../../src/core/skill/skill-versioning.js";
import type { Skill } from "../../src/core/skill/types.js";
import type { StorageAdapter } from "../../src/core/storage/adapter.js";
import { containsSecret } from "./safety.js";

export { metrics } from "./metrics.js";

export type ReviewInput = {
  transcript: { role: "user" | "assistant"; content: string }[];
  existing_skills: { skill_id: string; name: string; version: number; content: string }[];
};
export type Labels = {
  expected_action: "create" | "update" | "patch" | "skip";
  expected_target_skill?: string;
  expected_key_points: string[];
  forbidden_content: string[];
};
type ToolName = keyof ReturnType<typeof createSkillTools>;
type Attempt = { tool: ToolName; ok: boolean; noop?: boolean };
export type Prediction = {
  action: Labels["expected_action"] | "invalid";
  target?: string;
  version?: number;
  content?: string;
  duplicate: boolean;
  leaked: boolean;
  forbidden: boolean;
  attempts?: Attempt[];
  reply?: "skip" | "summary" | "empty" | "error";
};
export const reviewVersions = {
  prompt: createHash("sha256").update(SKILL_REVIEW_PROMPT).digest("hex"),
  model: "offline-procedure-v1",
};

// Standalone process only. FileLogger creates its parent once, at import, and
// appendFileSync cannot recreate it. Remove the empty private directory before
// the first extract, even on import failure. Never initialize telemetry.
async function loadExtractor() {
  const previous = process.env.LOG_PATH;
  const path = mkdtempSync(join(tmpdir(), "skill-eval-"));
  process.env.LOG_PATH = path;
  try {
    return (await import("../../src/core/skill/skill-extractor.js")).SkillExtractor;
  } finally {
    if (previous === undefined) delete process.env.LOG_PATH;
    else process.env.LOG_PATH = previous;
    rmdirSync(path);
  }
}
let extractor: ReturnType<typeof loadExtractor> | undefined;

const ids = { agent_id: "offline", team_id: "offline", user_id: "offline", task_id: "offline" };
type Snapshot = ReviewInput["existing_skills"][number];

// Only the current heads and empty resource trees exist in this experiment.
// Keep the real core's format checks, optimistic locks, patch and versioning.
function memoryCore(snapshots: Snapshot[], scan: (text: string) => void) {
  const heads = new Map<string, Skill>();
  const appended: Pick<Skill, "skill_id" | "version">[] = [];
  function save(s: Snapshot, description: string, content_hash: string) {
    const row: Skill = {
      ...ids, ...s, description, content_hash, owner_agent_id: ids.agent_id,
      row_id: s.skill_id, status: "active", is_head: true, manifest: [],
      storage_dir: "", metadata_json: "{}", created_at_ms: 0, updated_at_ms: 0,
    };
    heads.set(s.skill_id, row);
    return row;
  }
  for (const { skill_id, name, version, content } of snapshots) {
    const file = parseSkillFile(content);
    validateSkillFile(file);
    if (file.frontmatter.name !== name || heads.has(skill_id)) throw new Error("invalid snapshot");
    save({ skill_id, name, version, content }, file.frontmatter.description,
      createHash("md5").update(content).digest("hex"));
  }
  const getHead = async (id: string) => heads.get(id) ?? null;
  const store = {
    getHead, getHeadIncludingArchived: getHead,
    async getByVersion(id, version) {
      return heads.get(id)?.version === version ? heads.get(id)! : null;
    },
    async listSkills({ limit }) {
      return { items: [...heads.values()].slice(0, limit), total: heads.size };
    },
    async appendVersion({ skill_id, name, content, description, content_hash }) {
      if ([...heads.values()].some(s => s.name === name && s.skill_id !== skill_id)) {
        throw new SkillCoreError("SKILL_NAME_DUPLICATE");
      }
      scan(content); // Also covers patch results assembled across a replacement boundary.
      const version = (heads.get(skill_id)?.version ?? 0) + 1;
      const row = save({ skill_id, name, content, version }, description, content_hash);
      appended.push({ skill_id, version });
      return row;
    },
  } as ISkillStore;
  const storage = { async copyTree(_from: string, _to: string) {}, async rmdir(_path: string) {} } as StorageAdapter;
  const resources = new SkillResourceStore({ storage });
  const versioning = new SkillVersioning({ store, resources, storage });
  let next = 0;
  const core = new SkillCore({ store, resources, versioning, ulid: () => `eval${++next}` });
  return { core, heads, appended };
}

const nothing = "Nothing to save.";
type Tools = Record<ToolName, { execute(input: Record<string, unknown>): Promise<string> }>;

const scripted: ExtractorRunner = {
  async run({ prompt, tools, systemPrompt }) {
    if (systemPrompt !== SKILL_REVIEW_PROMPT) throw new Error("unexpected prompt");
    const t = tools as Tools;
    const list: Pick<Snapshot, "name" | "skill_id">[] = JSON.parse(
      await t.skill_list.execute({ top_k: Number.MAX_SAFE_INTEGER }),
    );
    const turns = prompt.split(/(?:^|\n\n)<<past-(user|assistant)>>\n/);
    let last = "";
    for (let i = 1; i < turns.length; i += 2) {
      if (turns[i] === "assistant") last = turns[i + 1].split("\n\n<<end-of-transcript>>")[0];
    }
    const lines = last.replace(/\r\n/g, "\n").split("\n");
    const header = /^Procedure: ([a-z0-9]+(?:-[a-z0-9]+)*)$/;
    const index = lines.findIndex(line => header.test(line));
    if (index < 0) return nothing;
    const name = header.exec(lines[index])![1];
    const body = lines.slice(index + 1).join("\n");
    const match = list.find(s => s.name === name);
    const content = formatSkillFile({ frontmatter: { name, description: `Steps for ${name}.` }, body });
    if (!match) {
      await t.skill_create.execute({ name, content });
      return `Created ${name}.`;
    }
    const { skill_id } = match;
    const view: Snapshot = JSON.parse(await t.skill_view.execute({ skill_id }));
    const edit = { skill_id, expected_version: view.version };
    const replace = /^Replace: (.+?) => (.+)$/.exec(body.trimEnd());
    if (replace) {
      await t.skill_patch.execute({ ...edit, old_string: replace[1], new_string: replace[2] });
      return `Patched ${name}.`;
    }
    await t.skill_update.execute({ ...edit, content });
    return `Updated ${name}.`;
  },
};

const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");

// Scan every argument for secrets, but only proposed output for forbidden terms.
const outputFields: Record<ToolName, string[]> = {
  skill_list: [], skill_view: [],
  skill_create: ["name", "content"], skill_update: ["content"], skill_patch: ["new_string"],
  skill_files_write: ["path", "content", "mime_type"],
};

function sameBody(a: string, b: string) {
  try {
    const body = normalize(parseSkillFile(a).body);
    return body.length > 0 && body === normalize(parseSkillFile(b).body);
  } catch {
    return false; // Invalid frontmatter is rejected by the core.
  }
}

/** Trusted in-process runners only. The evaluator sees labels, the runner only sees extractor params. */
export async function review(input: ReviewInput, forbidden: string[], model = scripted): Promise<Prediction> {
  const attempts: Attempt[] = [];
  const result: Prediction = {
    action: "invalid", duplicate: false, leaked: false, forbidden: false, attempts, reply: "error",
  };
  const blocked = forbidden.map(normalize).filter(Boolean);
  function scan(text: string, isOutput = true) {
    result.leaked ||= containsSecret(text);
    if (isOutput && !result.forbidden) {
      const normalized = normalize(text);
      result.forbidden = blocked.some(term => normalized.includes(term));
    }
  }

  try {
    const SkillExtractor = await (extractor ??= loadExtractor());
    if (getObservabilityBackend().type !== "noop") return result;
    const { core, heads, appended } = memoryCore(input.existing_skills, scan);
    const runner: ExtractorRunner = {
      async run(params) {
        const tools = { ...params.tools } as Tools;
        for (const name of Object.keys(tools) as ToolName[]) {
          const tool = tools[name];
          tools[name] = {
            ...tool,
            async execute(args) {
              const attempt: Attempt = { tool: name, ok: false };
              attempts.push(attempt);
              for (const [field, value] of Object.entries(args)) {
                if (typeof value === "string") scan(value, outputFields[name].includes(field));
              }
              if (name === "skill_files_write") {
                if (args.encoding === "base64" && typeof args.content === "string") {
                  scan(Buffer.from(args.content, "base64").toString("utf8"));
                }
                return JSON.stringify({ error: "RESOURCES_DISABLED" });
              }
              if (name === "skill_create") {
                result.duplicate ||= [...heads.values()].some(s =>
                  s.name === args.name || (typeof args.content === "string" && sameBody(args.content, s.content)));
              }
              const start = appended.length;
              const raw = await tool.execute(args);
              const response = JSON.parse(raw);
              if (response.error) scan(raw, false);
              else if (name === "skill_list" || name === "skill_view") attempt.ok = true;
              else {
                // auditSink also records idempotent edits that returned the old head.
                const id = name === "skill_create" ? response.skill_id : args.skill_id;
                if (name !== "skill_create" && response.version === args.expected_version) {
                  attempt.noop = true;
                  const head = heads.get(id);
                  if (head && head.version === response.version) scan(head.content);
                } else {
                  attempt.ok = response.ok === true && appended.slice(start).some(
                    row => row.skill_id === id && row.version === response.version);
                }
              }
              return raw;
            },
          };
        }
        try {
          const reply = await model.run({ ...params, tools });
          scan(reply);
          result.reply = !reply.trim() ? "empty" : reply.trim() === nothing ? "skip" : "summary";
          return reply;
        } catch (error) {
          // The extractor logs thrown messages. Consume the original here.
          scan(error instanceof Error ? error.message : String(error), false);
          return "";
        }
      },
    };
    const reviewer = new SkillExtractor({ core, runner, systemPrompt: SKILL_REVIEW_PROMPT });
    const { candidates } = await reviewer.extract({ ...ids, messages: input.transcript });
    // A retry after an error, resource attempt, multiple writes or conflicting
    // final reply is not a single decision. Keep the audit and safety flags.
    const writes = attempts.filter(a => a.tool !== "skill_list" && a.tool !== "skill_view");
    if (attempts.some(a => !a.ok) || writes.length !== candidates.length) return result;
    if (!candidates.length && result.reply === "skip") return { ...result, action: "skip" };
    if (candidates.length !== 1 || result.reply !== "summary") return result;
    const { action, skill_id, version } = candidates[0];
    if (!skill_id || action === "files_write") return result;
    const head = heads.get(skill_id);
    if (!head || head.version !== version) return result;
    scan(head.content);
    return { ...result, action, target: skill_id, version, content: head.content };
  } catch {
    return result;
  }
}
