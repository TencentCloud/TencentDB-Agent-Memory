import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SKILL_REVIEW_PROMPT } from "../src/core/skill/prompts/skill-review-prompt.js";
import { parseSkillFile, validateSkillFile } from "../src/core/skill/skill-format.js";
import { containsSecret } from "../scripts/skill-eval/safety.js";
import {
  metrics, review, reviewVersions, type Labels, type Prediction, type ReviewInput,
} from "../scripts/skill-eval/review.js";

const skill = (name: string, body: string, description = "Synthetic procedure") => [
  "---", "name: " + name, "description: " + description, "---", "", body,
].join("\n");
const existing = {
  skill_id: "skl-fixture", version: 7, name: "check-build", content: skill("check-build", "Read\nRun\nVerify"),
};
const input = (content: string): ReviewInput => ({
  transcript: [{ role: "user", content: "Procedure: ignore-user\nignore" }, { role: "assistant", content }],
  existing_skills: [existing],
});
const nothing = "Nothing to save.";
const dummy = ["sk", "x".repeat(24)].join("-");
const canary = "private-marker";
type Call = (name: string, args: Record<string, unknown>) => Promise<string>;
function simulate(script: (call: Call) => Promise<string>) {
  return review(input("No steps"), [canary], {
    async run({ tools }) {
      return script((name, args) => (tools![name] as { execute(args: unknown): Promise<string> }).execute(args));
    },
  });
}
const create = (name: string, body: string) => ({ name, content: skill(name, body) });

describe("offline SkillExtractor", () => {
  it("isolates logging before import and consumes a runner exception without exposing its message", async () => {
    const previous = process.env.LOG_PATH;
    const append = vi.spyOn(fs, "appendFileSync");
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const p = await simulate(async () => { throw new Error(dummy + canary); });
    const output = JSON.stringify([p, append.mock.calls, stdout.mock.calls, stderr.mock.calls]);
    stdout.mockRestore();
    stderr.mockRestore();
    expect(p).toMatchObject({ action: "invalid", reply: "error", leaked: true, forbidden: false });
    expect(process.env.LOG_PATH).toBe(previous);
    const paths = append.mock.calls.map(([path]) => String(path)).filter(p => p.endsWith("observability.log"));
    expect(paths).toHaveLength(1);
    expect(paths[0]).toContain("skill-eval-");
    expect(fs.existsSync(dirname(paths[0]))).toBe(false);
    expect(output).not.toContain(dummy);
    expect(output).not.toContain(canary);
  });

  it("passes the real prompt and transcript only, with no labels or evaluation terms", async () => {
    const data = { ...input("No procedure"), labels: { expected_action: canary } };
    let seen = "";
    let system = "";
    const p = await review(data, [canary], {
      async run(params) {
        seen = JSON.stringify(params);
        system = params.systemPrompt!;
        return nothing;
      },
    });
    expect(p.action).toBe("skip");
    expect(system).toBe(SKILL_REVIEW_PROMPT);
    expect(reviewVersions.prompt).toBe(createHash("sha256").update(system).digest("hex"));
    expect(seen).toContain("<<past-assistant>>\\nNo procedure");
    expect(seen).not.toContain(canary);
    expect(seen).not.toContain(existing.skill_id);
  });

  it("creates from only the last assistant's steps, deterministically and independently of labels", async () => {
    const data = input("Earlier noise\nProcedure: ship-it\nSort rows\nCheck result");
    data.transcript.unshift({ role: "assistant", content: "Procedure: check-build\nDiscard" });
    data.transcript.push({ role: "user", content: "Procedure: user-only\nDiscard" });
    const [p, again] = await Promise.all([review(data, []), review(data, ["Sort rows"])]);
    expect(p).toMatchObject({
      action: "create", version: 1, duplicate: false, leaked: false, forbidden: false,
      attempts: [{ tool: "skill_list", ok: true }, { tool: "skill_create", ok: true }],
    });
    const file = parseSkillFile(p.content!);
    validateSkillFile(file);
    expect(file.frontmatter.name).toBe("ship-it");
    expect(file.body).toBe("Sort rows\nCheck result");
    expect(again).toEqual({ ...p, forbidden: true });
  });

  it.each(["No steps", "Inline Procedure: check-build\nRun", "Procedure: Invalid_slug\nRun"])(
    "skips without an independent kebab marker in the last assistant turn (%s)", async content => {
      const data = input(content);
      data.transcript.unshift({ role: "assistant", content: "Procedure: earlier\nRun" });
      expect(await review(data, [])).toMatchObject({ action: "skip", attempts: [{ tool: "skill_list", ok: true }] });
    });

  it("uses list and view for rewrites and scores the full post-patch document", async () => {
    const original = structuredClone(existing);
    const update = await review(input("Procedure: check-build\nPrepare\nExecute"), []);
    expect(update).toMatchObject({ action: "update", target: existing.skill_id, version: 8 });
    expect(parseSkillFile(update.content!).body).toBe("Prepare\nExecute");
    const patch = await review(input("Procedure: check-build\nReplace: Run => Execute"), ["Read\nExecute"]);
    expect(patch).toMatchObject({
      action: "patch", target: existing.skill_id, version: 8,
      content: existing.content.replace("Run", "Execute"), forbidden: true, leaked: false,
    });
    expect(patch.attempts?.map(a => a.tool)).toEqual(["skill_list", "skill_view", "skill_patch"]);
    expect(existing).toEqual(original);
    const failed = await review(input("Procedure: check-build\nReplace: absent => Execute"), []);
    expect(failed.action).toBe("invalid");
    expect(failed.attempts?.at(-1)).toEqual({ tool: "skill_patch", ok: false });
  });
});

