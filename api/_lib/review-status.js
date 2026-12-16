// ARN-176: the review line on the Tasks board, for each task whose pull request is in the review loop
// (src/review-loop.ts). Read-only, from the Linear snapshot the console already loads: no GitHub read, no token.
//
// It reads loop tasks by their titles and Linear states. Titles are display text anyone could type, so this line is a
// status display, not proof: the engine acts only on its own signed links, and merging stays the owner's click.
// Kept as a plain copy of the title rules because the site can't load the engine's TypeScript;
// test/review-loop.test.ts fails if the two ever disagree.
const ID = "[A-Z][A-Z0-9]{0,9}-[1-9]\\d{0,8}";
const REVIEW_TITLE = new RegExp(`^\\[Inspector\\] Review (${ID}) pull request, round ([1-9])$`);
const REWORK_TITLE = new RegExp(`^\\[Engineer\\] Fix review findings on (${ID}), round ([1-9])$`);

export function titleLink(title) {
  const t = typeof title === "string" ? title.trim() : "";
  const r = REVIEW_TITLE.exec(t);
  if (r) return { kind: "review", source: r[1], round: Number(r[2]) };
  const w = REWORK_TITLE.exec(t);
  if (w) return { kind: "rework", source: w[1], round: Number(w[2]) };
  return null;
}

const WAITING = new Set(["unstarted", "backlog", "triage"]);
function line(kind, statusType) {
  if (kind === "review") {
    if (WAITING.has(statusType)) return { state: "queued", text: "Review queued · Inspector" };
    if (statusType === "started") return { state: "reviewing", text: "Inspector reviewing" };
    if (statusType === "completed") return { state: "passed", text: "Inspector passed it · ready for your merge" };
    if (statusType === "canceled") return { state: "owner", text: "Needs you · review blocked or rounds used up" };
  } else {
    if (WAITING.has(statusType)) return { state: "changes", text: "Changes requested · fix queued for Engineer" };
    if (statusType === "started") return { state: "fixing", text: "Engineer fixing review findings" };
    if (statusType === "completed") return { state: "fixed", text: "Fixed · next review being filed" };
    if (statusType === "canceled") return { state: "owner", text: "Needs you · fix blocked" };
  }
  return { state: "unknown", text: "Review status unknown" };
}

/** Map of task id to its review line, from the newest loop task (highest round; a fix comes after its review). */
export function reviewStatuses(issues) {
  const latest = new Map();
  for (const it of Array.isArray(issues) ? issues : []) {
    const l = titleLink(it?.title);
    if (!l) continue;
    const rank = l.round * 2 + (l.kind === "rework" ? 1 : 0);
    const prev = latest.get(l.source);
    if (!prev || rank > prev.rank) latest.set(l.source, { rank, kind: l.kind, task: it.id, statusType: it.statusType });
  }
  return new Map([...latest].map(([source, v]) => [source, { ...line(v.kind, v.statusType), task: v.task }]));
}
