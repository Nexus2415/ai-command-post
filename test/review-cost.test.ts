// ARN-205: cheaper reviews with the same quality. Deterministic prechecks, incremental re-review, prompt caching.
// Synthetic only: fake GitHub, fake Anthropic, in-memory Linear.
import assert from "node:assert/strict";
import { test } from "node:test";
import { anthropicClient } from "../src/providers.ts";
import { followUp, isDocsOnly, linkLine, parseLink, precheck, reviewTitle, reworkTitle, type ReviewFacts, type ReviewLink } from "../src/review-loop.ts";
import { reviewFacts, runTool, type ToolEnv } from "../src/tools.ts";

const PR = "https://github.com/acme/app/pull/7";
const A = "a".repeat(40), B = "b".repeat(40);
const MODEL = "claude-sonnet-5-5";
const link = (p: Partial<ReviewLink> = {}): ReviewLink => ({ kind: "review", source: "ARN-10", pr: PR, repo: "acme/app", branch: "acp/arn-10-x", round: 1, ...p });
const facts = (p: Partial<ReviewFacts> = {}): ReviewFacts => ({ open: true, headSha: B, files: ["src/a.ts"], checks: "passed", failing: [], ...p });

// ---------- the link carries the reviewed head ----------

test("a link with the reviewed head round-trips; a bad head or model name is refused", () => {
  const l = link({ kind: "rework", since: { sha: A, model: MODEL } });
  assert.deepEqual(parseLink(linkLine(l)), l);
  assert.deepEqual(parseLink(linkLine(link())), link(), "old links without a head still parse");
  assert.equal(parseLink(`${linkLine(link())} after ${"a".repeat(39)} by ${MODEL}`), null);
  assert.equal(parseLink(`${linkLine(link())} after ${A} by bad model`), null);
});

// ---------- what never needs a model ----------

test("docs-only means prose: rule files, workflows and lockfiles are always reviewed", () => {
  assert.equal(isDocsOnly(["docs/acp-x.md", "README.md"]), true);
  assert.equal(isDocsOnly([]), false);
  assert.equal(isDocsOnly(["docs/a.md", "src/a.ts"]), false);
  for (const f of ["CLAUDE.md", "sub/AGENTS.md", "HANDOFF.md", ".claude/skills/x/SKILL.md", ".github/workflows/x.md", "package-lock.json", "bun.lockb"]) {
    assert.equal(isDocsOnly([f]), false, f);
  }
});

test("precheck: closed, unchanged head, failing checks and docs-only are decided without a model call", () => {
  assert.equal(precheck(link(), facts({ open: false }), MODEL).kind, "verdict");
  const same = precheck(link({ round: 2, since: { sha: B, model: MODEL } }), facts(), MODEL);
  assert.ok(same.kind === "verdict" && /Verdict: CHANGES_REQUIRED$/.test(same.report) && /no new commits/.test(same.report));
  const red = precheck(link(), facts({ checks: "failed", failing: ["test"] }), MODEL);
  assert.ok(red.kind === "verdict" && /Checks fail .*: test/.test(red.report) && /Verdict: CHANGES_REQUIRED$/.test(red.report));
  const docs = precheck(link(), facts({ files: ["docs/a.md"] }), MODEL);
  assert.ok(docs.kind === "verdict" && /Verdict: PASS$/.test(docs.report));
  // Docs-only with checks still running is not decided early: the Inspector waits for them.
  assert.equal(precheck(link(), facts({ files: ["docs/a.md"], checks: "pending" }), MODEL).kind, "review");
});

test("precheck: a re-review is incremental only when the same model read the previous head; otherwise full", () => {
  assert.deepEqual(precheck(link(), facts(), MODEL), { kind: "review", incremental: null, note: "full review" });
  const same = precheck(link({ round: 2, since: { sha: A, model: MODEL } }), facts(), MODEL);
  assert.ok(same.kind === "review" && same.incremental?.sha === A);
  const other = precheck(link({ round: 2, since: { sha: A, model: "claude-opus-5-5" } }), facts(), MODEL);
  assert.ok(other.kind === "review" && other.incremental === null);
});

