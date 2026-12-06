// ARN-172: bounded spend for the engine's paid calls. Synthetic only: no provider, no real ledger.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { Budget, DEFAULT_RATES, ledgerContent, ledgerFromContent, reportedCostUsd, type UsageReport } from "../src/budget.ts";
import { loadConfig } from "../src/config.ts";
import { prPath } from "../src/tools.ts";
import { parseStatus, statusContent } from "../api/_lib/engine-status.js";

const NOW = new Date(Date.UTC(2026, 11, 1));
const usage = (p: Partial<UsageReport> = {}): UsageReport => ({
  requestedModel: "claude-sonnet-5-5", reportedModel: "claude-sonnet-5-5", totalInputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, ...p,
});
const budget = (settleActual?: boolean, capUsd = 50) => new Budget({ capUsd, path: null, now: NOW, ...(settleActual === undefined ? {} : { settleActual }) });
// Worst case for 10,000 input + 8,000 output tokens at $2/$10 per million: $0.10.
const reserve = (b: Budget) => b.record({ agent: "claude", issue: "ARN-1", inputTokens: 10_000, outputTokens: 8_000, member: "engineer" });

test("reported cost prices cache reads and writes at their own rates", () => {
  const r = DEFAULT_RATES.claude;
  assert.equal(reportedCostUsd(r, usage()), (10_000 * 2 + 1_000 * 10) / 1e6);
  // 4,000 plain + 5,000 read at $0.10 + 1,000 written at $2.50, plus output.
  assert.equal(reportedCostUsd(r, usage({ cacheReadTokens: 5_000, cacheWriteTokens: 1_000 })), (4_000 * 2 + 5_000 * 0.1 + 1_000 * 2.5 + 1_000 * 10) / 1e6);
});

test("off by default: a call still counts at its worst case; the provider's report is recorded beside it", () => {
  assert.equal(loadConfig({}).settleActualUsage, false);
  const b = budget();
  const e = reserve(b);
  b.settle(e.id!, usage());
  assert.equal(b.spentUsd(), 0.1);
  const s = b.summary();
  assert.equal(s.reportedUsd, 0.03);
  assert.equal(s.unreportedCalls, 0);
  assert.equal(s.settleActual, false);
});

test("on: a reported call counts at the reported cost, once; an unknown or second report changes nothing", () => {
  assert.equal(loadConfig({ ACP_SETTLE_ACTUAL_USAGE: "true" }).settleActualUsage, true);
  const b = budget(true);
  const e = reserve(b);
  assert.equal(b.settle(e.id!, usage())?.usd, 0.03);
  assert.equal(b.settle(e.id!, usage({ outputTokens: 1 })), null);
  assert.equal(b.settle("nope", usage()), null);
  assert.equal(b.spentUsd(), 0.03);
  assert.equal(b.memberSpentUsd("engineer"), 0.03);
});

test("a call with no report (failed, lost, unmetered) keeps its worst-case reservation", () => {
  const b = budget(true);
  reserve(b);
  assert.equal(b.spentUsd(), 0.1);
  assert.equal(b.summary().unreportedCalls, 1);
});

test("a report for a different model can't lower the charge", () => {
  const b = budget(true);
  const e = reserve(b);
  const s = b.settle(e.id!, usage({ reportedModel: "claude-opus-5-5" }));
  assert.equal(s?.usd, 0.1);
  assert.equal(s?.modelMismatch, true);
  assert.equal(b.settle(reserve(b).id!, usage({ reportedModel: "claude-sonnet-5-5-20261101" }))?.usd, 0.03, "a dated id of the same model is the same model");
});

test("a report above the reservation counts in full, on or off, and the cap then holds", () => {
  for (const on of [false, true]) {
    const b = budget(on, 0.15);
    const e = reserve(b);
    // 60,000 input tokens the estimate missed: $0.13.
    assert.equal(b.settle(e.id!, usage({ totalInputTokens: 60_000 }))?.usd, 0.13);
    assert.equal(b.check("claude", 10_000, 8_000).ok, false, "the next worst case no longer fits");
  }
});

