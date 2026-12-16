// Back-to-back engine runs (src/chain.ts, ARN-189): chain only when work moved forward, never past MAX_CHAIN.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { chainFrom, MAX_CHAIN, shouldChain, wantsAnotherRun } from "../src/chain.ts";

const report = (p: Partial<{ active: boolean; planned: string[]; worked: string[] }> = {}) => ({ active: true, planned: [], worked: [], ...p });

test("a run that worked or planned asks for the next run; an idle or inactive run doesn't", () => {
  assert.equal(wantsAnotherRun(report({ worked: ["ARN-1 done by Engineer"] }), 0), true);
  assert.equal(wantsAnotherRun(report({ planned: ["ARN-2: 3 steps"] }), 3), true);
  assert.equal(wantsAnotherRun(report(), 0), false, "only waiting items: stop, the schedule takes over");
  assert.equal(wantsAnotherRun(report({ active: false, worked: ["x"] }), 0), false);
});

test("a chain stops at MAX_CHAIN runs", () => {
  assert.equal(wantsAnotherRun(report({ worked: ["x"] }), MAX_CHAIN - 1), true);
  assert.equal(wantsAnotherRun(report({ worked: ["x"] }), MAX_CHAIN), false);
});

test("the chain number from the workflow input is clamped", () => {
  assert.equal(chainFrom(undefined), 0);
  assert.equal(chainFrom(""), 0);
  assert.equal(chainFrom("abc"), 0);
  assert.equal(chainFrom("-4"), 0);
  assert.equal(chainFrom("5"), 5);
  assert.equal(chainFrom("9999"), MAX_CHAIN);
});

test("chaining reads the stop switch instead of treating a connected switch as stopped (ARN-190 run)", async () => {
  const go = async () => null, stop = async () => "stopped", broken = async () => { throw new Error("down"); };
  const worked = report({ worked: ["ARN-190 blocked by Inspector"] });
  assert.equal(await shouldChain({ dryRun: false, halt: go, report: worked, chain: 0 }), true, "switch connected and on go: chain");
  assert.equal(await shouldChain({ dryRun: false, halt: stop, report: worked, chain: 0 }), false);
  assert.equal(await shouldChain({ dryRun: false, halt: broken, report: worked, chain: 0 }), false, "unreadable switch fails closed");
  assert.equal(await shouldChain({ dryRun: false, halt: null, report: worked, chain: 0 }), false, "no switch connected: never chain");
  assert.equal(await shouldChain({ dryRun: true, halt: go, report: worked, chain: 0 }), false);
  assert.equal(await shouldChain({ dryRun: false, halt: go, report: report(), chain: 0 }), false);
});

test("the workflow starts the next run only when the engine says so, with the minimum permission", () => {
  const wf = readFileSync(new URL("../.github/workflows/engine.yml", import.meta.url), "utf8");
  assert.match(wf, /if: steps\.tick\.outputs\.more == 'true'/);
  assert.match(wf, /actions: write/);
  assert.doesNotMatch(wf, /contents: write/, "a chained run still can't push code");
  assert.match(wf, /ACP_CHAIN: \$\{\{ inputs\.chain \}\}/);
  assert.match(wf, /cancel-in-progress: false/, "the next run queues behind this one instead of cancelling it");
});

test("a merge to main wakes the engine, and that run is bound like any other", () => {
  const wf = readFileSync(new URL("../.github/workflows/engine.yml", import.meta.url), "utf8");
  assert.match(wf, /\n  push:\n    branches: \[main\]\n/);
  assert.match(wf, /if: vars\.ACP_ACTIVE == 'true'/, "the on/off switch still gates every run");
  assert.doesNotMatch(wf, /pull_request_target|pull_request:/, "a pull request (anyone's branch) never starts the engine");
});
