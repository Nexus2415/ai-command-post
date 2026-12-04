// City self-merge (src/self-merge.ts, ARN-232): the engine may merge in Nexus2415/arnexyia-city and NOWHERE else.
// These tests are the wall: widen the list, add another merge call, or unprotect the file, and they fail.
// Synthetic only: a fake fetch stands in for GitHub.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { maySelfMerge, SELF_MERGE_REPO } from "../src/self-merge.ts";
import { prPath, selfMergeCityPullRequest, type ToolEnv } from "../src/tools.ts";

const CITY = "Nexus2415/arnexyia-city";
const SHA = "a".repeat(40);
const BRANCH = "acp/arn-10-page";

test("exactly one repository may self-merge, and it is City", () => {
  assert.equal(SELF_MERGE_REPO, "Nexus2415/arnexyia-city");
  const src = readFileSync(new URL("../src/self-merge.ts", import.meta.url), "utf8");
  const repoLiterals = [...src.matchAll(/"([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(repoLiterals, ["Nexus2415/arnexyia-city"], "no second repository name may appear in self-merge.ts");
  assert.equal(maySelfMerge(CITY), true);
  for (const other of ["Nexus2415/ai-command-post", "nexus2415/ai-command-post", "Nexus2415/opsdesk-harmony", "nexus2415/arnexyia-city",
    " Nexus2415/arnexyia-city", "Nexus2415/arnexyia-city ", "Nexus2415/arnexyia-city/../ai-command-post", "Nexus2415/arnexyia-city-2", "", null, undefined, ["Nexus2415/arnexyia-city"], { toString: () => CITY }]) {
    assert.equal(maySelfMerge(other), false, String(other));
  }
});

test("agents can't edit the wall: self-merge.ts is protected", () => {
  assert.throws(() => prPath("src/self-merge.ts"), /protected/);
});

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
}

test("the engine has exactly one merge call, inside selfMergeCityPullRequest, behind maySelfMerge", () => {
  const root = new URL("..", import.meta.url).pathname;
  const files = [...walk(join(root, "src")), ...walk(join(root, "api"))].filter((f) => /\.(ts|js)$/.test(f));
  const hits = files.flatMap((f) => readFileSync(f, "utf8").split("\n").map((l, i) => ({ f, i, l })).filter((x) => /\/merge\b|mergePullRequest|enablePullRequestAutoMerge|auto_merge/.test(x.l)));
  assert.equal(hits.length, 1, `merge calls found: ${hits.map((h) => `${h.f}:${h.i + 1}`).join(", ")}`);
  const tools = readFileSync(join(root, "src/tools.ts"), "utf8");
  const start = tools.indexOf("export async function selfMergeCityPullRequest(");
  const end = tools.indexOf("\n}\n", start);
  assert.ok(start > 0 && hits[0]!.f.endsWith("src/tools.ts"));
  const body = tools.slice(start, end);
  assert.ok(body.includes("/merge"), "the one merge call is in selfMergeCityPullRequest");
  assert.ok(body.indexOf("if (!maySelfMerge(repo)) throw") < body.indexOf("await gh("), "the repo check comes before any GitHub call");
});

function rig(o: { pr?: Record<string, unknown>; files?: string[]; checks?: string; statuses?: any[]; merged?: boolean; dryRun?: boolean; allowed?: string[] } = {}) {
  const calls: { method: string; path: string; body?: any }[] = [];
  const f = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    calls.push({ method: init.method ?? "GET", path: u.pathname, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (u.pathname === `/repos/${CITY}/pulls/7`) return Response.json({ state: "open", draft: false, user: { type: "Bot" }, base: { ref: "main", repo: { full_name: CITY } }, head: { ref: BRANCH, sha: SHA, repo: { full_name: CITY } }, ...o.pr });
    if (u.pathname === `/repos/${CITY}`) return Response.json({ default_branch: "main" });
    if (u.pathname.endsWith("/pulls/7/files")) return Response.json((o.files ?? ["public/index.html"]).map((filename) => ({ filename })));
    if (u.pathname.endsWith("/check-runs")) return Response.json({ check_runs: [{ name: "validate", status: "completed", conclusion: o.checks ?? "success" }] });
    if (u.pathname.endsWith("/status")) return Response.json({ statuses: o.statuses ?? [{ context: "Vercel", state: "success" }] });
    if (u.pathname.endsWith("/pulls/7/merge")) return Response.json({ merged: o.merged ?? true, message: "nope" });
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const env: ToolEnv = { githubToken: "t", dryRun: o.dryRun ?? false, f, policy: { allowPullRequests: true, allowedRepos: o.allowed ?? [CITY, "Nexus2415/ai-command-post"] }, comment: async () => {}, requestApproval: async () => {} };
  return { env, calls, merges: () => calls.filter((c) => c.path.endsWith("/merge")) };
}
const go = (r: ReturnType<typeof rig>, repo = CITY, expect = { branch: BRANCH, headSha: SHA }) => selfMergeCityPullRequest(r.env, repo, 7, expect);

test("Command Post (or any other repo) is refused before any GitHub call, even when allowed for everything else", async () => {
  const r = rig();
  await assert.rejects(go(r, "Nexus2415/ai-command-post"), /may merge only in Nexus2415\/arnexyia-city/);
  await assert.rejects(go(r, "nexus2415/arnexyia-city"), /may merge only/);
  assert.equal(r.calls.length, 0);
});

test("all conditions met: squash-merges at exactly the reviewed head", async () => {
  const r = rig();
  assert.match(await go(r), /Merged into Nexus2415\/arnexyia-city's main by the engine at aaaaaaa/);
  assert.deepEqual(r.merges(), [{ method: "PUT", path: `/repos/${CITY}/pulls/7/merge`, body: { sha: SHA, merge_method: "squash" } }]);
});

test("any miss leaves it for the owner and never merges", async () => {
  const cases: [string, Parameters<typeof rig>[0], RegExp, { branch: string; headSha: string }?][] = [
    ["draft", { pr: { draft: true } }, /still a draft/],
    ["closed", { pr: { state: "closed" } }, /closed/],
    ["person's PR", { pr: { user: { type: "User" } } }, /a person opened it/],
    ["other base", { pr: { base: { ref: "release", repo: { full_name: CITY } } } }, /default branch/],
    ["fork", { pr: { head: { ref: BRANCH, sha: SHA, repo: { full_name: "evil/arnexyia-city" } } } }, /another repository/],
    ["other branch", { pr: { head: { ref: "acp/other", sha: SHA, repo: { full_name: CITY } } } }, /not acp\/arn-10-page/],
    ["moved head", { pr: { head: { ref: BRANCH, sha: "b".repeat(40), repo: { full_name: CITY } } } }, /pushed after the review/],
    ["failing checks", { checks: "failure" }, /checks are failed/],
    ["vercel pending", { statuses: [{ context: "Vercel", state: "pending" }] }, /checks are pending/],
    ["protected file", { files: ["public/index.html", ".github/workflows/validate.yml"] }, /agents may never write/],
    ["rules file", { files: ["CLAUDE.md"] }, /agents may never write/],
    ["dry run", { dryRun: true }, /DRY RUN/],
    ["not allowed", { allowed: ["acme/app"] }, /__throws__/],
    ["human branch", {}, /isn't one the engine opened/, { branch: "claude/x", headSha: SHA }],
  ];
  for (const [name, o, want, expect] of cases) {
    const r = rig(o);
    if (want.source === "__throws__") await assert.rejects(go(r, CITY, expect), /not an allowed repository/, name);
    else assert.match(await go(r, CITY, expect), want, name);
    assert.equal(r.merges().length, 0, name);
  }
});

test("GitHub not confirming the merge is an error, not a success", async () => {
  await assert.rejects(go(rig({ merged: false })), /did not confirm the merge/);
});