test("the settled copy of a call wins when the cached and the Linear ledgers are merged", () => {
  const b = budget(true);
  const e = reserve(b);
  const before = b.snapshot();
  b.settle(e.id!, usage());
  const after = b.snapshot();
  const merged = new Budget({ capUsd: 50, path: null, now: NOW, remote: ledgerFromContent(ledgerContent(after)), settleActual: true });
  assert.equal(merged.spentUsd(), 0.03);
  const both = new Budget({ capUsd: 50, path: null, now: NOW, remote: { month: before.month, entries: [...before.entries, ...after.entries] } });
  assert.equal(both.spentUsd(), 0.03, "one call, counted once");
});

test("the cap and the settlement switch are the owner's settings only", () => {
  // Read from the environment in one place, src/config.ts; no engine or site code sets either.
  const files = [...readdirSync("src").map((f) => `src/${f}`), ...readdirSync("api").filter((f) => f.endsWith(".js")).map((f) => `api/${f}`), ...readdirSync("api/_lib").map((f) => `api/_lib/${f}`)];
  for (const f of files) {
    const body = readFileSync(f, "utf8");
    if (f !== "src/config.ts") assert.doesNotMatch(body, /env\s*(\[\s*["']ACP_(MONTHLY_BUDGET_USD|SETTLE_ACTUAL_USAGE)["']\s*\]|\.ACP_(MONTHLY_BUDGET_USD|SETTLE_ACTUAL_USAGE))/, f);
    assert.doesNotMatch(body, /actions\/(variables|secrets)/, `${f} must not touch GitHub Actions variables or secrets`);
  }
  // An agent's pull request can't change the budget code, the config, the roster caps or the workflow that sets them.
  for (const p of ["src/budget.ts", "src/config.ts", "src/roster.ts", ".github/workflows/engine.yml"]) assert.throws(() => prPath(p), /protected/);
});

test("the engine status shows reported cost and where the cap is set", () => {
  const b = budget();
  b.settle(reserve(b).id!, usage());
  const status = { version: 1, at: NOW.toISOString(), active: true, dryRun: false, lead: "claude", agentsOnline: ["claude"], counts: { planned: 0, worked: 1, reconciled: 0, waiting: 0, errors: 0 }, budget: b.summary() };
  const text = statusContent(status);
  assert.match(text, /Provider-reported cost: \$0\.0300 .* counting at reported cost is off/);
  assert.match(text, /ACP_MONTHLY_BUDGET_USD; nothing in the engine can raise it/);
  assert.equal(parseStatus(text)?.budget.settleActual, false);
});

test("on: calls recorded while it was off count at their reported cost from the next run; unreported and other-model calls don't", () => {
  const off = budget(false);
  const a = reserve(off);
  off.settle(a.id!, usage());
  const b = reserve(off);
  off.settle(b.id!, usage({ reportedModel: "claude-opus-5-5" }));
  reserve(off);
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
  assert.equal(r6(off.spentUsd()), 0.3);
  const remote = off.snapshot();
  // Still off: nothing changes.
  assert.equal(r6(new Budget({ capUsd: 50, path: null, now: NOW, remote: structuredClone(remote) }).spentUsd()), 0.3);
  // On: the reported call drops to $0.03; the other-model and unreported calls keep $0.10 each.
  const on = new Budget({ capUsd: 50, path: null, now: NOW, remote: structuredClone(remote), settleActual: true });
  assert.equal(r6(on.spentUsd()), 0.23);
  assert.equal(r6(on.memberSpentUsd("engineer")), 0.23);
  assert.equal(on.capUsd, 50);
});

test("the engine workflow passes the owner's real-cost setting to the engine, off by default (ARN-206)", async () => {
  const { readFileSync } = await import("node:fs");
  const yml = readFileSync(new URL("../.github/workflows/engine.yml", import.meta.url), "utf8");
  assert.match(yml, /^\s+ACP_SETTLE_ACTUAL_USAGE: \$\{\{ vars\.ACP_SETTLE_ACTUAL_USAGE \|\| 'false' \}\}$/m);
});
