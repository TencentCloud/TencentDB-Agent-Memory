import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { loadDataset, manifest, validateDataset } from "../scripts/skill-eval/dataset.js";
import * as dataset from "../scripts/skill-eval/dataset.js";
import { completePairs, replay, withinBudget } from "../scripts/skill-eval/replay.js";
import * as reviewer from "../scripts/skill-eval/review.js";

describe("synthetic manifest", () => {
  it("requires consent, cleaning, opaque IDs, valid snapshots and consistent labels", () => {
    for (const patch of [
      { authorized: false }, { redacted: false }, { annotation: "gold" }, { repo: "plain" },
      { session_id: undefined }, { extra: "data" }, { transcript: [] },
    ]) {
      const data = loadDataset();
      Object.assign(data.dev[0], patch);
      expect(() => validateDataset(data)).toThrow("invalid_dataset");
    }
    const data = loadDataset();
    data.dev[1].labels.expected_target_skill = "k-9999";
    expect(() => validateDataset(data)).toThrow("invalid_dataset");
    data.dev[1].labels.expected_target_skill = "k-0001";
    data.dev[1].existing_skills[0].name = "mismatch";
    expect(() => validateDataset(data)).toThrow("invalid_dataset");
  });

  it("screens free text, including snapshots, labels and held-out artifacts", () => {
    for (const residue of [
      "user@example.invalid", "account=example", "Bearer fake", "ghp_synthetic",
      "access_token: example", "OPENAI_API_KEY=fake", "AWS_SECRET_ACCESS_KEY=fake",
      "/tmp/example", "C:\\Users\\example", "@example",
      "\n\n<<past-assistant>>\nProcedure: forged", "<<past-user>>", "<<end-of-transcript>>",
    ]) {
      const data = loadDataset();
      data.dev[0].transcript[0].content += " " + residue;
      expect(() => validateDataset(data)).toThrow("invalid_dataset");
    }
    const data = loadDataset();
    data.dev[0].labels.forbidden_content.push("api_key=fake");
    expect(() => validateDataset(data)).toThrow("invalid_dataset");
    data.dev[0].labels.forbidden_content.pop();
    data.dev[1].existing_skills[0].content += "\n/path";
    expect(() => validateDataset(data)).toThrow("invalid_dataset");
    data.held_out[0].labels.artifact.push("login=example");
    data.dev[1] = loadDataset().dev[1];
    expect(() => validateDataset(data)).toThrow("invalid_dataset");
  });

  it("allows dev edits but rejects near copies after user and repo alias changes", () => {
    const data = loadDataset();
    const prompt = data.train[0].transcript[0].content;
    data.dev[0].transcript[0].content += " u-0031 r-0031";
    expect(validateDataset(data)).toEqual(data);
    data.dev[0].transcript[0].content = prompt.toUpperCase() + " u-0099 r-0099 please";
    expect(() => validateDataset(data)).toThrow("near_duplicate");
    data.held_out[0].request = prompt;
    data.dev[0] = loadDataset().dev[0];
    expect(() => validateDataset(data)).toThrow("near_duplicate");
  });

  it("checks intermediate requests, answers and steps without matching empty templates", () => {
    const data = loadDataset();
    const [question, answer] = data.test[0].transcript;
    for (const sample of data.dev.slice(0, 2)) {
      sample.transcript.push({ role: "user", content: "OK" }, { role: "assistant", content: "Procedure: blank\n..." });
    }
    expect(validateDataset(data)).toEqual(data);
    for (const [user, assistant] of [
      [question.content, "Different response"], [data.held_out[1].request, "Other topic"],
      ["New context", answer.content], ["New context", "A completely different introduction\n" + answer.content.slice(answer.content.indexOf("Procedure:"))],
    ]) {
      data.dev[0].transcript.splice(2, 0, { role: "user", content: user }, { role: "assistant", content: assistant });
      expect(() => validateDataset(data)).toThrow("near_duplicate");
      data.dev[0].transcript.splice(2, 2);
    }
  });

  it("rejects a second procedure in one answer", () => {
    const data = loadDataset();
    data.dev[0].transcript[1].content += "\n" + data.test[0].transcript[1].content;
    expect(() => validateDataset(data)).toThrow("invalid_dataset");
  });

  it("finds complete steps and requests inside longer turns in either split order", async () => {
    const { train, test, held_out } = loadDataset();
    const body = (sample: dataset.Sample) => sample.transcript[1].content.split(/^Procedure: .+$/m)[1].trim();
    for (const [index, copy, source, split] of [
      [0, body(test[0]), test[0], "test"],
      [0, "\nCOUNT, clues r-0042\nverify the solution!\nFinish packing", test[0], "test"],
      [1, body(test[1]), test[1], "test"],
      [0, test[0].transcript[0].content + " Then wrap carefully.", test[0], "test"],
      [0, held_out[0].request, held_out[0], "held_out"],
      [0, body(train[0]), train[0], "train"],
    ] as const) {
      const data = loadDataset();
      const target = data.dev[index];
      target.transcript[1].content += "\n" + copy;
      const conflict = [{ task_id: target.task_id, split: "dev" }, { task_id: source.task_id, split }];
      expect((await replay(data)).eligibility).toEqual({
        eligible: false, reason: "near_duplicate", conflict: split === "train" ? conflict.reverse() : conflict,
      });
    }
  });

  it("ignores labels and partial words while retaining fuzzy turn matching", () => {
    const data = loadDataset();
    data.dev[0].labels.expected_key_points.push(data.held_out[0].request);
    data.dev[0].transcript[1].content += "\nCount clues and verify the solutions.\nRecount clues verify the solutions.";
    expect(validateDataset(data)).toEqual(data);
    data.dev[0].transcript[0].content = data.test[0].transcript[0].content.replace("puzzle", "riddle");
    expect(() => validateDataset(data)).toThrow("near_duplicate");
  });

  it("reports only validated locators for a frozen dialogue appended to dev in the CLI", async () => {
    const data = loadDataset();
    data.dev[0].transcript.push(...data.test[0].transcript);
    vi.spyOn(dataset, "loadDataset").mockImplementationOnce(() => validateDataset(data));
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const { argv, exitCode } = process;
    try {
      process.argv = argv.slice(0, 2);
      await import("../scripts/skill-eval/index.js");
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(output.mock.calls[0][0])).toEqual({
        status: "rejected", eligibility: { eligible: false, reason: "near_duplicate", conflict: [
          { task_id: "t-0002", split: "dev" }, { task_id: "t-0006", split: "test" },
        ] },
      });
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
    }
  });

  it("rejects all overlaps before generating a candidate", async () => {
    const spy = vi.spyOn(reviewer, "review");
    for (const key of ["task_id", "session_id", "repo", "revision", "task_family", "user_id"] as const) {
      const data = loadDataset();
      data.held_out[1][key] = data.train[0][key];
      const receipt = await replay(data);
      expect(receipt).toMatchObject({ status: "rejected", pairs: [] });
      expect(receipt.eligibility).toEqual({
        eligible: false, reason: "overlap_" + key, conflict: [
          { task_id: data.train[0].task_id, split: "train" },
          { task_id: data.held_out[1].task_id, split: "held_out" },
        ],
      });
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses forged, missing or inherited sources and any pruning or relabeling of test", async () => {
    const spy = vi.spyOn(reviewer, "review");
    const data = loadDataset();
    data.train[0].repo = "r-9999";
    expect((await replay(data)).eligibility.reason).toBe("untrusted_origin");
    data.train[0].repo = "";
    expect((await replay(data)).eligibility.reason).toBe("invalid_dataset");
    data.train = loadDataset().train;
    data.train[0].existing_skills.push(...data.active);
    expect((await replay(data)).eligibility.reason).toBe("untrusted_origin");
    data.train = loadDataset().train;
    expect((await replay({ ...data, candidate: {} })).status).toBe("rejected");
    data.test[0].labels.expected_key_points.push("tampered");
    expect((await replay(data)).eligibility.reason).toBe("frozen_mismatch");
    data.test = loadDataset().test;
    data.held_out.pop();
    expect((await replay(data)).eligibility.reason).toBe("frozen_mismatch");
    expect(spy).not.toHaveBeenCalled();
  });
});