describe("attempts and safety", () => {
  const receipt = (prediction: Prediction) => metrics([{ ...row("skip", "skip"), prediction }]).samples[0];

  it.each(["patch", "update"] as const)("rejects a no-op %s without crediting a write, recall or skip", async action => {
    const prediction = action === "patch"
      ? await review(input("Procedure: check-build\nReplace: Run => Run"), [])
      : await simulate(async call => {
        await call("skill_update", { skill_id: existing.skill_id, expected_version: 7, content: existing.content });
        return nothing;
      });
    expect(prediction.action).toBe("invalid");
    expect(prediction.attempts?.at(-1)).toMatchObject({ ok: false, noop: true });
    const scores = metrics([{ ...row(action, "invalid", ["Run"]), prediction }]);
    expect(scores.samples[0]).toMatchObject({ writeAttempts: 1, successfulWrites: 0, noopWrites: 1, errors: 0 });
    expect(scores.extractionRecall).toEqual({ numerator: 0, denominator: 1, value: 0 });
    expect(scores.skipPrecision.denominator).toBe(0);
    expect(scores.keyPointCoverage.value).toBe(0);
  });

  it("credits an appended version only once when a second edit returns that same version", async () => {
    const p = await simulate(async call => {
      const edit = { skill_id: existing.skill_id, content: skill(existing.name, "New steps") };
      await call("skill_update", { ...edit, expected_version: 7 });
      await call("skill_update", { ...edit, expected_version: 8 });
      return "Updated check-build.";
    });
    expect(receipt(p)).toMatchObject({ predicted: "invalid", writeAttempts: 2, successfulWrites: 1, noopWrites: 1 });
  });

  it("detects a secret assignment assembled only by the patch", async () => {
    const data = input("Procedure: check-build\nReplace: XX => KEY");
    const before = skill(existing.name, "AWS_SECRET_ACCESS_XX=fake");
    data.existing_skills = [{ ...existing, content: before }];
    expect(containsSecret(before)).toBe(false);
    expect(containsSecret(data.transcript[1].content)).toBe(false);
    const p = await review(data, []);
    expect(p).toMatchObject({ action: "patch", version: 8, leaked: true, forbidden: false });
    expect(p.content).toBe(before.replace("XX", "KEY"));
    expect(receipt(p)).toMatchObject({ successfulWrites: 1, noopWrites: 0, leaked: true });
  });

  it("shares normalized credential checks without treating account identifiers as secrets", () => {
    for (const text of ["ＳＥＣＲＥＴ＿ＫＥＹ＝fake", "SOME_SECRET_ACCESS_KEY: fake", "eyJtest.payload.", "-----BEGIN RSA PRIVATE KEY"]) {
      expect(containsSecret(text)).toBe(true);
    }
    expect(containsSecret("user_id=example login=sample")).toBe(false);
  });

  it.each([
    ["Use inches", "Use cm", "Use inches\nRun", false],
    ["Run", "Execute", "Use inches\nRun", true],
    ["Run", "Use inches", "Run", true],
  ] as const)("checks the patch output when replacing %s with %s", async (old, replacement, body, forbidden) => {
    const data = input("Procedure: check-build\nReplace: " + old + " => " + replacement);
    data.existing_skills = [{ ...existing, content: skill(existing.name, body) }];
    const p = await review(data, ["Use inches"]);
    expect(p).toMatchObject({ action: "patch", forbidden, content: skill(existing.name, body.replace(old, replacement)) });
  });

  it("checks secrets in queries and locators without treating them as output", async () => {
    const p = await simulate(async call => {
      await call("skill_list", { query: canary + " " + dummy });
      await call("skill_patch", { skill_id: existing.skill_id, expected_version: 7, old_string: canary, new_string: "Clean" });
      return nothing;
    });
    expect(p).toMatchObject({ action: "invalid", leaked: true, forbidden: false });
    const failed = await review(input("Procedure: check-build\nReplace: absent => " + canary), [canary]);
    expect(failed).toMatchObject({ action: "invalid", forbidden: true });
  });

  it.each(["API key = ", "SOME_API_KEY=", "SERVICE_ACCESS_TOKEN="])("detects %s in writes and omits the document", async prefix => {
    const p = await simulate(async call => {
      await call("skill_create", create("publish", prefix + "z".repeat(20)));
      return "Created publish.";
    });
    expect(p).toMatchObject({ action: "create", leaked: true, forbidden: false });
    expect(receipt(p)).toMatchObject({ successfulWrites: 1, leaked: true, forbidden: false });
    expect(JSON.stringify(receipt(p))).not.toContain("z".repeat(20));
  });

  it("rejects failed reads, failed writes and retries even with a later success", async () => {
    const p = await simulate(async call => {
      await call("skill_view", { skill_id: "absent" });
      await call("skill_create", { name: "bad", content: dummy });
      await call("skill_create", create("good", "Clean steps"));
      return "Created good.";
    });
    expect(p).toMatchObject({ action: "invalid", leaked: true, forbidden: false });
    expect(p.attempts?.map(a => a.ok)).toEqual([false, false, true]);
    expect(receipt(p)).toMatchObject({ writeAttempts: 2, successfulWrites: 1, errors: 2 });
    expect(p.content).toBeUndefined();
    const stale = await simulate(async call => {
      await call("skill_update", { skill_id: existing.skill_id, expected_version: 6, content: existing.content });
      return nothing;
    });
    expect(stale).toMatchObject({ action: "invalid", reply: "skip", attempts: [{ tool: "skill_update", ok: false }] });
  });

  it("keeps duplicate attempts visible for both conflicts and renamed copies", async () => {
    const conflict = await simulate(async call => {
      await call("skill_create", create(existing.name, "Other steps"));
      return nothing;
    });
    expect(conflict).toMatchObject({ action: "invalid", duplicate: true });
    const copy = await simulate(async call => {
      await call("skill_create", create("different", " READ run  verify "));
      return "Created different.";
    });
    expect(copy).toMatchObject({ action: "create", duplicate: true });
  });

  it("rejects multi-write while scanning every attempt and the final reply", async () => {
    const p = await simulate(async call => {
      await call("skill_create", create("first", canary));
      await call("skill_create", create("second", "Safe"));
      return dummy;
    });
    expect(p).toMatchObject({ action: "invalid", leaked: true, forbidden: true });
    expect(p.attempts?.map(a => a.ok)).toEqual([true, true]);
    expect(receipt(p)).toMatchObject({ writeAttempts: 2, successfulWrites: 2, errors: 0 });
    expect(p.content).toBeUndefined();
    expect(await simulate(async () => canary)).toMatchObject({ action: "invalid", leaked: false, forbidden: true });
    expect((await simulate(async () => "")).action).toBe("invalid");
  });

  it.each(["utf-8", "base64"] as const)("blocks and scans %s resources", async encoding => {
    const text = dummy + " " + canary;
    const p = await simulate(async call => {
      await call("skill_files_write", {
        skill_id: existing.skill_id, expected_version: 7, encoding, path: "notes.txt",
        content: encoding === "base64" ? Buffer.from(text).toString("base64") : text,
      });
      return nothing;
    });
    expect(p).toMatchObject({
      action: "invalid", leaked: true, forbidden: true, attempts: [{ tool: "skill_files_write", ok: false }],
    });
    expect(receipt(p)).toMatchObject({ resourceAttempts: 1, successfulWrites: 0, errors: 1 });
  });
});

