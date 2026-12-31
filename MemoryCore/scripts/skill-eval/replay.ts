import { z } from "zod";
import { parseSkillFile, validateSkillFile } from "../../src/core/skill/skill-format.js";
import { manifest, rejection, reviewInput, sensitive, sha256, validateDataset, type Task } from "./dataset.js";
import { review } from "./review.js";

const simulation = Object.freeze({
  adapter: "list-tools-v1", environment: "memory-v1", model: "literal-steps-v1",
  prompt: "match-name-v1", seed: 0,
});
// Budgets are totals over the entire pinned suite, treatment minus baseline.
const thresholds = Object.freeze({
  minPairs: 3, minPrecision: 1, minRecall: 1, minSuccessRateDelta: 1 / 3,
  maxRegressions: 0, maxErrors: 0, maxExtraCorrections: 0,
  maxExtraCalls: 6, maxExtraTokens: 100, maxExtraLatencyMs: 200,
});

function document(content: string) {
  const file = parseSkillFile(content);
  validateSkillFile(file);
  return Object.freeze({ name: file.frontmatter.name, body: file.body.trim(), content });
}
type Skill = ReturnType<typeof document>;

// Pure interpreter. It sees only the request, list and available documents.
// An unassisted agent trims fields. Unknown instructions are failed tool calls.
function execute(request: string, items: string[], skills: Skill[]) {
  const query = " " + request.toLowerCase().replace(/[^a-z0-9]+/g, " ") + " ";
  const selected = skills.find(s => query.includes(" " + s.name.replaceAll("-", " ") + " "));
  const steps = selected ? selected.body.split("\n").filter(Boolean) : ["Trim whitespace"];
  let artifact = items.slice();
  let errors = 0;
  for (const step of steps) {
    switch (step.trim()) {
      case "Trim whitespace": artifact = artifact.map(x => x.trim()); break;
      case "Lowercase entries": artifact = artifact.map(x => x.toLowerCase()); break;
      case "Remove duplicates": artifact = [...new Set(artifact)]; break;
      case "Sort entries": artifact.sort(); break;
      case "Reverse entries": artifact.reverse(); break;
      default: errors++;
    }
  }
  const calls = steps.length;
  const context = [request, ...items, ...skills.map(s => s.name), selected?.content, ...artifact];
  const tokens = Math.ceil(context.join("\n").length / 4);
  const latencyMs = 5 + tokens + 10 * calls;
  return { artifact, selected, calls, errors, tokens, latencyMs };
}

function score(task: Task, active: Skill[], candidate?: Skill) {
  const { artifact, selected, ...cost } = execute(task.request, task.items, candidate ? [...active, candidate] : active);
  const success = JSON.stringify(artifact) === JSON.stringify(task.labels.artifact);
  return {
    selected: !selected ? "none" : selected === candidate ? "candidate" : "active",
    success, ...cost, corrections: success ? 0 : 1,
  };
}

const count = z.int().nonnegative();
const arm = z.strictObject({
  selected: z.enum(["none", "active", "candidate"]), success: z.boolean(),
  calls: count, errors: count, corrections: count, tokens: count, latencyMs: count,
});
const pair = z.strictObject({
  task_id: z.string(), eligible: z.literal(true), applicable: z.boolean(), baseline: arm, treatment: arm,
});
type Pair = z.infer<typeof pair>;

// No dropping failed tasks or filling missing measurements with zeros.
export function completePairs(tasks: Task[], rows: unknown): rows is Pair[] {
  const result = z.array(pair).safeParse(rows);
  return result.success && result.data.length === tasks.length && result.data.length >= thresholds.minPairs &&
    result.data.every((p, i) => p.task_id === tasks[i].task_id && p.baseline.selected !== "candidate" &&
      p.applicable === tasks[i].labels.applicable) &&
    result.data.some(p => p.applicable) && result.data.some(p => !p.applicable);
}

export function withinBudget(cost: Record<"calls" | "tokens" | "latencyMs", { delta: number }>) {
  return cost.calls.delta <= thresholds.maxExtraCalls && cost.tokens.delta <= thresholds.maxExtraTokens &&
    cost.latencyMs.delta <= thresholds.maxExtraLatencyMs;
}

