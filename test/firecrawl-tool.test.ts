// ARN-45 finding: Firecrawl calls spend account credits, so dry-run mode must never reach the API.
// Synthetic only: a fake fetch records requests; nothing reaches Firecrawl.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runTool, type ToolEnv } from "../src/tools.ts";

function rig(dryRun: boolean) {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(new URL(url).pathname);
    const json = url.endsWith("/v2/search")
      ? { success: true, data: { web: [{ title: "T", url: "https://example.com", description: "d" }] } }
      : { success: true, data: { markdown: "# page" } };
    return new Response(JSON.stringify(json), { status: 200 });
  }) as unknown as typeof fetch;
  const env: ToolEnv = { firecrawlKey: "fc-test", dryRun, f, policy: { allowPullRequests: false, allowedRepos: [] }, comment: async () => {}, requestApproval: async () => {} };
  const run = (tool: string, input: Record<string, unknown>) => runTool({ tool, input }, [tool], env);
  return { calls, run };
}

test("a dry run never calls Firecrawl search or scrape", async () => {
  const { calls, run } = rig(true);
  const s = await run("firecrawl.search", { query: "acme pricing" });
  const p = await run("firecrawl.scrape", { url: "https://example.com/a" });
  assert.match(s.output, /DRY RUN: would search the web for "acme pricing"/);
  assert.match(p.output, /DRY RUN: would fetch https:\/\/example\.com\/a/);
  assert.deepEqual(calls, []);
});

test("a dry run still refuses a non-https scrape before anything else", async () => {
  const { calls, run } = rig(true);
  const r = await run("firecrawl.scrape", { url: "http://example.com" });
  assert.match(r.output, /Only https URLs may be scraped/);
  assert.deepEqual(calls, []);
});

test("outside a dry run the tools call Firecrawl as before", async () => {
  const { calls, run } = rig(false);
  const s = await run("firecrawl.search", { query: "q" });
  const p = await run("firecrawl.scrape", { url: "https://example.com" });
  assert.match(s.output, /https:\/\/example\.com/);
  assert.equal(p.output, "# page");
  assert.deepEqual(calls, ["/v2/search", "/v2/scrape"]);
});

test("a task's searches are capped, so a confused agent can't drain the Firecrawl credits", async () => {
  const { SEARCHES_PER_TASK } = await import("../src/tools.ts");
  assert.equal(SEARCHES_PER_TASK, 10);
  const calls2: string[] = [];
  const f = (async (url: string) => { calls2.push(url); return new Response(JSON.stringify({ data: { web: [] } }), { status: 200 }); }) as unknown as typeof fetch;
  const e: ToolEnv = { firecrawlKey: "fc-test", dryRun: false, f, searchesLeft: 2, policy: { allowPullRequests: false, allowedRepos: [] }, comment: async () => {}, requestApproval: async () => {} };
  const one = () => runTool({ tool: "firecrawl.search", input: { query: "q" } }, ["firecrawl.search"], e);
  assert.ok((await one()).ok);
  assert.ok((await one()).ok);
  const third = await one();
  assert.equal(third.ok, false);
  assert.match(third.output, /used all its web searches/);
  assert.equal(calls2.length, 2, "the refused search never reached Firecrawl");
});

test("search snippets are cut to one short line, so a long result doesn't bloat every later reply", async () => {
  const f = (async () => new Response(JSON.stringify({ data: { web: [{ title: "T", url: "https://a.example", description: "x\n".repeat(1000) }] } }), { status: 200 })) as unknown as typeof fetch;
  const e: ToolEnv = { firecrawlKey: "fc-test", dryRun: false, f, policy: { allowPullRequests: false, allowedRepos: [] }, comment: async () => {}, requestApproval: async () => {} };
  const r = await runTool({ tool: "firecrawl.search", input: { query: "q" } }, ["firecrawl.search"], e);
  assert.ok(r.ok);
  assert.ok(r.output.length < 400, `got ${r.output.length} characters`);
  assert.match(r.output, /https:\/\/a\.example/);
});

test("ARN-283: a scrape records an engine receipt only for real text, never in a dry run", async () => {
  const { sourcesSection } = await import("../src/tools.ts");
  for (const dryRun of [true, false]) {
    const receipts: import("../src/tools.ts").ResearchReceipt[] = [];
    const f = (async () => new Response(JSON.stringify({ success: true, data: { markdown: "# page", metadata: { statusCode: "200" } } }))) as unknown as typeof fetch;
    const env: ToolEnv = { firecrawlKey: "fc-test", dryRun, f, researchReceipts: receipts, policy: { allowPullRequests: false, allowedRepos: [] }, comment: async () => {}, requestApproval: async () => {} };
    await runTool({ tool: "firecrawl.scrape", input: { url: "https://example.com/a" } }, ["firecrawl.scrape"], env);
    assert.equal(receipts.length, dryRun ? 0 : 1);
    if (!dryRun) {
      assert.equal(receipts[0]!.url, "https://example.com/a");
      assert.equal(receipts[0]!.bytes, 6);
      assert.equal(receipts[0]!.status, null, "a non-numeric status is not recorded");
    }
  }
  const empty: import("../src/tools.ts").ResearchReceipt[] = [];
  const f = (async () => new Response(JSON.stringify({ success: true, data: {} }))) as unknown as typeof fetch;
  await runTool({ tool: "firecrawl.scrape", input: { url: "https://example.com/b" } }, ["firecrawl.scrape"], { firecrawlKey: "k", dryRun: false, f, researchReceipts: empty, policy: { allowPullRequests: false, allowedRepos: [] }, comment: async () => {}, requestApproval: async () => {} });
  assert.equal(empty.length, 0, "an empty page is not a source");

  assert.equal(sourcesSection([], "No links here.", "task"), "");
  assert.equal(sourcesSection([], "See https://given.example/x", "Read https://given.example/x"), "", "a link the task supplied is not flagged");
  const many = Array.from({ length: 12 }, (_, i) => ({ url: `https://s.example/${i}`, readAt: "2026-12-16T00:00:00.000Z", bytes: 1, sha256: "a".repeat(64), status: 200 }));
  const s = sourcesSection(many, "", "");
  assert.equal(s.match(/^- https:\/\/s\.example/gm)!.length, 10);
  assert.match(s, /- …and 2 more$/);
});
