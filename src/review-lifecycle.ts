// ARN-176: review lifecycle projection. Pure and read-only: facts in, card state and request intents out.
// Verdicts come only from GitHub's record via independentReview (src/review-check.ts). A receipt shows a review
// STARTED on the exact head; it is never a verdict. Mentions, informational workflows and generic agent activity
// are not inputs. Incomplete or unbound facts give blocked_unknown, never a guess.
import type { AgentKey } from "./config.ts";
import type { PullFacts } from "./review-check.ts";
import { sameReviewFamily, codexState as runtimeCodexState, requestKey as runtimeRequestKey, chooseReviewer as runtimeChooseReviewer, projectCard as runtimeProjectCard } from "../api/_lib/review-runtime.js";

export const REVIEW_STATES = ["unassigned", "queued", "verified_reviewing", "changes_requested", "rework", "ready_for_owner_merge", "owner_held", "blocked_unknown"] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];
export type CiStatus = "success" | "failure" | "pending" | "unknown";

/** Authenticated record that a review began, bound to task, repo, PR and exact head. */
export interface ReviewReceipt {
  reviewer: string; taskId: string; repo: string; pr: number; headSha: string; authenticated: boolean;
  kind: "codex_summary" | "claude_action_run" | "perplexity_receipt";
  state: "running" | "finished"; observedAt: number; expiresAt: number;
}
export interface CardInput {
  taskId: string; repo: string; pr: number; headSha: string;
  implementer?: string; // bound implementer; unknown means independence cannot be established
  assigned?: string; // recorded assignment: a record, not proof of activity
  reviews: PullFacts["reviews"];
  ci: { headSha: string; status: CiStatus };
  receipts: ReviewReceipt[];
  /** Optional complete, server-read PR comment page set; never accept these from a browser or model. */
  codexComments?: readonly unknown[];
  ownerHeld: boolean; closed: boolean;
  complete: boolean; // false when any read was partial or failed
  nowMs: number; // trusted snapshot clock, never a provider or comment timestamp
}
export interface Card {
  state: ReviewState; taskId: string; repo: string; pr: number; headSha: string;
  implementer: string | null; assignedReviewer: string | null;
  activity: { reviewer: string | null; evidence: "verified_receipt" | "github_review" | "none_observed" | "unknown" };
  requestKey: string | null; reason: string;
}

/** Durable identity of one review request: a new head is a new request, the same head never repeats. */
const ACTIVE = new Set(["claude","chatgpt","perplexity","codex"]);
const SHA = /^[a-f0-9]{40}$/;
const safeBinding = (c: {taskId:string;repo:string;pr:number;headSha:string}) => /^ARN-[1-9]\d{0,8}$/.test(c.taskId) && /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(c.repo) && Number.isSafeInteger(c.pr) && c.pr>0 && SHA.test(c.headSha);
type CodexState = "running" | "approved" | "changes_requested" | "unknown";
/** Parse ONLY comments read by a trusted GitHub adapter for this PR. A matching signature in owner text is not evidence.
 * GitHub's observed App slug, numeric bot user ID, full head, PR URL and structured summary must all match.
 * Unknown/ambiguous schemas fail closed; completed findings are not silently treated as approval. */
export function codexState(c: CardInput): CodexState | null {
  return runtimeCodexState(c) as CodexState | null;
}
export const requestKey: (repo:string,pr:number,headSha:string,reviewer:string)=>string = runtimeRequestKey;
export function chooseReviewer(implementer: string | undefined, eligible: readonly string[], load: Record<string, number> = {}): string | undefined {
  return runtimeChooseReviewer(implementer,eligible,load);
}
export function projectCard(c: CardInput, logins: Map<string, AgentKey>, eligible: readonly string[]): Card {
  return runtimeProjectCard(c,logins,eligible) as Card;
}

export interface Plan { assign: { card: Card; reviewer: string; key: string }[]; request: { card: Card; key: string }[]; skipped: { key: string; why: string }[] }

/** Intents only: nothing is posted or mentioned here. A key already in `ledger` is never emitted again. */
export function planRequests(cards: readonly Card[], ledger: ReadonlySet<string>, eligible: readonly string[], load: Record<string, number> = {}): Plan {
  const plan: Plan = { assign: [], request: [], skipped: [] };
  const seen = new Set<string>();
  const work = { ...load };
  // One request per head, whoever was chosen: replay must not flip to another reviewer and ask again.
  const done = (c: Card) => { const p = `acp-review:${c.repo}#${c.pr}@${c.headSha}:`; return [...ledger, ...seen].some((k) => k.startsWith(p)); };
  for (const card of cards) {
    if (!safeBinding(card) || !card.implementer || !ACTIVE.has(card.implementer)) continue;
    if (card.state === "unassigned" && card.assignedReviewer===null && card.requestKey===null && card.activity.evidence==="none_observed" && card.activity.reviewer===null) {
      const reviewer = chooseReviewer(card.implementer ?? undefined, eligible, work);
      if (!reviewer) { plan.skipped.push({ key: `${card.repo}#${card.pr}@${card.headSha}`, why: "no eligible distinct reviewer" }); continue; }
      const key = requestKey(card.repo, card.pr, card.headSha, reviewer);
      if (done(card)) { plan.skipped.push({ key, why: "already requested for this head" }); continue; }
      seen.add(key); work[reviewer] = (work[reviewer] ?? 0) + 1;
      plan.assign.push({ card, reviewer, key });
    } else if (card.state === "queued" && card.requestKey && card.activity.evidence==="none_observed" && card.activity.reviewer===null && card.reason.startsWith("Assigned to ") && card.assignedReviewer && ACTIVE.has(card.assignedReviewer) && eligible.includes(card.assignedReviewer) && !sameReviewFamily(card.assignedReviewer,card.implementer) && card.requestKey===requestKey(card.repo,card.pr,card.headSha,card.assignedReviewer)) {
      if (done(card)) { plan.skipped.push({ key: card.requestKey, why: "already requested for this head" }); continue; }
      seen.add(card.requestKey);
      plan.request.push({ card, key: card.requestKey });
    }
  }
  return plan;
}
