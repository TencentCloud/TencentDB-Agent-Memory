import assert from "node:assert/strict";
import test from "node:test";

import { isAgentAllowed } from "../dist/src/agent-filter.js";

test("allows all runtime agents by default", () => {
  assert.equal(isAgentAllowed("main", {}), true);
  assert.equal(isAgentAllowed(undefined, {}), true);
});

test("an empty include array leaves exclusions in effect", () => {
  assert.equal(isAgentAllowed("main", { include: [] }), true);
  assert.equal(isAgentAllowed(undefined, { include: [] }), true);
  assert.equal(isAgentAllowed("main", { include: [], exclude: ["main"] }), false);
});

for (const include of [[""], ["   "], ["", " \t "]]) {
  test(`denies all agents for include: ${JSON.stringify(include)}`, () => {
    for (const agentId of ["main", "coding-agent", undefined, " "]) {
      assert.equal(isAgentAllowed(agentId, { include }), false);
    }
  });
}

test("allows only explicitly included runtime agents", () => {
  const filter = { include: ["coding-agent"] };

  assert.equal(isAgentAllowed("coding-agent", filter), true);
  assert.equal(isAgentAllowed("main", filter), false);
  assert.equal(isAgentAllowed(undefined, filter), false);
});

test("exclusions take precedence over inclusions", () => {
  const filter = {
    include: ["coding-agent", "main"],
    exclude: ["main"],
  };

  assert.equal(isAgentAllowed("coding-agent", filter), true);
  assert.equal(isAgentAllowed("main", filter), false);
});

test("ignores empty values in filter lists", () => {
  const filter = { include: ["", "  ", "coding-agent"] };

  assert.equal(isAgentAllowed("coding-agent", filter), true);
  assert.equal(isAgentAllowed("main", filter), false);
});
