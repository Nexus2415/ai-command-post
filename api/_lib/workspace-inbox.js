// Owner "Needs you" inbox (ARN-287, ARN-12 A09 slice 3): one read-only list of what waits on the owner.
//
// It is built on every request from rows that already exist and survive restarts: proposals in ws_actions, scheduled
// agents in ws_agents and the Stop everything switch. Nothing is stored, so nothing can go stale or be marked read
// by mistake: an item disappears when the thing itself is decided, fixed or expires. Reading it changes nothing and
// sends nothing anywhere; delivering notifications outside the site (email, push) is a separate owner decision.
//
// An item names the thread to open and where an action would go, never an action's payload text. A part that
// can't be read is reported as unreadable, never as an empty all-clear list.
import { CRON_HOUR_UTC } from "./workspace-agents.js";

export const FAILED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// Vercel runs the daily cron "some minute inside the hour", so a run counts as missed only after the hour is over.
const CRON_GRACE_MS = 60 * 60 * 1000;
// A run still marked "Running…" after this long didn't record how it ended.
export const STUCK_AFTER_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The latest scheduled slot for this agent that should have run by `now` (cron hour + grace passed), or null. */
export function lastDueSlot(agent, now) {
  const t = now.getTime();
  let slot = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), CRON_HOUR_UTC);
  for (let i = 0; i < 8; i++, slot -= DAY_MS) {
    if (slot + CRON_GRACE_MS > t) continue;
    if (agent.cadence === "daily") return slot;
    if (agent.cadence === "weekly" && new Date(slot).getUTCDay() === agent.weekday) return slot;
  }
  return null;
}

const ms = (iso) => (typeof iso === "string" ? Date.parse(iso) : NaN);

/** What a switched-on agent needs from the owner, or null. `timer` is whether the daily cron can run at all. */
export function agentProblem(agent, now, timer) {
  if (agent.enabled !== true) return null;
  const status = typeof agent.last_status === "string" ? agent.last_status : "";
  const ran = ms(agent.last_run_at);
  if (status.startsWith("Running")) {
    return Number.isFinite(ran) && now.getTime() - ran > STUCK_AFTER_MS
      ? "Its last run started but never recorded how it ended. Open its thread to check what it did." : null;
  }
  if (status && !status.startsWith("Done")) return `Its last run didn't finish: ${status}`;
  if (!timer) return null; // Reported once for all agents, not per agent.
  const slot = lastDueSlot(agent, now);
  const created = ms(agent.created_at);
  if (slot === null || !(created < slot)) return null; // Added after its last due time: nothing missed yet.
  // Any run on the slot's UTC day counts, as the cron's own claim does: "Run now" in the morning is today's run.
  if (Number.isFinite(ran) && ran >= slot - CRON_HOUR_UTC * 60 * 60 * 1000) return null;
  return `It was due ${new Date(slot).toISOString().slice(0, 16).replace("T", " ")} UTC and didn't run.`;
}

/**
 * The inbox from what the caller could read. Each source is an array, or null when it couldn't be read.
 * `waiting` and `failed` are describeAction() results with threadId; `titles` maps a thread id to { title, projectId }.
 * A thread that no longer exists is not linked.
 */
export function buildInbox({ waiting, failed, agents, stopped, timer, titles, now }) {
  const items = [];
  const unreadable = [];
  const where = (threadId) => {
    const t = (threadId && titles.get(threadId)) || null;
    return { threadId: t ? threadId : null, projectId: t?.projectId ?? null, thread: t?.title ?? null };
  };
  if (stopped === null) unreadable.push("the Stop everything switch");
  else if (stopped) {
    items.push({ kind: "stopped", title: "Stop everything is on", detail: "No AI work runs, including scheduled agents, until you turn it back off.", ...where(null), at: null });
  }
  if (waiting === null) unreadable.push("proposals waiting for approval");
  else for (const a of [...waiting].sort((x, y) => ms(x.expiresAt) - ms(y.expiresAt))) {
    items.push({ kind: "approval", title: `Approve or reject: ${a.label}`, detail: a.where, ...where(a.threadId), at: a.createdAt, due: a.expiresAt });
  }
  if (failed === null) unreadable.push("approved actions that failed");
  else for (const a of failed) {
    items.push({ kind: "failed_action", title: `Approved but failed: ${a.label}`, detail: a.result ?? "It failed.", ...where(a.threadId), at: a.decidedAt });
  }
  if (agents === null) unreadable.push("scheduled agents");
  else {
    const on = agents.filter((a) => a.enabled === true);
    if (on.length && !timer) {
      items.push({ kind: "timer", title: "Scheduled agents can't run yet", detail: `${on.length} scheduled agent${on.length === 1 ? " is" : "s are"} switched on, but the daily timer isn't set up (CRON_SECRET), so none of them runs.`, ...where(null), at: null });
    }
    for (const a of on) {
      const why = agentProblem(a, now, timer);
      if (why) items.push({ kind: "agent", title: `Scheduled agent "${a.name}"`, detail: why, ...where(a.thread_id), at: a.last_run_at ?? null });
    }
  }
  return { count: items.length, items, unreadable, checkedAt: now.toISOString() };
}