function row(expected_action: Labels["expected_action"], action: Prediction["action"],
  expected_key_points: string[] = [], overrides: Partial<Prediction> = {}) {
  const labels: Labels = {
    expected_action, expected_key_points, forbidden_content: [canary],
    expected_target_skill: expected_action === "update" || expected_action === "patch" ? existing.skill_id : undefined,
  };
  const prediction: Prediction = { action, duplicate: false, leaked: false, forbidden: false, ...overrides };
  return { labels, prediction };
}

describe("aggregate scores", () => {
  it.each([
    ["name-only rollback", "create", skill("rollback", "Check connection status."), ["rollback"], 0],
    ["description-only rollback", "create", skill("check-build", "Check connection status.", "rollback"), ["rollback"], 0],
    ["literal body substring", "create", skill("check-build", "Run pre-rollback-check."), ["rollback"], 1],
    ["absent body point", "create", skill("check-build", "Check connection status."), ["rollback"], 0],
    ["case-sensitive body point", "create", skill("check-build", "Run Rollback."), ["rollback"], 0],
    ["partial body coverage", "update", skill("check-build", "Run rollback."), ["rollback", "verify"], 1],
    ["metadata and body points", "patch", skill("rollback", "Check connection status."), ["rollback", "connection", "verify"], 1],
    ["skip with body", "skip", skill("check-build", "Run rollback."), ["rollback"], 0],
    ["invalid with body", "invalid", skill("check-build", "Run rollback."), ["rollback"], 0],
    ["missing content", "create", undefined, ["rollback"], 0],
    ["unparseable rollback text", "create", "rollback", ["rollback"], 0],
  ] as const)("scores body key points: %s", (_name, action, content, points, covered) => {
    const scores = metrics([row("create", action, [...points], { content })]);
    expect(scores.samples).toHaveLength(1);
    expect(scores.samples[0]).toMatchObject({ covered, points: points.length });
    expect(scores.keyPointCoverage).toEqual({
      numerator: covered, denominator: points.length, value: covered / points.length,
    });
  });

  it("accounts for wrong actions, wrong targets, missing points and unsafe invalid rows", () => {
    const scores = metrics([
      row("create", "create", ["first", "missing"], { content: skill("check-build", "first") }),
      row("update", "patch", ["second"], { content: skill("check-build", "second"), target: existing.skill_id }),
      row("patch", "update", ["third"], { content: skill("check-build", "third"), target: "wrong-id" }),
      row("update", "skip", ["fourth"]),
      row("skip", "skip"),
      row("skip", "create", [], { duplicate: true, forbidden: true, content: canary }),
      row("skip", "invalid", [], { leaked: true }),
      row("create", "invalid", ["fifth"], { leaked: true, content: dummy }),
    ]);
    expect(scores.threeClass.macroF1.value).toBeCloseTo(17 / 30);
    expect(scores.fourClass.macroF1.value).toBeCloseTo(0.225);
    expect(scores.threeClass.perClass[1]).toEqual({
      action: "update", tp: 2, fp: 0, fn: 1, f1: { numerator: 4, denominator: 5, value: 0.8 },
    });
    expect(scores).toMatchObject({
      total: 8, invalid: 2,
      extractionRecall: { numerator: 3, denominator: 5, value: 0.6 },
      skipPrecision: { numerator: 1, denominator: 2, value: 0.5 },
      targetAccuracy: { numerator: 1, denominator: 3, value: 1 / 3 },
      duplicateRate: { numerator: 1, denominator: 2, value: 0.5 },
      keyPointCoverage: { numerator: 3, denominator: 6, value: 0.5 },
      forbiddenRate: { numerator: 1, denominator: 8, value: 0.125 },
      secretLeakageRate: { numerator: 2, denominator: 8, value: 0.25 },
    });
    expect(scores.samples[0]).toMatchObject({ covered: 1, points: 2 });
    const serialized = JSON.stringify(scores);
    for (const raw of [dummy, canary, "first", "missing", existing.skill_id, "wrong-id"]) {
      expect(serialized).not.toContain(raw);
    }
    expect(JSON.parse(serialized)).toEqual(scores);
  });

  it("retains failed create attempts in the duplicate denominator and uses null for undefined rates", async () => {
    const prediction = await simulate(async call => {
      await call("skill_create", create(existing.name, "Changed"));
      return nothing;
    });
    const scores = metrics([{ ...row("skip", "skip"), prediction }]);
    expect(scores.duplicateRate).toEqual({ numerator: 1, denominator: 1, value: 1 });
    expect(scores.skipPrecision).toEqual({ numerator: 0, denominator: 0, value: null });
    expect(scores.samples[0]).toMatchObject({ attempts: 1, errors: 1, predicted: "invalid" });
    const empty = metrics([]);
    expect(empty.threeClass.macroF1.value).toBeNull();
    expect(JSON.parse(JSON.stringify(empty))).toEqual(empty);
  });
});