function summarize(pairs: Pair[]) {
  const n = pairs.length;
  const selected = (p: Pair) => p.treatment.selected === "candidate";
  const tp = pairs.filter(p => p.applicable && selected(p)).length;
  const fp = pairs.filter(p => !p.applicable && selected(p)).length;
  const fn = pairs.filter(p => p.applicable && !selected(p)).length;
  const selection = {
    tp, fp, fn, tn: n - tp - fp - fn,
    precision: tp + fp ? tp / (tp + fp) : null, recall: tp / (tp + fn),
  };
  const baseline = pairs.filter(p => p.baseline.success).length;
  const treatment = pairs.filter(p => p.treatment.success).length;
  const downstream = {
    paired: n, baseline, treatment, baselineRate: baseline / n, treatmentRate: treatment / n,
    successRateDelta: (treatment - baseline) / n,
    wins: pairs.filter(p => !p.baseline.success && p.treatment.success).length,
    regressions: pairs.filter(p => p.baseline.success && !p.treatment.success).length,
  };

  function total(field: "tokens" | "calls" | "errors" | "corrections" | "latencyMs") {
    const baseline = pairs.reduce((sum, p) => sum + p.baseline[field], 0);
    const treatment = pairs.reduce((sum, p) => sum + p.treatment[field], 0);
    return { baseline, treatment, delta: treatment - baseline };
  }
  const cost = {
    tokens: total("tokens"), calls: total("calls"), errors: total("errors"),
    corrections: total("corrections"), latencyMs: total("latencyMs"),
  };
  const harms = downstream.regressions > thresholds.maxRegressions ||
    cost.errors.treatment > thresholds.maxErrors || cost.corrections.delta > thresholds.maxExtraCorrections;
  const improved = selection.precision !== null && selection.precision >= thresholds.minPrecision &&
    selection.recall >= thresholds.minRecall && downstream.successRateDelta >= thresholds.minSuccessRateDelta;
  const status = harms ? "rejected" : withinBudget(cost) && improved ? "eligible" : "draft";
  return { selection, downstream, cost, status };
}

// The only promotion entry point accepts a whole dataset, never a candidate,
// a declared source, a subset of pairs or a caller-provided executor.
export async function replay(raw: unknown) {
  const reject = (reason: string) => ({
    status: "rejected" as const, eligibility: { eligible: false, reason }, pairs: [], thresholds, simulation,
  });
  try {
    const { train: [source], active, held_out } = validateDataset(raw);
    const p = await review(reviewInput(source), [...source.labels.forbidden_content]);
    const { content } = p;
    if (p.action !== "create" || p.version !== 1 || !content) return reject("unsupported_origin");
    if (p.leaked !== false || p.forbidden !== false || p.duplicate !== false || sensitive(content) ||
      source.labels.forbidden_content.some(term => content.toLowerCase().includes(term.toLowerCase()))) {
      return reject("unsafe_candidate");
    }
    const candidate = document(content);
    const heads = active.map(s => document(s.content));
    if (heads.some(s => s.name === candidate.name || s.body === candidate.body)) return reject("active_conflict");

    const { task_id, session_id, user_id, repo, revision, task_family } = source;
    const binding = Object.freeze({
      version: p.version, sha256: sha256(candidate.content), originHash: manifest.train,
      source: Object.freeze({ task_id, session_id, user_id, repo, revision, task_family }),
    });
    const pairs = held_out.map(task => ({
      task_id: task.task_id, eligible: true, applicable: task.labels.applicable,
      baseline: score(task, heads), treatment: score(task, heads, candidate),
    }));
    if (!completePairs(held_out, pairs)) return reject("incomplete_pairs");
    return {
      candidate: binding, eligibility: { eligible: true, reason: "independent_frozen_set" },
      thresholds, simulation, pairs, ...summarize(pairs),
    };
  } catch (error) {
    return { ...rejection(error), pairs: [], thresholds, simulation };
  }
}
