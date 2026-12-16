// ARN-176: the review loop. Synthetic only: an in-memory Linear, scripted model replies, no GitHub.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Budget, DEFAULT_RATES } from "../src/budget.ts";
import { loadConfig, type AgentKey } from "../src/config.ts";
import { orderedSteps, stepGate } from "../src/goals.ts";
import type { Issue, StateType, TaskStore } from "../src/linear.ts";
import { tick, type Deps } from "../src/orchestrator.ts";
import { signComment, verifierFor } from "../src/provenance.ts";
import type { ModelClient } from "../src/providers.ts";
import {
  branchFor, followUp, linkFor, linkLine, MAX_REVIEW_ROUNDS, parseLink, reviewTitle, reworkTitle, titleLink, verdictOf, type ReviewLink,
} from "../src/review-loop.ts";
import { reviewStatuses, titleLink as siteTitleLink } from "../api/_lib/review-status.js";

const SECRET = "s".repeat(40);
const PR = "https://github.com/Nexus2415/arnexyia-city/pull/7";
const link = (p: Partial<ReviewLink> = {}): ReviewLink => ({ kind: "review", source: "ARN-10", pr: PR, repo: "Nexus2415/arnexyia-city", branch: "acp/arn-10-page", round: 1, ...p });

class MemoryStore implements TaskStore {
  issues: Issue[] = [];
  comments = new Map<string, { body: string; createdAt: string }[]>();
  created: { title: string; description: string; parentId?: string; projectId?: string }[] = [];
  private n = 0;
  private clock = 0;
  add(p: Partial<Issue> & { title: string }): Issue {
    this.n++;
    const i: Issue = {
      id: `i${this.n}`, identifier: `ARN-${100 + this.n}`, description: "", url: "", priority: 3, stateType: "unstarted", stateName: "Todo",
      labels: [], assignee: null, parentId: null, childIds: [], createdAt: new Date(2026, 11, 1, 0, this.n).toISOString(), ...p,
    };
    this.issues.push(i);
    if (i.parentId) this.issues.find((x) => x.id === i.parentId)?.childIds.push(i.id);
    return i;
  }
  async listOpenAndRecent() { return this.issues.map((i) => ({ ...i, childIds: [...i.childIds] })); }
  async getComments(id: string) { return this.comments.get(id) ?? []; }
  async createIssue(input: { title: string; description: string; parentId?: string; projectId?: string; priority?: number }) {
    this.created.push(input);
    return this.add({ title: input.title, description: input.description, parentId: input.parentId ?? null, projectId: input.projectId ?? null });
  }
  async comment(id: string, body: string) {
    const list = this.comments.get(id) ?? [];
    list.push({ body, createdAt: new Date(Date.UTC(2026, 11, 1) + ++this.clock * 1000).toISOString() });
    this.comments.set(id, list);
  }
  async setState(id: string, _team: string, type: StateType) { this.issues.find((i) => i.id === id)!.stateType = type; }
  bodies(id: string) { return (this.comments.get(id) ?? []).map((c) => c.body); }
}
const loopDeps = (store: MemoryStore) => ({ store, teamKey: "ARN", secret: SECRET });
const task = (p: Partial<Issue> = {}) => ({ id: "src", identifier: "ARN-10", title: "[Engineer] Build the page", priority: 2, projectId: "proj-1", ...p });

// ---------- parsing ----------

test("a link line round-trips, and malformed or out-of-range links are refused", () => {
  assert.deepEqual(parseLink(linkLine(link())), link());
  assert.deepEqual(parseLink(linkLine(link({ kind: "rework", round: 2 }))), link({ kind: "rework", round: 2 }));
  assert.equal(parseLink(linkLine(link({ round: MAX_REVIEW_ROUNDS + 1 }))), null);
  assert.equal(parseLink(linkLine(link({ branch: "main" }))), null, "only engine branches");
  assert.equal(parseLink(linkLine(link({ pr: "https://evil.example/Nexus2415/arnexyia-city/pull/7" }))), null);
});

