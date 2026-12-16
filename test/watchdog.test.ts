// ARN-239: the watchdog restarts a dead engine run, at $0, and only within its limits. Pure decision; no GitHub calls.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { prPath } from "../src/tools.ts";
import { ENGINE_TIMEOUT_MINUTES, MAX_RECENT_FAILURES, watchdogDecision, type WatchdogInput } from "../src/watchdog.ts";

const dead: WatchdogInput = { active: true, conclusion: "failure", minutesRan: 3, busy: false, recentFailures: 1 };

test("a failed run is restarted", () => {
  assert.equal(watchdogDecision(dead).restart, true);
});

test("a run that hit its time limit is restarted, whether GitHub says timed_out or cancelled", () => {
  assert.equal(watchdogDecision({ ...dead, conclusion: "timed_out", minutesRan: 25 }).restart, true);
  assert.equal(watchdogDecision({ ...dead, conclusion: "cancelled", minutesRan: ENGINE_TIMEOUT_MINUTES }).restart, true);
});

test("a run a person cancelled stays cancelled", () => {
  const d = watchdogDecision({ ...dead, conclusion: "cancelled", minutesRan: 4 });
  assert.equal(d.restart, false);
  assert.match(d.reason, /a person stopped it/);
});

test("a successful or unknown run is never restarted", () => {
  for (const conclusion of ["success", "skipped", "neutral", "", "action_required"]) assert.equal(watchdogDecision({ ...dead, conclusion }).restart, false, conclusion);
});

test("no restart while another engine run is queued or running", () => {
  assert.equal(watchdogDecision({ ...dead, busy: true }).restart, false);
});

test("no restart when the engine is off", () => {
  assert.equal(watchdogDecision({ ...dead, active: false }).restart, false);
});

test("repeated failures stop the watchdog: a person looks instead of a restart loop", () => {
  assert.equal(watchdogDecision({ ...dead, recentFailures: MAX_RECENT_FAILURES - 1 }).restart, true);
  const d = watchdogDecision({ ...dead, recentFailures: MAX_RECENT_FAILURES });
  assert.equal(d.restart, false);
  assert.match(d.reason, /needs a person/);
  assert.equal(watchdogDecision({ ...dead, recentFailures: Number.NaN }).restart, false, "unreadable history fails closed");
});

test("the workflow waits out the claim lease, re-checks before starting, calls no model and agents can't edit it", () => {
  const yml = readFileSync(new URL("../.github/workflows/engine-watchdog.yml", import.meta.url), "utf8");
  assert.match(yml, /workflows: \["Engine tick"\]/);
  assert.match(yml, /sleep 18[0-9]{2}/, "waits past the 30-minute lease so recovery can take the task back");
  assert.match(yml, /BUSY_RUNS="\$busy" GITHUB_OUTPUT=\/tmp\/again node src\/watchdog\.ts/);
  assert.equal((yml.match(/gh workflow run engine\.yml/g) ?? []).length, 1, "starts at most one run");
  assert.doesNotMatch(yml, /ANTHROPIC|OPENAI|GEMINI|PERPLEXITY|secrets\./, "no model key, no secret");
  const engine = readFileSync(new URL("../.github/workflows/engine.yml", import.meta.url), "utf8");
  assert.match(engine, new RegExp(`timeout-minutes: ${ENGINE_TIMEOUT_MINUTES}\\n`), "the watchdog's time limit matches the engine job's");
  assert.match(engine, /^name: Engine tick$/m);
  for (const p of [".github/workflows/engine-watchdog.yml", "src/watchdog.ts"]) assert.throws(() => prPath(p), /protected/);
});

test("ARN-257: a run cancelled while queued doesn't count as a failure; one cancelled near the limit does", () => {
  const yml = readFileSync(new URL("../.github/workflows/engine-watchdog.yml", import.meta.url), "utf8");
  const line = yml.split("\n").find((l) => l.includes("failures=$(gh api"))!;
  assert.match(line, /\.conclusion == "failure" or \.conclusion == "timed_out"/);
  assert.match(line, /\.conclusion == "cancelled" and \.run_started_at != null and .*>= 1440/, "only a cancel after 24+ minutes counts");
  assert.equal((ENGINE_TIMEOUT_MINUTES - 1) * 60, 1440, "the threshold matches the decision's time-limit rule");
});