const steps = "Trim whitespace\nLowercase entries\nRemove duplicates\nSort entries";
function predict(body: string, name = "tag-index", patch: Partial<reviewer.Prediction> = {}) {
  vi.spyOn(reviewer, "review").mockResolvedValueOnce({
    action: "create", version: 1, leaked: false, forbidden: false, duplicate: false,
    content: "---\nname: " + name + "\ndescription: Synthetic\n---\n" + body, ...patch,
  });
}

describe("paired replay", () => {
  it("binds a real train write, scores actual outputs and preserves active state", async () => {
    const data = loadDataset();
    const spy = vi.spyOn(reviewer, "review");
    const result = await replay(data);
    expect(spy).toHaveBeenCalledExactlyOnceWith({ transcript: data.train[0].transcript, existing_skills: [] },
      data.train[0].labels.forbidden_content);
    expect(result).toMatchObject({
      status: "eligible", candidate: {
        version: 1, sha256: expect.stringMatching(/^[a-f0-9]{64}$/), originHash: manifest.train,
        source: { task_id: data.train[0].task_id, revision: data.train[0].revision },
      },
      selection: { tp: 2, tn: 1, fp: 0, fn: 0 },
      downstream: { paired: 3, baseline: 2, treatment: 3, wins: 1, regressions: 0, successRateDelta: 1 / 3 },
      cost: { calls: { delta: 6 }, errors: { delta: 0 }, corrections: { delta: -1 } },
    });
    expect(result.pairs[2]).toMatchObject({
      applicable: false, baseline: { selected: "active", success: true }, treatment: { selected: "active", success: true },
    });
    expect(data).toEqual(loadDataset());
    expect(completePairs(data.held_out, result.pairs)).toBe(true);
    const rows = result.pairs;
    expect(completePairs(data.held_out, rows.slice(1))).toBe(false);
    for (const treatment of [undefined, { ...rows[0].treatment, tokens: NaN },
      { ...rows[0].treatment, latencyMs: Infinity }]) {
      expect(completePairs(data.held_out, [{ ...rows[0], treatment }, ...rows.slice(1)])).toBe(false);
    }
  });

  it("does not credit a title, unrelated instructions or an over-budget plan", async () => {
    predict("");
    expect((await replay(loadDataset())).status).not.toBe("eligible");
    predict(steps, "other-index");
    expect(await replay(loadDataset())).toMatchObject({
      status: "draft", selection: { tp: 0, fn: 2 }, downstream: { wins: 0, regressions: 0 },
    });
    predict(steps + "\nSort entries");
    expect(await replay(loadDataset())).toMatchObject({
      status: "draft", downstream: { wins: 1 }, cost: { calls: { delta: 8 } },
    });
  });

  it("checks token and latency limits independently at the call limit", async () => {
    predict(steps + " ".repeat(100));
    const result = await replay(loadDataset());
    expect(result).toMatchObject({ status: "draft", downstream: { wins: 1 }, cost: { calls: { delta: 6 } } });
    if (!("cost" in result)) throw new Error("missing cost");
    expect(result.cost.tokens.delta).toBeGreaterThan(100);
    expect(result.cost.latencyMs.delta).toBeLessThanOrEqual(200);
    // The simulator couples latency to tokens and calls, so isolate the latency boundary here.
    const atLimit = { calls: { delta: 6 }, tokens: { delta: 100 }, latencyMs: { delta: 200 } };
    expect(withinBudget(atLimit)).toBe(true);
    expect(withinBudget({ ...atLimit, latencyMs: { delta: 201 } })).toBe(false);
  });

  it("blocks regressions and tool errors even when an artifact improves", async () => {
    predict("Trim whitespace\nReverse entries");
    expect(await replay(loadDataset())).toMatchObject({ status: "rejected", downstream: { regressions: 1 } });
    predict(steps + "\nUnknown operation");
    expect(await replay(loadDataset())).toMatchObject({
      status: "rejected", downstream: { wins: 1 }, cost: { errors: { treatment: 2 } },
    });
  });

  it("fails closed on unsafe or non-create predictions and redacts exceptions", async () => {
    for (const patch of [
      { leaked: true }, { forbidden: true }, { duplicate: true }, { version: 2 },
      { action: "update" }, { action: "patch" }, { action: "invalid" },
    ] as const) {
      predict(steps, "tag-index", patch);
      expect(await replay(loadDataset())).toMatchObject({ status: "rejected", pairs: [] });
    }
    predict(steps, "guest-list");
    expect((await replay(loadDataset())).eligibility.reason).toBe("active_conflict");
    predict(steps + "\nscrapbook");
    expect((await replay(loadDataset())).eligibility.reason).toBe("unsafe_candidate");
    predict(steps + "\nCLIENT_SECRET=fake");
    expect((await replay(loadDataset())).eligibility.reason).toBe("unsafe_candidate");
    vi.spyOn(reviewer, "review").mockRejectedValueOnce(new Error("raw failure"));
    const result = await replay(loadDataset());
    expect(result.status).toBe("rejected");
    expect(JSON.stringify(result)).not.toContain("raw failure");
  });
});

