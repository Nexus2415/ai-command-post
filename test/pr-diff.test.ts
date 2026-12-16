// ARN-196: github.pr_diff lets a reviewer read what a pull request changed. Fake GitHub only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../src/policy.ts";
import { runTool, type ToolEnv } from "../src/tools.ts";
import { ROSTER } from "../src/roster.ts";

const REPO = "acme/app";
function rig(files: any[]) {
  const paths: string[] = [];
  const f = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    paths.push(`${init.method ?? "GET"} ${u.pathname}${u.search}`);
    if (u.pathname === `/repos/${REPO}/pulls/7`) return Response.json({ title: "ARN-1: change", head: { ref: "acp/x", sha: "b".repeat(40) } });
    if (u.pathname === `/repos/${REPO}/pulls/7/files`) {
      const page = Number(u.searchParams.get("page"));
      return Response.json(files.slice((page - 1) * 100, page * 100));
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const env: ToolEnv = { githubToken: "t", f, dryRun: false, policy: { allowPullRequests: false, allowedRepos: [REPO] }, comment: async () => {}, requestApproval: async () => {} };
  return { env, paths };
}
const file = (i: number, patchChars = 50) => ({ filename: `src/f${i}.ts`, status: "modified", additions: 2, deletions: 1, patch: `@@ -1 +1 @@\n-${"o".repeat(patchChars)}\n+new ${i}` });

test("lists every changed file and shows the diffs; read-only and only for allowed repos", async () => {
  const { env, paths } = rig([file(1), { filename: "logo.png", status: "added", additions: 0, deletions: 0 }]);
  const r = await runTool({ tool: "github.pr_diff", input: { repo: REPO, pr: 7 } }, ["github.pr_diff"], env);
  assert.equal(r.ok, true, r.output);
  assert.match(r.output, /^PR #7 "ARN-1: change" · branch acp\/x at bbbbbbb · 2 file\(s\) changed\n1\. src\/f1\.ts \(modified, \+2 -1\)\n2\. logo\.png \(added, \+0 -0\)/);
  assert.match(r.output, /--- 1\. src\/f1\.ts\n@@ -1 \+1 @@/);
  assert.match(r.output, /--- 2\. logo\.png\n\(no text diff/);
  assert.ok(paths.every((p) => p.startsWith("GET ")), "never writes");
  assert.equal(decide("github.pr_diff", { repo: REPO, pr: 7 }, { allowPullRequests: false, allowedRepos: [REPO] }).tier, "green");
  const other = await runTool({ tool: "github.pr_diff", input: { repo: "evil/repo", pr: 7 } }, ["github.pr_diff"], env);
  assert.equal(other.ok, false);
});

test("a big pull request pages: all files listed, patches continue from where the output ran out", async () => {
  const many = Array.from({ length: 150 }, (_, i) => file(i + 1, 3_000));
  const { env } = rig(many);
  const first = await runTool({ tool: "github.pr_diff", input: { repo: REPO, pr: 7 } }, ["github.pr_diff"], env);
  assert.match(first.output, /150 file\(s\) changed/);
  const next = Number(/call github\.pr_diff with "from": (\d+)/.exec(first.output)![1]);
  assert.ok(next > 1 && next < 150);
  const second = await runTool({ tool: "github.pr_diff", input: { repo: REPO, pr: 7, from: next } }, ["github.pr_diff"], env);
  assert.match(second.output, new RegExp(`--- ${next}\\. src/f${next}\\.ts`));
  assert.ok(first.output.length <= 12_100 && second.output.length <= 12_100);
  const bad = await runTool({ tool: "github.pr_diff", input: { repo: REPO, pr: 7, from: 0 } }, ["github.pr_diff"], env);
  assert.equal(bad.ok, false);
});

test("the Inspector and Engineer have the diff tool; the Inspector still has no write tool", () => {
  const inspector = ROSTER.find((m) => m.id === "inspector")!;
  assert.ok(inspector.tools.includes("github.pr_diff"));
  assert.ok(!inspector.tools.some((t) => /open_pull_request|update_pull_request|document\.create/.test(t)));
  assert.ok(ROSTER.find((m) => m.id === "engineer")!.tools.includes("github.pr_diff"));
});
