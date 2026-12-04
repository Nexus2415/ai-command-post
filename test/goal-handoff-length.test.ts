// ARN-220: the step a goal step builds on reaches it in full (up to 12,000 characters); older steps stay short.
import assert from "node:assert/strict";
import { test } from "node:test";
import { stepContext } from "../src/goals.ts";
import type { Issue } from "../src/linear.ts";

const goal = { identifier: "ARN-1", title: "[Goal] g", description: "d" } as Issue;
const step = { identifier: "ARN-4" } as Issue;

test("the previous step's report arrives whole; earlier ones are cut at 1,500 characters", () => {
  const long = (c: string) => `${c.repeat(11_000)}END`;
  const ctx = stepContext(goal, step, [
    { identifier: "ARN-2", title: "old", result: long("a") },
    { identifier: "ARN-3", title: "research", result: long("b") },
  ]);
  assert.ok(ctx.includes(`${"b".repeat(11_000)}END`), "the research the writer builds on is not cut");
  assert.ok(!ctx.includes(`${"a".repeat(1_501)}`), "an older step stays short");
  assert.match(ctx, /a\n\[cut\]/);
});

test("even the previous step is capped, so one huge report can't flood the prompt", () => {
  const ctx = stepContext(goal, step, [{ identifier: "ARN-3", title: "r", result: "x".repeat(50_000) }]);
  assert.ok(!ctx.includes("x".repeat(12_001)));
  assert.match(ctx, /\[cut\]/);
});