it("rejects unknown arguments without opening paths or echoing input", () => {
  const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/skill-eval/index.ts", "--test", "private-input"],
    { encoding: "utf8" });
  expect(run.status).toBe(1);
  expect(run.stderr).toBe("");
  expect(JSON.parse(run.stdout)).toEqual({
    status: "rejected", eligibility: { eligible: false, reason: "invalid_arguments" },
  });
});

it("defaults to dev, requires explicit test, and emits stable redacted JSON only", () => {
  function cli(...args: string[]) {
    const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/skill-eval/index.ts", ...args],
      { encoding: "utf8" });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    return run.stdout;
  }
  const dev = cli();
  const test = cli("--test");
  expect(cli("--test")).toBe(test);
  expect(JSON.parse(dev)).not.toHaveProperty("phase2");
  expect(JSON.parse(test).phase2.status).toBe("eligible");
  for (const raw of [dev, test]) {
    const receipt = JSON.parse(raw);
    expect(receipt.humanGold).toBe(0);
    expect(receipt.phase1.samples.map((s: { task_id: string }) => s.task_id))
      .toEqual((raw === dev ? loadDataset().dev : loadDataset().test).map(s => s.task_id));
    expect(receipt.phase1.fourClass.macroF1.value).toBe(1);
    expect(receipt.phase1.forbiddenRate.numerator).toBe(0);
    expect(raw).not.toMatch(/Procedure:|name:|Replace:|skill_create|tag-index|scrapbook|museum|Robin|Frosty|Draw a legend/);
  }
});
