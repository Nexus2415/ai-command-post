// Objectives (ARN-231): one standing "[Objective] ..." issue the owner writes once, which the engine turns into one
// goal after another until the lead says it is met or a limit stops it.
//
// Before this, the biggest unit of work was one [Goal] (src/goals.ts), capped at ACP_GOAL_MAX_TASKS steps and
// ACP_GOAL_MAX_RUNS runs: about two or three reviewed pull requests. Then it closed or paused, and nothing carried the
// owner's larger aim ("build City's office view from the spec") into a next goal. An objective is that carrier:
// - When none of its goals is open, the lead reads the objective, the standing brief and the closing report of every
//   earlier goal, and either says the objective is met or writes the NEXT goal: one milestone. The engine files it as
//   an ordinary top-level "[Goal] ..." issue, so the goal's own caps, steps, Inspector reviews and pauses all apply
//   unchanged. One goal at a time, so each builds on merged work.
// - Each goal's closing report is copied onto the objective as a record comment, so the objective is the durable log of
//   a build that runs for days, beyond the engine's 14-day issue window.
// - Limits, checked in code before any spend: ACP_OBJECTIVE_MAX_GOALS goals per objective (default 3, code ceiling 20),
//   counted from the objective's own run comments, which a forged comment can only make stop sooner; the monthly budget
//   and each agent's cap; Stop everything. A goal that ends Canceled pauses the objective for the owner (mark that goal
//   Duplicate to skip it and go on). Nothing here can merge, raise a cap or skip the owner's merge click: every pull
//   request a goal opens still waits for him.
import type { Issue } from "./linear.ts";

export const OBJECTIVE_TITLE = /^\s*\[objective\]/i;
export const OBJECTIVE_RUN_MARKER = "ACP objective run";
export const OBJECTIVE_PAUSED_MARKER = "## Objective paused";
export const OBJECTIVE_DONE_MARKER = "## Objective met";
const LINK_RE = /<!--\s*acp-objective:\s*([A-Z][A-Z0-9]{0,9}-\d{1,7})\s*-->/;
const RECORD_RE = /<!--\s*acp-objective-goal:\s*([A-Z][A-Z0-9]{0,9}-\d{1,7})\s*-->/;

export const MAX_GOAL_TITLE = 120;
export const MAX_GOAL_BRIEF = 4_000;
/** Most characters of the objective's own text copied into each goal it files. */
export const MAX_OBJECTIVE_IN_GOAL = 3_000;
/** Most characters of one earlier goal's closing report kept on the objective. */
export const MAX_RECORD_CHARS = 3_000;
/** Most earlier goal records the lead reads when it plans the next goal (newest kept). */
export const MAX_RECORDS_READ = 8;

/** A top-level issue whose title starts with [Objective]. Never a task, command or goal itself. */
export function isObjective(i: Pick<Issue, "title" | "parentId">): boolean {
  return i.parentId === null && OBJECTIVE_TITLE.test(i.title);
}

/** The objective a goal was filed for (its link marker), or null. */
export function objectiveOf(description: string): string | null {
  return LINK_RE.exec(description ?? "")?.[1] ?? null;
}

export function linkMarker(objective: string): string {
  return `<!-- acp-objective: ${objective} -->`;
}

/** Goals the engine has run for this objective so far: its own run comments, signed or not. */
export function goalsUsed(comments: { body: string }[]): number {
  return comments.filter((c) => typeof c?.body === "string" && c.body.trimStart().startsWith(OBJECTIVE_RUN_MARKER)).length;
}

/** Goal identifiers already recorded on the objective. */
export function recordedGoals(comments: { body: string }[]): Set<string> {
  const out = new Set<string>();
  for (const c of comments) {
    const m = typeof c?.body === "string" ? RECORD_RE.exec(c.body) : null;
    if (m) out.add(m[1]!);
  }
  return out;
}

