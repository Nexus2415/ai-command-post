// ARN-211: Vercel reports its build as a commit STATUS, not a check run, so the engine reads both; and after the
// Inspector's PASS the engine flips its own draft to Ready for review under strict conditions. Never merges.
// Synthetic only: a fake fetch stands in for GitHub.
import assert from "node:assert/strict";
import { test } from "node:test";
import { commitStatuses, markReadyForReview, reviewFacts, runTool, type ToolEnv } from "../src/tools.ts";

const REPO = "acme/app";
const SHA = "a".repeat(40);
const BRANCH = "acp/arn-10-page";
const passed = [{ id: 1, name: "validate", status: "completed", conclusion: "success", app: { slug: "github-actions" } }];
const vercel = (state: string, description = "") => ({ context: "Vercel", state, description });

function rig(o: { statuses?: any[][] | 403; pr?: Record<string, unknown>; graphql?: unknown; dryRun?: boolean; allowPullRequests?: boolean } = {}) {
  const calls: { method: string; path: string; body?: any }[] = [];
  let poll = 0;
  const f = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const u = new URL(url);
    calls.push({ method, path: u.pathname, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (u.pathname === `/repos/${REPO}/pulls/7`) return Response.json({ state: "open", draft: true, node_id: "PR_node7", head: { ref: BRANCH, sha: SHA }, ...o.pr });
    if (u.pathname === `/repos/${REPO}/pulls/7/files`) return Response.json([{ filename: "src/a.ts" }]);
    if (u.pathname.endsWith("/check-runs")) return Response.json({ check_runs: passed });
    if (u.pathname.endsWith("/status")) {
      if (o.statuses === 403) return new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403, headers: { "x-accepted-github-permissions": "statuses=read" } });
      const list = o.statuses ?? [[]];
      return Response.json({ statuses: list[Math.min(poll++, list.length - 1)] });
    }
    if (u.pathname === "/graphql") return Response.json(o.graphql ?? { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const env: ToolEnv = {
    githubToken: "t", dryRun: o.dryRun ?? false, f, policy: { allowPullRequests: o.allowPullRequests ?? true, allowedRepos: [REPO] },
    comment: async () => {}, requestApproval: async () => {}, openedBranches: new Set(), sleep: async () => {},
  };
  const graphql = () => calls.filter((c) => c.path === "/graphql");
  return { env, calls, graphql };
}
const checks = (env: ToolEnv) => runTool({ tool: "github.pr_checks", input: { repo: REPO, pr: 7 } }, ["github.pr_checks"], env);

test("pr_checks: a failed Vercel build fails the PR even when every check run passed", async () => {
  const r = rig({ statuses: [[vercel("failure", "Deployment has failed")]] });
  const out = await checks(r.env);
  assert.match(out.output, /FAILED/);
  assert.match(out.output, /- Vercel: failure\n  Deployment has failed/);
  assert.doesNotMatch(out.output, /ALL PASSED/);
});

test("pr_checks: waits while Vercel is still building, then passes", async () => {
  const r = rig({ statuses: [[vercel("pending")], [vercel("success")], [vercel("success")]] });
  const out = await checks(r.env);
  assert.match(out.output, /ALL PASSED/);
  assert.match(out.output, /- Vercel: success/);
});

test("pr_checks: an unreadable status says which permission is missing, and check runs still count", async () => {
  const r = rig({ statuses: 403 });
  const out = await checks(r.env);
  assert.match(out.output, /ALL PASSED/);
  assert.match(out.output, /could not be read: GitHub 403.*app permission needed: statuses=read/);
});

test("review facts: a failed Vercel build is a failing check, a pending one keeps it pending", async () => {
  assert.deepEqual((await reviewFacts(rig({ statuses: [[vercel("error")]] }).env, REPO, 7)).failing, ["Vercel"]);
  assert.equal((await reviewFacts(rig({ statuses: [[vercel("failure")]] }).env, REPO, 7)).checks, "failed");
  assert.equal((await reviewFacts(rig({ statuses: [[vercel("pending")]] }).env, REPO, 7)).checks, "pending");
  assert.equal((await reviewFacts(rig({ statuses: [[vercel("success")]] }).env, REPO, 7)).checks, "passed");
  assert.equal((await reviewFacts(rig({ statuses: [[]] }).env, REPO, 7)).checks, "passed", "no statuses at all is fine");
});

test("commitStatuses never throws: an error becomes a note", async () => {
  const s = await commitStatuses(rig({ statuses: 403 }).env, REPO, SHA);
  assert.deepEqual(s.list, []);
  assert.match(s.note!, /statuses=read/);
});

test("ready: an Inspector-passed draft at the checked head with green checks is marked Ready, by GraphQL id", async () => {
  const r = rig({ statuses: [[vercel("success")]] });
  const note = await markReadyForReview(r.env, REPO, 7, { branch: BRANCH, headSha: SHA });
  assert.match(note, /Marked Ready for review.*Merging is the owner's click/);
  assert.equal(r.graphql().length, 1);
  assert.equal(r.graphql()[0]!.body.variables.id, "PR_node7");
  assert.match(r.graphql()[0]!.body.query, /markPullRequestReadyForReview/);
  assert.ok(!r.calls.some((c) => /merge|reviews/.test(c.path)), "never merges or approves");
});

test("ready: every unsafe case leaves the draft alone and sends no mutation", async () => {
  const cases: [string, Parameters<typeof rig>[0], RegExp, string?][] = [
    ["new commits", { statuses: [[vercel("success")]], pr: { head: { ref: BRANCH, sha: "b".repeat(40) } } }, /pushed after the review/],
    ["other branch", { statuses: [[vercel("success")]], pr: { head: { ref: "acp/other", sha: SHA } } }, /not acp\/arn-10-page/],
    ["already ready", { statuses: [[vercel("success")]], pr: { draft: false } }, /Already Ready/],
    ["closed", { statuses: [[vercel("success")]], pr: { state: "closed" } }, /closed/],
    ["vercel failed", { statuses: [[vercel("failure")]] }, /checks are failed \(Vercel\)/],
    ["vercel building", { statuses: [[vercel("pending")]] }, /checks are pending/],
    ["status unreadable", { statuses: 403 }, /could not be read/],
    ["dry run", { dryRun: true }, /DRY RUN/],
    ["pull requests off", { allowPullRequests: false }, /pull requests are off/],
  ];
  for (const [name, o, want] of cases) {
    const r = rig(o);
    assert.match(await markReadyForReview(r.env, REPO, 7, { branch: BRANCH, headSha: SHA }), want, name);
    assert.equal(r.graphql().length, 0, name);
  }
  await assert.rejects(markReadyForReview(rig().env, "other/repo", 7, { branch: BRANCH, headSha: SHA }), /not an allowed repository/);
});

test("ready: a GraphQL error is reported, not read as success", async () => {
  const r = rig({ statuses: [[vercel("success")]], graphql: { errors: [{ message: "Resource not accessible by integration" }] } });
  await assert.rejects(markReadyForReview(r.env, REPO, 7, { branch: BRANCH, headSha: SHA }), /GitHub refused Ready for review: Resource not accessible/);
  const r2 = rig({ statuses: [[vercel("success")]], graphql: { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: true } } } } });
  await assert.rejects(markReadyForReview(r2.env, REPO, 7, { branch: BRANCH, headSha: SHA }), /did not confirm/);
});