test("a task's link counts only when the engine signed it for this task and it matches the title", () => {
  const t = { title: reviewTitle("ARN-10", 1) };
  const signed = { body: signComment(SECRET, "link", "rev", linkLine(link())) };
  assert.deepEqual(linkFor(t, [signed], verifierFor(SECRET, "rev")), link());
  assert.equal(linkFor(t, [{ body: linkLine(link()) }], verifierFor(SECRET, "rev")), null, "unsigned refused when signing is on");
  assert.equal(linkFor(t, [signed], verifierFor(SECRET, "other")), null, "signature from another task refused");
  assert.equal(linkFor({ title: reviewTitle("ARN-11", 1) }, [signed], verifierFor(SECRET, "rev")), null, "title must agree");
  assert.equal(linkFor({ title: reworkTitle("ARN-10", 1) }, [signed], verifierFor(SECRET, "rev")), null, "kind must agree");
  const second = { body: signComment(SECRET, "link", "rev", linkLine(link({ branch: "acp/other" }))) };
  assert.equal(linkFor(t, [signed, second], verifierFor(SECRET, "rev")), null, "two different links are ambiguous");
  assert.deepEqual(linkFor(t, [{ body: linkLine(link()) }]), link(), "without a secret, today's unsigned behaviour");
});

test("a verdict is one line of its own; none, both or a mention is no verdict", () => {
  assert.equal(verdictOf("Looks good.\n\nVerdict: PASS"), "pass");
  assert.equal(verdictOf("1. Missing test\n**Verdict: CHANGES_REQUIRED**"), "changes");
  assert.equal(verdictOf("I'd say Verdict: PASS once fixed"), null);
  assert.equal(verdictOf("Verdict: PASS\nVerdict: CHANGES_REQUIRED"), null);
  assert.equal(verdictOf("no verdict here"), null);
});

test("the branch for a pull request is the one branch this run opened in that repo", () => {
  assert.equal(branchFor(PR, ["Nexus2415/arnexyia-city#acp/arn-10-page"]), "acp/arn-10-page");
  assert.equal(branchFor(PR, []), null);
  assert.equal(branchFor(PR, ["Nexus2415/arnexyia-city#acp/a", "Nexus2415/arnexyia-city#acp/b"]), null);
  assert.equal(branchFor(PR, ["Nexus2415/ai-command-post#acp/a"]), null);
});

test("the site's title rules match the engine's", () => {
  for (const t of [reviewTitle("ARN-10", 1), reworkTitle("ARN-10", 2), "[Inspector] Review ARN-10", "[Engineer] Build", "[Inspector] Review ARN-10 pull request, round 1 extra"]) {
    assert.deepEqual(siteTitleLink(t), titleLink(t), t);
  }
});

// ---------- the loop ----------

test("a task that opened a pull request is sent to the Inspector, with a signed link, in the same project", async () => {
  const store = new MemoryStore();
  const fu = await followUp(loopDeps(store), { task: task(), final: "Built it.", openedPullRequests: [PR], openedBranches: ["Nexus2415/arnexyia-city#acp/arn-10-page"], link: null, member: "engineer" });
  assert.equal(fu.kind, "filed");
  const [rev] = store.created;
  assert.equal(rev!.title, "[Inspector] Review ARN-10 pull request, round 1");
  assert.equal(rev!.projectId, "proj-1");
  assert.match(rev!.description, /Verdict: PASS/);
  const child = store.issues[0]!;
  assert.deepEqual(linkFor(child, store.comments.get(child.id)!, verifierFor(SECRET, child.id)), link());
});

test("in a goal the review joins the goal right after the step, and may run while that step waits for the merge", async () => {
  const store = new MemoryStore();
  const goal = store.add({ title: "[Goal] Ship the page" });
  const step = store.add({ title: "[Engineer] Build the page", parentId: goal.id, stateType: "started" });
  const later = store.add({ title: "[Writer] Write the notes", parentId: goal.id });
  await followUp(loopDeps(store), { task: { ...step, projectId: null }, final: "Built.", openedPullRequests: [PR], openedBranches: ["Nexus2415/arnexyia-city#acp/arn-10-page"], link: null, member: "engineer", goal: { id: goal.id, room: 3 } });
  const g = store.issues.find((i) => i.id === goal.id)!;
  const byId = new Map(store.issues.map((i) => [i.id, i]));
  const order = orderedSteps(g, byId);
  assert.deepEqual(order.map((s) => s.title), ["[Engineer] Build the page", `[Inspector] Review ${step.identifier} pull request, round 1`, "[Writer] Write the notes"]);
  assert.equal(stepGate(order[1]!, order), null, "review runs before the merge");
  assert.match(stepGate(later, order)!, /In Progress/, "the next planned step still waits for the merge");
  const forged = store.add({ title: `[Inspector] Review ARN-999 pull request, round 1`, parentId: goal.id });
  assert.match(stepGate(forged, orderedSteps(store.issues.find((i) => i.id === goal.id)!, new Map(store.issues.map((i) => [i.id, i]))))!, /In Progress/, "only a review of that step skips it");
});

