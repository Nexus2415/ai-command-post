// The squadron roster (src/roster.ts): records checked in code. Pure data, no services.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bySection, ROSTER, rosterAgentFor, rosterProblems, SECTIONS, type RosterAgent } from "../src/roster.ts";
import { prPath } from "../src/tools.ts";

const ok = ROSTER[1]!;
const with_ = (patch: Partial<RosterAgent>): RosterAgent[] => ROSTER.map((a) => (a.id === ok.id ? { ...a, ...patch } : a));

test("the founding squadron is valid: four sections, six agents, caps inside the $50 budget", () => {
  assert.deepEqual(rosterProblems(ROSTER, 50), []);
  assert.match(rosterProblems(ROSTER, 15).join("\n"), /more than the \$15 monthly budget/);
  assert.match(rosterProblems(with_({ monthlyCapUsd: 1 }), 50).join("\n"), /can never start a task/);
  assert.deepEqual(Object.keys(SECTIONS), ["leadership", "production", "material", "systems"]);
  assert.equal(ROSTER.length, 6);
  assert.equal(ROSTER.reduce((s, a) => s + a.monthlyCapUsd, 0), 50);
  assert.ok(ROSTER.every((a) => a.runsOn === "claude"), "only the AI the owner has switched on");
});

test("an agent can't hold a tool its model doesn't have, or none at all", () => {
  assert.match(rosterProblems(with_({ tools: ["github.merge_pull_request"] }), 15).join("\n"), /tool github\.merge_pull_request is not one Claude has/);
  assert.match(rosterProblems(with_({ tools: [] }), 15).join("\n"), /at least one tool/);
});

test("caps can't exceed the budget, and the Inspector can't write code", () => {
  assert.match(rosterProblems(with_({ monthlyCapUsd: 20 }), 15).join("\n"), /more than the \$15 monthly budget/);
  assert.match(rosterProblems(ROSTER, 10).join("\n"), /more than the \$10/);
  assert.match(rosterProblems(with_({ monthlyCapUsd: -1 }), 15).join("\n"), /zero or more/);
  const inspector = ROSTER.find((a) => a.id === "inspector")!;
  assert.ok(!inspector.tools.some((t) => /open_pull_request|update_pull_request/.test(t)));
});

test("names and ids are unique, plain, and never a model's name; every section is staffed", () => {
  assert.match(rosterProblems([...ROSTER, { ...ok }], 99).join("\n"), /duplicate id/);
  assert.match(rosterProblems(with_({ name: "Claude Helper" }), 15).join("\n"), /clashes with a model/);
  assert.match(rosterProblems(with_({ name: "eng]ineer" }), 15).join("\n"), /name must start/);
  assert.match(rosterProblems(with_({ id: "Bad Id" }), 15).join("\n"), /id must be/);
  assert.match(rosterProblems(with_({ section: "navy" as any }), 15).join("\n"), /unknown section/);
  assert.match(rosterProblems(with_({ runsOn: "grok" as any }), 15).join("\n"), /unknown model/);
  assert.match(rosterProblems(ROSTER.filter((a) => a.section !== "material"), 15).join("\n"), /section material has no agent/);
});

test("a task title routes to a roster agent by its exact bracket name", () => {
  assert.equal(rosterAgentFor("[Engineer] Fix the page")?.id, "engineer");
  assert.equal(rosterAgentFor("  [inspector]  Check PR 12")?.id, "inspector");
  assert.equal(rosterAgentFor("[Claude] Fix the page"), null, "a model name is not a roster agent");
  assert.equal(rosterAgentFor("[Engineers] typo"), null);
  assert.equal(rosterAgentFor("Engineer without brackets"), null);
});

test("grouped by section in squadron order", () => {
  const g = bySection();
  assert.deepEqual(g.map((s) => s.name), ["Leadership", "Production", "Material", "Systems"]);
  assert.deepEqual(g.map((s) => s.agents.map((a) => a.name)), [["Commander"], ["Writer"], ["Researcher", "Quartermaster"], ["Engineer", "Inspector"]]);
});

test("the roster is protected: no agent PR can add, widen or re-cap an agent", () => {
  assert.throws(() => prPath("src/roster.ts"), /protected/);
});
