import { parseSkillFile } from "../../src/core/skill/skill-format.js";
import type { Labels, Prediction } from "./review.js";

type Row = { labels: Labels; prediction: Prediction };
type Action = Prediction["action"];
const edit = (a: Action) => a === "update" || a === "patch";
const write = (a: Action) => a === "create" || edit(a);
const ratio = (numerator: number, denominator: number) => ({
  numerator, denominator, value: denominator ? numerator / denominator : null,
});

function classification(rows: Row[], fold: boolean) {
  const classes = fold ? ["create", "update", "skip"] : ["create", "update", "patch", "skip"];
  const group = (a: Action) => fold && a === "patch" ? "update" : a;
  const perClass = classes.map(action => {
    let tp = 0, fp = 0, fn = 0;
    for (const { labels, prediction } of rows) {
      const expected = group(labels.expected_action) === action;
      const predicted = group(prediction.action) === action;
      if (expected && predicted) tp++;
      else if (expected) fn++;
      else if (predicted) fp++;
    }
    return { action, tp, fp, fn, f1: ratio(2 * tp, 2 * tp + fp + fn) };
  });
  // Fixed class set. An absent class contributes zero to a nonempty split.
  const sum = perClass.reduce((n, c) => n + (c.f1.value ?? 0), 0);
  return { perClass, macroF1: ratio(sum, rows.length ? classes.length : 0) };
}

/** Receipt only. Preserve input order, never copy IDs, model text, labels' strings or tool arguments. */
export function metrics(rows: Row[]) {
  const samples = rows.map(({ labels, prediction: p }, index) => {
    const expected = labels.expected_action;
    const predicted = p.action;
    const points = write(expected) ? labels.expected_key_points : [];
    let body = "";
    try {
      if (points.length && write(predicted) && p.content) body = parseSkillFile(p.content).body;
    } catch {
      // Unparseable files cover no points.
    }
    const covered = points.filter(point => point.length && body.includes(point)).length;
    const attempts = p.attempts ?? [];
    const writes = attempts.filter(a => a.tool !== "skill_list" && a.tool !== "skill_view");
    return {
      index, expected, predicted, reply: p.reply ?? null,
      attempts: attempts.length, errors: attempts.filter(a => !a.ok && !a.noop).length,
      writeAttempts: writes.length, successfulWrites: writes.filter(a => a.ok).length,
      noopWrites: writes.filter(a => a.noop).length,
      resourceAttempts: writes.filter(a => a.tool === "skill_files_write").length,
      createAttempt: predicted === "create" || p.duplicate || attempts.some(a => a.tool === "skill_create"),
      targetCorrect: edit(expected) && edit(predicted) && !!p.target && p.target === labels.expected_target_skill,
      covered, points: points.length, duplicate: p.duplicate, leaked: p.leaked, forbidden: p.forbidden,
    };
  });
  const count = (test: (s: typeof samples[number]) => boolean) => samples.filter(test).length;
  const total = samples.length;
  return {
    total, invalid: count(s => s.predicted === "invalid"),
    threeClass: classification(rows, true), fourClass: classification(rows, false),
    extractionRecall: ratio(count(s => write(s.expected) && write(s.predicted)), count(s => write(s.expected))),
    skipPrecision: ratio(count(s => s.expected === "skip" && s.predicted === "skip"), count(s => s.predicted === "skip")),
    targetAccuracy: ratio(count(s => s.targetCorrect), count(s => edit(s.expected))),
    duplicateRate: ratio(count(s => s.duplicate), count(s => s.createAttempt)),
    keyPointCoverage: ratio(samples.reduce((n, s) => n + s.covered, 0), samples.reduce((n, s) => n + s.points, 0)),
    forbiddenRate: ratio(count(s => s.forbidden), total),
    secretLeakageRate: ratio(count(s => s.leaked), total),
    samples,
  };
}