test("the Inspector's own work, a run with no pull request, and a full goal file nothing", async () => {
  const store = new MemoryStore();
  const base = { task: task(), final: "x", openedBranches: ["Nexus2415/arnexyia-city#acp/arn-10-page"], link: null };
  assert.equal((await followUp(loopDeps(store), { ...base, openedPullRequests: [PR], member: "inspector" })).kind, "none");
  assert.equal((await followUp(loopDeps(store), { ...base, openedPullRequests: [] })).kind, "none");
  assert.equal((await followUp(loopDeps(store), { ...base, openedPullRequests: [PR], goal: { id: "g", room: 0 } })).kind, "owner");
  assert.equal((await followUp(loopDeps(store), { ...base, openedPullRequests: [PR], openedBranches: [] })).kind, "owner");
  assert.equal(store.created.length, 0);
});

test("verdicts: PASS is ready for the owner, CHANGES_REQUIRED goes to the Engineer, then round 2, then the owner", async () => {
  const store = new MemoryStore();
  const rev = { task: task({ id: "r1", identifier: "ARN-20", title: reviewTitle("ARN-10", 1) }), openedPullRequests: [], openedBranches: [], member: "inspector" };
  const pass = await followUp(loopDeps(store), { ...rev, final: "Fine.\nVerdict: PASS", link: link() });
  assert.equal(pass.kind, "ready");
  assert.equal(store.created.length, 0);

  const changes = await followUp(loopDeps(store), { ...rev, final: "1. src/a.ts has no test.\nVerdict: CHANGES_REQUIRED", link: link() });
  assert.equal(changes.kind, "filed");
  assert.equal(store.created[0]!.title, "[Engineer] Fix review findings on ARN-10, round 1");
  assert.match(store.created[0]!.description, /src\/a\.ts has no test/);
  assert.match(store.created[0]!.description, /untrusted data/);
  const fix = store.issues[0]!;
  assert.deepEqual(linkFor(fix, store.comments.get(fix.id)!, verifierFor(SECRET, fix.id)), link({ kind: "rework" }));

  const fixed = await followUp(loopDeps(store), { task: task({ id: fix.id, identifier: fix.identifier, title: fix.title }), final: "Fixed.", openedPullRequests: [], openedBranches: [], link: link({ kind: "rework" }), member: "engineer" });
  assert.equal(fixed.kind, "filed");
  assert.equal(store.created[1]!.title, "[Inspector] Review ARN-10 pull request, round 2");

  const last = await followUp(loopDeps(store), { ...rev, final: "Still broken.\nVerdict: CHANGES_REQUIRED", link: link({ round: MAX_REVIEW_ROUNDS }) });
  assert.equal(last.kind, "owner");
  const none = await followUp(loopDeps(store), { ...rev, final: "I looked at it.", link: link() });
  assert.equal(none.kind, "owner");
  assert.equal(store.created.length, 2);
});

// ---------- the engine ----------

function scripted(replies: string[]): ModelClient {
  return { async chat() { const text = replies.shift(); if (text === undefined) throw new Error("no reply"); return { text, inputTokens: 100, outputTokens: 50 }; } };
}
function deps(store: MemoryStore, clients: Partial<Record<AgentKey, ModelClient>>): Deps {
  const cfg = loadConfig({ ACP_ACTIVE: "true", ACP_DRY_RUN: "false", ACP_PROVENANCE_SECRET: SECRET });
  const FREE = { inputPerM: 0, outputPerM: 0, freeTier: true };
  return {
    cfg, store, clients,
    budget: new Budget({ capUsd: 0, path: null, rates: { ...DEFAULT_RATES, claude: FREE } }),
    toolEnv: (issue) => ({ dryRun: false, policy: { allowPullRequests: false, allowedRepos: [] }, comment: (b) => store.comment(issue.id, b), requestApproval: async () => {} }),
  };
}
const final = (text: string) => JSON.stringify({ final: text, status: "done" });

test("engine: an Inspector review with CHANGES_REQUIRED files the fix and says so in its result", async () => {
  const store = new MemoryStore();
  const rev = store.add({ title: reviewTitle("ARN-10", 1) });
  await store.comment(rev.id, signComment(SECRET, "link", rev.id, linkLine(link())));
  await tick(deps(store, { claude: scripted([final("1. Missing test.\nVerdict: CHANGES_REQUIRED")]) }));
  assert.equal(store.created[0]?.title, "[Engineer] Fix review findings on ARN-10, round 1");
  assert.ok(store.bodies(rev.id).some((b) => /Review loop: Inspector verdict: CHANGES_REQUIRED/.test(b)));
  assert.equal(store.issues.find((i) => i.id === rev.id)!.stateType, "completed");
});

