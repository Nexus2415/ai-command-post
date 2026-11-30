// Back-to-back runs (ARN-189). GitHub fires the 15-minute schedule only every 5 to 9 hours in practice (run history,
// 2026-11-26..30), so a goal of six steps took two days. When a run moved work forward, it asks for the next run straight
// away; when nothing moved, it stops and the schedule takes over again. The budget caps, the stop switch and the goal caps
// still bound everything: a run that can't spend can't work, and a run that didn't work doesn't chain.
import type { TickReport } from "./orchestrator.ts";
import { haltReason, type StopCheck } from "./stop-switch.ts";

/** Most back-to-back runs one chain may take before it waits for the schedule (each run is at most 25 minutes). */
export const MAX_CHAIN = 12;

/** The chain length a run was started with: 0 for a scheduled or hand-started run, clamped to 0..MAX_CHAIN. */
export function chainFrom(raw: string | undefined): number {
  const n = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_CHAIN) : 0;
}

/** Whether to start another run now: only when this one planned or worked something, and the chain has room. */
export function wantsAnotherRun(report: Pick<TickReport, "active" | "planned" | "worked">, chain: number): boolean {
  if (!report.active) return false;
  if (chain >= MAX_CHAIN) return false;
  return report.planned.length > 0 || report.worked.length > 0;
}

/**
 * The full decision the CLI makes: live runs only, the stop switch connected and reading "go" right now, and work moved.
 * `halt` is the stop-switch CHECK (a function), not a flag: its presence means connected; calling it says stop or go.
 */
export async function shouldChain(o: { dryRun: boolean; halt: StopCheck | null | undefined; report: Pick<TickReport, "active" | "planned" | "worked">; chain: number }): Promise<boolean> {
  if (o.dryRun || !o.halt) return false;
  if (!wantsAnotherRun(o.report, o.chain)) return false;
  return (await haltReason(o.halt)) === null;
}
