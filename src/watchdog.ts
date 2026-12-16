// ARN-239: the watchdog. Restarts the engine when a run died, so a crash at 3am doesn't quietly stop everything.
//
// Why: GitHub fires the engine's schedule only every 5 to 9 hours in practice (src/chain.ts), and a run that dies (job
// time limit, crashed runner, a thrown error) never starts the next one. Its stranded task waited for the next schedule.
//
// How: .github/workflows/engine-watchdog.yml runs when an "Engine tick" run completes. It reads the run's outcome and
// the recent run history from GitHub (free), and this file decides. On a restart the workflow first waits out the claim
// lease (src/claims.ts LEASE_MS, 30 minutes), so crash recovery (src/recovery.ts) may take the dead run's task back,
// then starts one ordinary engine run. That run is bound by everything else: ACP_ACTIVE, the budget and every cap, the
// goal limits and Stop everything; an idle run calls no model. The watchdog itself never calls a model and spends $0.
//
// Bounded, checked here in code:
// - Only a run that FAILED or hit its time limit. A run a person cancelled stays cancelled.
// - Never while another engine run is queued or running: that run will pick the work up.
// - Never after MAX_RECENT_FAILURES failed runs in the last RECENT_HOURS hours: something is broken that a restart
//   won't fix, so it stops and a person looks (the job summary says so).
// - Never when the engine is switched off.

export const MAX_RECENT_FAILURES = 3;
export const RECENT_HOURS = 6;
/** The engine job's own limit (engine.yml timeout-minutes). A cancelled run that lasted this long hit the limit. */
export const ENGINE_TIMEOUT_MINUTES = 25;

export interface WatchdogInput {
  /** The repository variable ACP_ACTIVE. */
  active: boolean;
  /** The completed run's conclusion, as GitHub reports it (success, failure, cancelled, timed_out, ...). */
  conclusion: string;
  /** How long the completed run's job ran, in minutes. */
  minutesRan: number;
  /** Another engine run is queued or in progress right now. */
  busy: boolean;
  /** Engine runs that ended failed or timed out in the last RECENT_HOURS hours, the completed run included. */
  recentFailures: number;
}

export function watchdogDecision(i: WatchdogInput): { restart: boolean; reason: string } {
  const no = (reason: string) => ({ restart: false, reason });
  if (!i.active) return no("the engine is switched off (ACP_ACTIVE is not true)");
  const c = i.conclusion.trim().toLowerCase();
  const hitLimit = c === "timed_out" || (c === "cancelled" && i.minutesRan >= ENGINE_TIMEOUT_MINUTES - 1);
  if (c === "cancelled" && !hitLimit) return no("the run was cancelled before its time limit, so a person stopped it");
  if (c !== "failure" && !hitLimit) return no(`the run ended "${c || "unknown"}", not dead`);
  if (i.busy) return no("another engine run is already queued or running and will pick the work up");
  if (!Number.isFinite(i.recentFailures) || i.recentFailures >= MAX_RECENT_FAILURES) {
    return no(`${i.recentFailures} engine runs failed in the last ${RECENT_HOURS} hours; a restart won't fix that, so it needs a person`);
  }
  return { restart: true, reason: `the run ${hitLimit ? "hit its time limit" : "failed"}; starting one fresh run after the claim lease` };
}

// `node src/watchdog.ts`, with the facts from GitHub in env (set by engine-watchdog.yml). Prints the decision, writes
// restart=true|false to GITHUB_OUTPUT and the reason to the job summary.
if (import.meta.url === `file://${process.argv[1]}`) {
  const env = process.env;
  const num = (k: string) => Number.parseFloat(env[k] ?? "");
  const d = watchdogDecision({
    active: (env["ACP_ACTIVE"] ?? "").trim().toLowerCase() === "true",
    conclusion: env["RUN_CONCLUSION"] ?? "",
    minutesRan: num("RUN_MINUTES"),
    busy: num("BUSY_RUNS") > 0,
    recentFailures: num("RECENT_FAILURES"),
  });
  const line = `Watchdog: ${d.restart ? "restart" : "no restart"}: ${d.reason}.`;
  console.log(line);
  const { appendFileSync } = await import("node:fs");
  if (env["GITHUB_OUTPUT"]) appendFileSync(env["GITHUB_OUTPUT"], `restart=${d.restart}\n`);
  if (env["GITHUB_STEP_SUMMARY"]) appendFileSync(env["GITHUB_STEP_SUMMARY"], `${line}\n`);
}
