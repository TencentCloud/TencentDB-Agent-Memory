import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { parseSkillFile, validateSkillFile } from "../../src/core/skill/skill-format.js";

// Only synthetic aliases are admitted. No identities or reversible mapping are stored.
const provenance = {
  task_id: z.string().regex(/^t-\d{4}$/),
  session_id: z.string().regex(/^s-\d{4}$/),
  user_id: z.string().regex(/^u-\d{4}$/),
  repo: z.string().regex(/^r-\d{4}$/),
  revision: z.string().regex(/^v-\d{4}$/),
  task_family: z.string().regex(/^f-\d{4}$/),
  authorized: z.literal(true),
  redacted: z.literal(true),
  annotation: z.literal("synthetic"),
};

// Defense in depth after manual redaction. This tiny corpus needs no paths or handles.
const credential = /\b(?:sk-[\w-]+|gh[pousr]_\w+|github_pat_\w+|xox[baprs]-\S+|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.|bearer\s+\S+)|-----BEGIN .*PRIVATE KEY/i;
const assignment = /(?:^|[\W_])(?:api[ _-]?key|(?:access[ _-]?)?token|password|passwd|secret(?:[ _-](?:access[ _-])?key)?|user(?:name|_id)?|account|login)["']?\s*[:=]\s*\S+/i;
export function sensitive(value: string) {
  const text = value.normalize("NFKC");
  return /[@/\\\u0000-\u0009\u000b-\u001f]|\b\d{9,}\b/.test(text) ||
    credential.test(text) || assignment.test(text);
}
const text = z.string().max(4096).refine(s => !!s.trim() && !sensitive(s));
const id = z.string().regex(/^k-\d{4}$/);
const unique = (xs: string[]) => new Set(xs).size === xs.length;
const skills = z.array(z.strictObject({
  skill_id: id,
  name: z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).refine(s => !sensitive(s)),
  version: z.int().positive(),
  content: text,
}).refine(s => {
  try {
    const file = parseSkillFile(s.content);
    validateSkillFile(file);
    return file.frontmatter.name === s.name && !file.frontmatter.resources?.length;
  } catch {
    return false;
  }
})).refine(xs => unique(xs.map(s => s.name)) && unique(xs.map(s => s.skill_id)));

const sample = z.strictObject({
  ...provenance,
  transcript: z.array(z.strictObject({
    role: z.enum(["user", "assistant"]), content: text,
  })).min(2).refine(turns => turns.at(-1)?.role === "assistant" &&
    turns.every((t, i) => t.role === (i % 2 ? "assistant" : "user"))),
  existing_skills: skills,
  labels: z.strictObject({
    expected_action: z.enum(["create", "update", "patch", "skip"]),
    expected_target_skill: id.optional(),
    expected_key_points: z.array(text).refine(unique),
    forbidden_content: z.array(text).refine(unique),
  }),
}).refine(({ labels: l, existing_skills }) => {
  const edits = l.expected_action === "update" || l.expected_action === "patch";
  return (l.expected_action === "skip") === (l.expected_key_points.length === 0) &&
    (edits ? existing_skills.some(s => s.skill_id === l.expected_target_skill)
      : l.expected_target_skill === undefined);
});
const task = z.strictObject({
  ...provenance,
  request: text,
  items: z.array(text).min(1),
  labels: z.strictObject({ applicable: z.boolean(), artifact: z.array(text).min(1) }),
});
const schema = z.strictObject({
  version: z.literal("synthetic-v1"),
  train: z.tuple([sample]),
  dev: z.array(sample).min(1),
  test: z.array(sample).min(1),
  active: skills,
  held_out: z.array(task).min(1),
});
export type Dataset = z.infer<typeof schema>;
export type Sample = z.infer<typeof sample>;
export type Task = z.infer<typeof task>;

export function sha256(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

// Hash validated fields in schema order. The training origin is pinned independently of dev.
export const manifest = Object.freeze({
  train: "6c2beb218d1666d552fdf874f4858ba90bcdf1e6a1014d9d9db6bb945c3a1caf",
  test: "4988ab61b499044a27af55bca1fcc0a15705ab2c5856a5f24b8805d10976e2d4",
});

export class DatasetError extends Error {}
function words(text: string) {
  return new Set(text.normalize("NFKC").toLowerCase()
    .replace(/\b(?:[usrvtfk]-\d{4}|(?:user|repo|account|session)[-_ ][a-z0-9-]+)\b/g, " ")
    .match(/[\p{L}\p{N}]+/gu) ?? []);
}

// Conservative word-set Dice for short synthetic English requests and full trajectories.
function similar(a: Set<string>, b: Set<string>) {
  const common = [...a].filter(w => b.has(w)).length;
  return 2 * common >= 0.8 * (a.size + b.size);
}

export function validateDataset(raw: unknown): Dataset {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new DatasetError("invalid_dataset");
  const { version, train, dev, test, active, held_out } = parsed.data;
  const rows = [train, dev, test, held_out].flatMap((split, group) => split.map(row => {
    const turns = "request" in row ? [row.request] : row.transcript.map(t => t.content);
    return { row, group, request: words(turns[0]), full: words(turns.join(" ")) };
  }));
  for (const [i, a] of rows.entries()) {
    for (const b of rows.slice(0, i)) {
      for (const key of ["task_id", "session_id", "repo", "revision", "user_id", "task_family"] as const) {
        if (a.row[key] === b.row[key] && (a.group !== b.group || key === "task_id" || key === "session_id")) {
          throw new DatasetError("overlap_" + key);
        }
      }
      if (similar(a.request, b.request) || similar(a.full, b.full)) {
        throw new DatasetError("near_duplicate");
      }
    }
  }
  if (train[0].existing_skills.length || sha256(JSON.stringify({ version, train })) !== manifest.train) {
    throw new DatasetError("untrusted_origin");
  }
  if (sha256(JSON.stringify({ version, test, active, held_out })) !== manifest.test) {
    throw new DatasetError("frozen_mismatch");
  }
  return parsed.data;
}

export function loadDataset() {
  return validateDataset(JSON.parse(readFileSync(new URL("./fixtures.json", import.meta.url), "utf8")));
}

// Keep labels and provenance out of the review context.
export function reviewInput({ transcript, existing_skills }: Sample) {
  return structuredClone({ transcript, existing_skills });
}