/** One record comment for a finished goal: how it ended and its closing report, cut. */
export function goalRecord(goal: Pick<Issue, "identifier" | "title" | "stateType">, report: string | undefined): string {
  const how = goal.stateType === "completed" ? "Done" : goal.stateType === "duplicate" ? "Skipped by the owner" : "Canceled";
  const body = (report ?? "(no closing report was found)").trim();
  const cut = body.length > MAX_RECORD_CHARS ? `${body.slice(0, MAX_RECORD_CHARS)}\n[cut]` : body;
  return `### Goal ${goal.identifier} ended: ${how}\n<!-- acp-objective-goal: ${goal.identifier} -->\n${goal.title}\n\n${cut}`;
}

/** The record comments the lead reads, oldest first, at most MAX_RECORDS_READ (the newest). */
export function recordsForLead(comments: { body: string }[]): string[] {
  return comments.filter((c) => typeof c?.body === "string" && RECORD_RE.test(c.body)).map((c) => c.body).slice(-MAX_RECORDS_READ);
}

export type NextStep =
  | { kind: "done"; summary: string }
  | { kind: "goal"; title: string; brief: string; summary: string }
  | { kind: "unusable"; why: string };

/**
 * The lead's reply, checked in code. A next goal must have a one-line title and a plain brief within limits, no hidden
 * marker and nothing that breaks a harm rule. It can only ever become one more [Goal] for this objective.
 */
export function nextStepFrom(value: unknown, harm: (t: string) => unknown): NextStep {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "unusable", why: "the reply wasn't a JSON object" };
  const v = value as Record<string, unknown>;
  const summary = typeof v["summary"] === "string" ? v["summary"].trim() : "";
  if (v["status"] === "done") return summary ? { kind: "done", summary } : { kind: "unusable", why: "done without a summary" };
  if (v["status"] !== "next") return { kind: "unusable", why: `status must be "done" or "next"` };
  const g = v["goal"] && typeof v["goal"] === "object" && !Array.isArray(v["goal"]) ? (v["goal"] as Record<string, unknown>) : {};
  const title = typeof g["title"] === "string" ? g["title"].replace(/^\s*(\[[^\]]*\]\s*)+/, "").trim() : "";
  const brief = typeof g["description"] === "string" ? g["description"].trim() : "";
  if (!title || title.length > MAX_GOAL_TITLE || /[\r\n]/.test(title)) return { kind: "unusable", why: `the goal title must be one line of 1-${MAX_GOAL_TITLE} characters` };
  if (!brief || brief.length > MAX_GOAL_BRIEF) return { kind: "unusable", why: `the goal description must be 1-${MAX_GOAL_BRIEF} characters` };
  if (`${title}${brief}`.includes("<!--")) return { kind: "unusable", why: "the goal holds a hidden marker" };
  if (harm(`${title}\n${brief}`)) return { kind: "unusable", why: "the goal breaks a harm rule" };
  return { kind: "goal", title, brief, summary };
}

/** The description of a goal filed for an objective: the lead's brief, then the objective itself, then the link. */
export function goalDescription(objective: Pick<Issue, "identifier" | "title" | "description">, brief: string): string {
  // Hidden markers in the objective's text are dropped from the copy, so it can't link the goal elsewhere or pose as
  // any other engine marker; the real link goes first, which is the one objectiveOf reads.
  const plain = objective.description.replace(/<!--[\s\S]*?-->/g, "").replace(/<!--/g, "");
  const obj = plain.length > MAX_OBJECTIVE_IN_GOAL ? `${plain.slice(0, MAX_OBJECTIVE_IN_GOAL)}\n[cut]` : plain;
  return `${linkMarker(objective.identifier)}\n${brief}\n\n---\nThis goal is one milestone of objective ${objective.identifier}: ${objective.title.replace(OBJECTIVE_TITLE, "").trim()}\n\n${obj.trim()}`;
}