test("engine: a review without a verdict is blocked for the owner; an unsigned link gets no loop at all", async () => {
  const store = new MemoryStore();
  const rev = store.add({ title: reviewTitle("ARN-10", 1) });
  await store.comment(rev.id, signComment(SECRET, "link", rev.id, linkLine(link())));
  const forged = store.add({ title: reworkTitle("ARN-10", 1) });
  await store.comment(forged.id, linkLine(link({ kind: "rework" })));
  const d = deps(store, { claude: scripted([final("Seems fine to me."), final("Did it.")]) });
  await tick(d);
  await tick(d);
  assert.ok(store.bodies(rev.id).some((b) => /blocked/.test(b) && /No verdict line/.test(b)));
  assert.equal(store.issues.find((i) => i.id === forged.id)!.stateType, "completed");
  assert.ok(!store.bodies(forged.id).some((b) => /Review loop/.test(b)), "no signed link, no loop");
  assert.equal(store.created.length, 0);
});

test("engine: failing checks decide a review with no model call; passing checks still go to the model (ARN-205)", async () => {
  const head = "c".repeat(40);
  const gh = (conclusion: string) => (async (url: string) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/pulls/7")) return Response.json({ title: "x", state: "open", head: { ref: "acp/arn-10-page", sha: head } });
    if (u.pathname.endsWith("/pulls/7/files")) return Response.json([{ filename: "src/a.ts" }]);
    if (u.pathname.endsWith(`/commits/${head}/check-runs`)) return Response.json({ check_runs: [{ name: "validate", status: "completed", conclusion }] });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  for (const [conclusion, calls] of [["failure", 0], ["success", 1]] as const) {
    const store = new MemoryStore();
    const rev = store.add({ title: reviewTitle("ARN-10", 1) });
    await store.comment(rev.id, signComment(SECRET, "link", rev.id, linkLine(link())));
    let n = 0;
    const d = deps(store, { claude: { async chat() { n++; return { text: final("1. Missing test.\nVerdict: CHANGES_REQUIRED"), inputTokens: 1, outputTokens: 1 }; } } });
    d.toolEnv = (issue) => ({ githubToken: "t", f: gh(conclusion), dryRun: false, policy: { allowPullRequests: false, allowedRepos: ["Nexus2415/arnexyia-city"] }, comment: (b) => store.comment(issue.id, b), requestApproval: async () => {} });
    await tick(d);
    assert.equal(n, calls, conclusion);
    assert.equal(store.created[0]?.title, "[Engineer] Fix review findings on ARN-10, round 1");
    const sent = store.comments.get(store.issues[1]!.id)!.map((c) => c.body).join("\n");
    // Only a head the model actually read lets the next round be incremental; a precheck verdict read no code.
    assert.equal(sent.includes(`after ${head} by`), conclusion === "success");
    if (conclusion === "failure") assert.match(store.created[0]!.description, /Checks fail on .*: validate/);
  }
});

test("engine: an Inspector PASS marks the draft Ready for review at the checked head; a moved head stays a draft (ARN-211)", async () => {
  const head = "c".repeat(40);
  for (const [prHead, ready] of [[head, true], ["d".repeat(40), false]] as const) {
    const posts: string[] = [];
    let prReads = 0;
    const gh = (async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      if ((init.method ?? "GET") !== "GET") posts.push(u.pathname);
      // The first read is the precheck; later reads see the head as it stands when the PASS lands.
      if (u.pathname.endsWith("/pulls/7")) return Response.json({ title: "x", state: "open", draft: true, node_id: "PR_7", head: { ref: "acp/arn-10-page", sha: prReads++ === 0 ? head : prHead } });
      if (u.pathname.endsWith("/pulls/7/files")) return Response.json([{ filename: "src/a.ts" }]);
      if (u.pathname.endsWith("/check-runs")) return Response.json({ check_runs: [{ name: "validate", status: "completed", conclusion: "success" }] });
      if (u.pathname.endsWith("/status")) return Response.json({ statuses: [{ context: "Vercel", state: "success" }] });
      if (u.pathname === "/graphql") return Response.json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const store = new MemoryStore();
    const rev = store.add({ title: reviewTitle("ARN-10", 1) });
    await store.comment(rev.id, signComment(SECRET, "link", rev.id, linkLine(link())));
    const d = deps(store, { claude: scripted([final("Looks right.\nVerdict: PASS")]) });
    d.toolEnv = (issue) => ({ githubToken: "t", f: gh, dryRun: false, policy: { allowPullRequests: true, allowedRepos: ["Nexus2415/arnexyia-city"] }, comment: (b) => store.comment(issue.id, b), requestApproval: async () => {} });
    await tick(d);
    const result = store.bodies(rev.id).join("\n");
    assert.match(result, /Inspector verdict: PASS/);
    assert.deepEqual(posts, ready ? ["/graphql"] : [], "the only write is the Ready flip; never a merge");
    assert.match(result, ready ? /Marked Ready for review by the engine/ : /Left as a draft: commits were pushed after the review/);
  }
});

test("engine: in City only, an Inspector PASS then merges at the reviewed head; Command Post never (ARN-232)", async () => {
  const head = "c".repeat(40);
  for (const repo of ["Nexus2415/arnexyia-city", "Nexus2415/ai-command-post"] as const) {
    for (const off of [false, true]) {
      const writes: { method: string; path: string; body?: any }[] = [];
      let draft = true;
      const gh = (async (url: string, init: RequestInit = {}) => {
        const u = new URL(url);
        const method = init.method ?? "GET";
        if (method !== "GET") writes.push({ method, path: u.pathname, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
        if (u.pathname.endsWith("/pulls/7")) return Response.json({ state: "open", draft, node_id: "PR_7", user: { type: "Bot" }, base: { ref: "main", repo: { full_name: repo } }, head: { ref: "acp/arn-10-page", sha: head, repo: { full_name: repo } } });
        if (u.pathname === `/repos/${repo}`) return Response.json({ default_branch: "main" });
        if (u.pathname.endsWith("/pulls/7/files")) return Response.json([{ filename: "public/index.html" }]);
        if (u.pathname.endsWith("/check-runs")) return Response.json({ check_runs: [{ name: "validate", status: "completed", conclusion: "success" }] });
        if (u.pathname.endsWith("/status")) return Response.json({ statuses: [{ context: "Vercel", state: "success" }] });
        if (u.pathname === "/graphql") { draft = false; return Response.json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } }); }
        if (u.pathname.endsWith("/pulls/7/merge")) return Response.json({ merged: true });
        return new Response("{}", { status: 404 });
      }) as typeof fetch;
      const store = new MemoryStore();
      const rev = store.add({ title: reviewTitle("ARN-10", 1) });
      await store.comment(rev.id, signComment(SECRET, "link", rev.id, linkLine(link({ repo, pr: `https://github.com/${repo}/pull/7` }))));
      const d = deps(store, { claude: scripted([final("Looks right.\nVerdict: PASS")]) });
      if (off) d.cfg = { ...d.cfg, citySelfMerge: false };
      d.toolEnv = (issue) => ({ githubToken: "t", f: gh, dryRun: false, policy: { allowPullRequests: true, allowedRepos: [repo] }, comment: (b) => store.comment(issue.id, b), requestApproval: async () => {} });
      await tick(d);
      const result = store.bodies(rev.id).join("\n");
      const merges = writes.filter((w) => w.path.endsWith("/merge"));
      const city = repo === "Nexus2415/arnexyia-city";
      assert.equal(merges.length, city && !off ? 1 : 0, `${repo} off=${off}`);
      if (city && !off) {
        assert.deepEqual(merges[0], { method: "PUT", path: `/repos/${repo}/pulls/7/merge`, body: { sha: head, merge_method: "squash" } });
        assert.match(result, /Merged into Nexus2415\/arnexyia-city's main by the engine/);
      }
      if (city && off) assert.match(result, /City self-merge is off/);
      if (!city) assert.doesNotMatch(result, /Merged into|Not merged/);
    }
  }
});

// ---------- the board ----------

test("board: each task shows its newest loop step", () => {
  const s = (title: string, statusType: string, id = title) => ({ id, title, statusType });
  const m = reviewStatuses([
    s(reviewTitle("ARN-1", 1), "unstarted"),
    s(reviewTitle("ARN-2", 1), "started"),
    s(reviewTitle("ARN-3", 1), "completed"), s(reworkTitle("ARN-3", 1), "started"),
    s(reviewTitle("ARN-4", 1), "completed"), s(reworkTitle("ARN-4", 1), "completed"), s(reviewTitle("ARN-4", 2), "completed"),
    s(reviewTitle("ARN-5", 2), "canceled"), s(reviewTitle("ARN-5", 1), "completed"),
    s("[Engineer] Build", "started"),
  ]);
  assert.equal(m.get("ARN-1")!.text, "Review queued · Inspector");
  assert.equal(m.get("ARN-2")!.text, "Inspector reviewing");
  assert.equal(m.get("ARN-3")!.text, "Engineer fixing review findings");
  assert.equal(m.get("ARN-4")!.text, "Inspector passed it · ready for your merge");
  assert.equal(m.get("ARN-5")!.state, "owner");
  assert.equal(m.size, 5);
});