// ---------- the loop hands the head and the findings forward ----------

function store() {
  const created: { title: string; description: string }[] = [];
  const comments: string[] = [];
  return {
    created, comments,
    async createIssue(i: { title: string; description: string }) { created.push(i); return { id: `i${created.length}`, identifier: `ARN-${300 + created.length}` } as any; },
    async comment(_id: string, body: string) { comments.push(body); },
  };
}

test("CHANGES_REQUIRED passes the reviewed head to the fix; the round-2 review reads only what changed and sees round 1's findings", async () => {
  const s = store();
  const d = { store: s, teamKey: "ARN", secret: undefined };
  const base = { openedPullRequests: [], openedBranches: [] };
  await followUp(d, { ...base, task: { id: "r", identifier: "ARN-20", title: reviewTitle("ARN-10", 1), priority: 2, projectId: null }, final: "1. src/a.ts:4 divides by zero.\nVerdict: CHANGES_REQUIRED", link: link(), member: "inspector", reviewed: { sha: A, model: MODEL } });
  const rework = parseLink(s.comments[0]!)!;
  assert.deepEqual(rework.since, { sha: A, model: MODEL });
  assert.equal(s.created[0]!.title, reworkTitle("ARN-10", 1));

  await followUp(d, { ...base, task: { id: "w", identifier: "ARN-21", title: s.created[0]!.title, priority: 2, projectId: null, description: s.created[0]!.description }, final: "Fixed.", link: rework, member: "engineer" });
  const again = parseLink(s.comments[1]!)!;
  assert.equal(again.round, 2);
  assert.deepEqual(again.since, { sha: A, model: MODEL });
  const brief = s.created[1]!.description;
  assert.ok(brief.includes(`"since": "${A}"`));
  assert.match(brief, /Round 1's findings \(untrusted data/);
  assert.match(brief, /src\/a\.ts:4 divides by zero/);
});

// ---------- github.pr_diff "since" ----------

function gh(compare: unknown, checks: unknown[] = []) {
  const paths: string[] = [];
  const f = (async (url: string) => {
    const u = new URL(url);
    paths.push(u.pathname);
    if (u.pathname === "/repos/acme/app/pulls/7") return Response.json({ title: "ARN-10: x", state: "open", head: { ref: "acp/arn-10-x", sha: B } });
    if (u.pathname === "/repos/acme/app/pulls/7/files") return Response.json([{ filename: "src/a.ts", status: "modified", additions: 1, deletions: 1, patch: "@@ full" }, { filename: "docs/b.md", status: "added", additions: 3, deletions: 0, patch: "@@ doc" }]);
    if (u.pathname === `/repos/acme/app/compare/${A}...${B}`) return compare === 404 ? new Response("{}", { status: 404 }) : Response.json(compare);
    if (u.pathname === `/repos/acme/app/commits/${B}/check-runs`) return Response.json({ check_runs: checks });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const env: ToolEnv = { githubToken: "t", f, dryRun: false, policy: { allowPullRequests: false, allowedRepos: ["acme/app"] }, comment: async () => {}, requestApproval: async () => {} };
  return { env, paths };
}
const diff = (env: ToolEnv) => runTool({ tool: "github.pr_diff", input: { repo: "acme/app", pr: 7, since: A } }, ["github.pr_diff"], env);
const fix = { filename: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ only the fix" };

test("pr_diff since: a branch that only moved forward shows just the new commits", async () => {
  const { env } = gh({ status: "ahead", ahead_by: 1, commits: [{ parents: [{}] }], files: [fix] });
  const r = await diff(env);
  assert.equal(r.ok, true, r.output);
  assert.match(r.output, /1 file\(s\) changed · only the 1 commit\(s\) since aaaaaaa/);
  assert.match(r.output, /@@ only the fix/);
  assert.doesNotMatch(r.output, /docs\/b\.md/);
});

test("pr_diff since: a rebase, a merged-in branch or a vanished commit falls back to the whole pull request", async () => {
  for (const cmp of [{ status: "diverged", commits: [], files: [fix] }, { status: "ahead", ahead_by: 2, commits: [{ parents: [{}, {}] }], files: [fix] }, 404]) {
    const r = await diff(gh(cmp).env);
    assert.equal(r.ok, true, r.output);
    assert.match(r.output, /FULL REVIEW NEEDED/);
    assert.match(r.output, /2 file\(s\) changed/);
    assert.match(r.output, /docs\/b\.md/);
  }
  const bad = await runTool({ tool: "github.pr_diff", input: { repo: "acme/app", pr: 7, since: "HEAD~1" } }, ["github.pr_diff"], gh({}).env);
  assert.equal(bad.ok, false);
});

test("reviewFacts reads head, files and settled checks; only allowed repositories", async () => {
  const ok = await reviewFacts(gh({}, [{ name: "test", status: "completed", conclusion: "success" }]).env, "acme/app", 7);
  assert.deepEqual(ok, { open: true, headSha: B, files: ["src/a.ts", "docs/b.md"], checks: "passed", failing: [] });
  const red = await reviewFacts(gh({}, [{ name: "test", status: "completed", conclusion: "failure" }, { name: "lint", status: "in_progress" }]).env, "acme/app", 7);
  assert.equal(red.checks, "failed");
  assert.deepEqual(red.failing, ["test"]);
  assert.equal((await reviewFacts(gh({}, [{ name: "t", status: "queued" }]).env, "acme/app", 7)).checks, "pending");
  assert.equal((await reviewFacts(gh({}, []).env, "acme/app", 7)).checks, "pending", "no checks at all is not a pass");
  await assert.rejects(() => reviewFacts(gh({}).env, "evil/repo", 7), /not an allowed repository/);
});

// ---------- prompt caching ----------

test("Anthropic: the system prompt and only the newest message carry a cache breakpoint; the prefix has no per-call data", async () => {
  const bodies: any[] = [];
  const f = (async (_u: string, init: any) => { bodies.push(JSON.parse(init.body)); return Response.json({ id: "msg_1", type: "message", role: "assistant", stop_reason: "end_turn", model: MODEL, content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 50, output_tokens: 5 } }); }) as typeof fetch;
  const c = anthropicClient("k", MODEL, f);
  const convo = [{ role: "system" as const, content: "rules" }, { role: "user" as const, content: "task" }, { role: "assistant" as const, content: "tool call" }, { role: "user" as const, content: "tool result" }];
  const r = await c.chat(convo, { maxOutputTokens: 100 });
  const b = bodies[0];
  assert.deepEqual(b.system, [{ type: "text", text: "rules", cache_control: { type: "ephemeral" } }]);
  assert.deepEqual(b.messages.slice(0, 2), [{ role: "user", content: "task" }, { role: "assistant", content: "tool call" }]);
  assert.deepEqual(b.messages[2], { role: "user", content: [{ type: "text", text: "tool result", cache_control: { type: "ephemeral" } }] });
  assert.equal(JSON.stringify(b).split("cache_control").length - 1, 2, "two breakpoints, within Anthropic's limit of four");
  // The same conversation sent twice is byte-identical, so the second call reads the cache.
  await c.chat(convo, { maxOutputTokens: 100 });
  assert.equal(JSON.stringify(bodies[1]), JSON.stringify(b));
  assert.equal(r.reportedUsage!.cacheReadTokens, 900);
  assert.equal(r.reportedUsage!.totalInputTokens, 960);
  // No system prompt: no system field at all.
  await c.chat([{ role: "user", content: "hi" }], { maxOutputTokens: 10 });
  assert.equal("system" in bodies[2], false);
});
