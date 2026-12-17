import { test } from "node:test";
import assert from "node:assert/strict";
import { handle } from "../api/workspace.js";
import { StoreError, createMemoryStore } from "../api/_lib/workspace-store.js";
import { ACTION_TTL_MS } from "../api/_lib/workspace-actions.js";
import { STUCK_AFTER_MS, agentProblem, lastDueSlot } from "../api/_lib/workspace-inbox.js";

// ARN-287: the owner's "Needs you" inbox. Built from durable rows only; reading it changes and sends nothing.
// Fake fetch and a memory store only; no real model, Linear or database is called.
const base = {
  ACP_SITE_PASSWORD: "synthetic-password",
  ACP_WORKSPACE_DB_URL: "https://synthetic.supabase.co",
  ACP_WORKSPACE_DB_KEY: "synthetic-service-key",
  ANTHROPIC_API_KEY: "synthetic-anthropic",
  LINEAR_API_KEY: "synthetic-linear",
  ACP_WORKSPACE_MONTHLY_BUDGET_USD: "5",
};
const CRON = { CRON_SECRET: "synthetic-cron-secret-that-is-long-enough-0123" };
const headers = { "x-acp-password": base.ACP_SITE_PASSWORD, origin: "https://acp.example", host: "acp.example" };
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
const usage = { input_tokens: 100, output_tokens: 20 };
const ISSUE = { title: "[Claude] Draft the Q1 outreach plan", description: "Secret-ish body text that must not show in the inbox." };

function setup(opts: { env?: object; store?: any; linearOk?: boolean; start?: string } = {}) {
  const store = opts.store ?? createMemoryStore();
  const env = { ...base, ...(opts.env ?? {}) };
  const calls: string[] = [];
  let clock = Date.parse(opts.start ?? "2026-11-25T06:00:00Z");
  const f = (async (url: any, init: any) => {
    const u = String(url), body = JSON.parse(init.body);
    calls.push(u);
    if (u.includes("api.linear.app")) {
      // An issue outside the Launch Operations board: approving a comment fails, as the real gate does.
      return json({ data: { issue: { id: "iss-1", identifier: body.variables?.id ?? "ARN-5", url: "https://linear.app/x", team: { id: "other" }, project: { id: "other" } } } });
    }
    return body.messages.length === 1
      ? json({ content: [{ type: "tool_use", id: "t0", name: body.tools?.some((t: any) => t.name === "propose_linear_comment") && body.messages[0].content.includes("comment") ? "propose_linear_comment" : "propose_linear_issue",
        input: body.messages[0].content.includes("comment") ? { issue: "ARN-5", body: "Status note." } : ISSUE }], usage })
      : json({ content: [{ type: "text", text: "Proposed; waiting for your approval." }], usage });
  }) as typeof fetch;
  const deps = { fetch: f, now: () => new Date(clock) };
  const call = (action: string, args: object = {}, h: object = headers) => handle({ method: "POST", headers: h, body: { action, args } }, env, () => store, deps);
  return { store, calls, call, advance: (ms: number) => { clock += ms; }, set: (iso: string) => { clock = Date.parse(iso); } };
}
async function thread(call: any, title = "Outreach") {
  const p = (await call("create_project", { name: "P" })).body;
  return { project: p.project, thread: (await call("create_thread", { projectId: p.project.id, title, model: "claude" })).body.thread };
}

test("ARN-287: an empty workspace has nothing waiting, and the inbox is behind the site password", async () => {
  const s = setup();
  const r = await s.call("inbox");
  assert.equal(r.status, 200);
  assert.deepEqual({ count: r.body.count, items: r.body.items, unreadable: r.body.unreadable }, { count: 0, items: [], unreadable: [] });
  const denied = await s.call("inbox", {}, { origin: "https://acp.example", host: "acp.example" });
  assert.equal(denied.status, 401);
});

test("ARN-287: a waiting proposal is listed with its thread and where it goes, never its text, until it is decided or expires", async () => {
  const s = setup();
  const { thread: t } = await thread(s.call, "Q1 outreach");
  await s.call("chat", { threadId: t.id, content: "Propose an issue" });
  const before = s.calls.length;
  const r = (await s.call("inbox")).body;
  assert.equal(s.calls.length, before, "reading the inbox made no network call");
  assert.equal(r.count, 1);
  const item = r.items[0];
  assert.equal(item.kind, "approval");
  assert.equal(item.threadId, t.id);
  assert.equal(item.thread, "Q1 outreach");
  assert.match(item.title, /^Approve or reject: /);
  assert.ok(item.due, "the expiry is shown");
  assert.ok(!JSON.stringify(r).includes("Secret-ish"), "the payload text is never in the inbox");
  // Expired: gone, with no write.
  s.advance(ACTION_TTL_MS + 1);
  assert.equal((await s.call("inbox")).body.count, 0);
});

test("ARN-287: approving or rejecting a proposal takes it off the list", async () => {
  const s = setup();
  const { thread: t } = await thread(s.call);
  await s.call("chat", { threadId: t.id, content: "Propose an issue" });
  const a = (await s.call("list_actions", { threadId: t.id })).body.actions[0];
  assert.equal((await s.call("decide_action", { id: a.id, decision: "reject" })).status, 200);
  assert.equal((await s.call("inbox")).body.count, 0);
});

test("ARN-287: an approved action that failed is listed for 7 days, with the reason", async () => {
  const s = setup();
  const { thread: t } = await thread(s.call);
  await s.call("chat", { threadId: t.id, content: "Propose a comment" });
  const a = (await s.call("list_actions", { threadId: t.id })).body.actions[0];
  assert.equal(a.kind, "linear_comment");
  assert.equal((await s.call("decide_action", { id: a.id, decision: "approve", confirm: a.confirm })).status, 502);
  const r = (await s.call("inbox")).body;
  assert.equal(r.count, 1);
  assert.equal(r.items[0].kind, "failed_action");
  assert.match(r.items[0].detail, /Nothing was posted/);
  s.advance(8 * 24 * 60 * 60 * 1000);
  assert.equal((await s.call("inbox")).body.count, 0, "older failures drop off");
});

test("ARN-287: Stop everything shows as an item; an unreadable switch is named as unreadable, not as running", async () => {
  const on = setup({ store: createMemoryStore({ control: true }) });
  assert.deepEqual((await on.call("inbox")).body.items.map((i: any) => i.kind), ["stopped"]);
  const odd = setup({ store: createMemoryStore({ control: "unreadable" }) });
  const r = (await odd.call("inbox")).body;
  assert.deepEqual(r.unreadable, ["the Stop everything switch"]);
  assert.equal(r.items.some((i: any) => i.kind === "stopped"), false);
});

test("ARN-287: a part that can't be read is reported as unreadable while the rest still shows", async () => {
  const store = createMemoryStore({ control: true });
  store.listWaitingActions = async () => { throw new StoreError("Workspace storage returned 500"); };
  const s = setup({ store });
  const r = (await s.call("inbox")).body;
  assert.deepEqual(r.unreadable, ["proposals waiting for approval"]);
  assert.deepEqual(r.items.map((i: any) => i.kind), ["stopped"]);
});

test("ARN-287: switched-on agents without the daily timer get one item; with it, a failed or missed run is listed", async () => {
  const noTimer = setup();
  const { project } = await thread(noTimer.call);
  assert.equal((await noTimer.call("add_agent", { projectId: project.id, name: "Morning check", prompt: "Check the board." })).status, 200);
  const r1 = (await noTimer.call("inbox")).body;
  assert.deepEqual(r1.items.map((i: any) => i.kind), ["timer"]);
  assert.match(r1.items[0].detail, /1 scheduled agent is switched on/);

  // With the timer: the memory store dates the agent 2026-10-21, so by 2026-11-25 14:00 UTC it missed today's run.
  const s = setup({ env: CRON, start: "2026-11-25T14:00:00Z" });
  const { project: p2 } = await thread(s.call);
  const agent = (await s.call("add_agent", { projectId: p2.id, name: "Morning check", prompt: "Check the board." })).body.agent;
  const missed = (await s.call("inbox")).body.items;
  assert.equal(missed.length, 1);
  assert.equal(missed[0].kind, "agent");
  assert.match(missed[0].detail, /was due 2026-11-25 12:00 UTC and didn't run/);
  const row = s.store._agent(agent.id);
  Object.assign(row, { last_run_at: "2026-11-25T12:05:00Z", last_status: "Done. Cost $0.010." });
  assert.equal((await s.call("inbox")).body.count, 0, "a finished run on time leaves nothing to do");
  Object.assign(row, { last_status: "Didn't finish: This would go over this month's budget." });
  assert.match((await s.call("inbox")).body.items[0].detail, /Its last run didn't finish: Didn't finish: This would go over/);
  // Switched off: no longer the owner's concern.
  await s.call("set_agent_enabled", { id: agent.id, enabled: false });
  assert.equal((await s.call("inbox")).body.count, 0);
});

test("ARN-287: missed-run and stuck-run rules", () => {
  const daily = { enabled: true, cadence: "daily", created_at: "2026-11-01T00:00:00Z", last_run_at: null, last_status: null };
  // Before the cron hour plus its grace hour, today's run isn't due yet: the last due slot is yesterday's.
  assert.equal(new Date(lastDueSlot(daily, new Date("2026-11-25T12:30:00Z"))!).toISOString(), "2026-11-24T12:00:00.000Z");
  assert.equal(new Date(lastDueSlot(daily, new Date("2026-11-25T13:00:00Z"))!).toISOString(), "2026-11-25T12:00:00.000Z");
  // Weekly on Monday (2026-11-23 was a Monday).
  const weekly = { ...daily, cadence: "weekly", weekday: 1 };
  assert.equal(new Date(lastDueSlot(weekly, new Date("2026-11-25T13:00:00Z"))!).toISOString(), "2026-11-23T12:00:00.000Z");
  // A run earlier on the slot's UTC day ("Run now" in the morning) is that day's run, as the cron's claim treats it.
  assert.equal(agentProblem({ ...daily, last_run_at: "2026-11-25T08:00:00Z", last_status: "Done. Cost $0.010." }, new Date("2026-11-25T14:00:00Z"), true), null);
  assert.match(agentProblem({ ...daily, last_run_at: "2026-11-24T23:59:00Z", last_status: "Done. Cost $0.010." }, new Date("2026-11-25T14:00:00Z"), true)!, /didn't run/);
  // An agent added after its last due time hasn't missed anything.
  assert.equal(agentProblem({ ...daily, created_at: "2026-11-25T12:30:00Z" }, new Date("2026-11-25T14:00:00Z"), true), null);
  // A run that started and never recorded an end.
  const now = new Date("2026-11-25T14:00:00Z");
  const running = { ...daily, last_status: "Running…", last_run_at: new Date(now.getTime() - STUCK_AFTER_MS - 1).toISOString() };
  assert.match(agentProblem(running, now, true)!, /never recorded how it ended/);
  assert.equal(agentProblem({ ...running, last_run_at: new Date(now.getTime() - 60_000).toISOString() }, now, true), null);
  // Off agents never count.
  assert.equal(agentProblem({ ...daily, enabled: false }, now, true), null);
});

test("ARN-287: the database queries are read-only GETs filtered to waiting and recently failed actions", async () => {
  const { createSupabaseStore } = await import("../api/_lib/workspace-store.js");
  const seen: { method: string; url: string }[] = [];
  const f = (async (url: any, init: any) => { seen.push({ method: init.method, url: String(url) }); return json([]); }) as typeof fetch;
  const db = createSupabaseStore(base, f);
  await db.listWaitingActions("2026-11-25T06:00:00.000Z");
  await db.listFailedActions("2026-11-18T06:00:00.000Z");
  assert.deepEqual(seen.map((c) => c.method), ["GET", "GET"]);
  const w = new URL(seen[0]!.url), fl = new URL(seen[1]!.url);
  assert.equal(w.pathname, "/rest/v1/ws_actions");
  assert.equal(w.searchParams.get("status"), "eq.proposed");
  assert.equal(w.searchParams.get("expires_at"), "gt.2026-11-25T06:00:00.000Z");
  assert.equal(fl.searchParams.get("status"), "eq.failed");
  assert.equal(fl.searchParams.get("decided_at"), "gte.2026-11-18T06:00:00.000Z");
});

test("ARN-287: every listed item keeps its thread link, even with proposals in more than 30 threads", async () => {
  const s = setup();
  const { project } = await thread(s.call);
  const ids: string[] = [];
  for (let i = 0; i < 35; i++) {
    const t = (await s.call("create_thread", { projectId: project.id, title: `T${i}`, model: "claude" })).body.thread;
    await s.call("chat", { threadId: t.id, content: "Propose an issue" });
    ids.push(t.id);
  }
  const r = (await s.call("inbox")).body;
  assert.equal(r.count, 35);
  assert.ok(r.items.every((i: any) => i.threadId && i.projectId === project.id && /^T\d+$/.test(i.thread)), "no item lost its link");
  assert.deepEqual(new Set(r.items.map((i: any) => i.threadId)), new Set(ids));
});

test("ARN-287: thread titles are read in one GET for well-formed ids only", async () => {
  const { createSupabaseStore } = await import("../api/_lib/workspace-store.js");
  const seen: string[] = [];
  const f = (async (url: any) => { seen.push(String(url)); return json([]); }) as typeof fetch;
  const db = createSupabaseStore(base, f);
  const a = "11111111-1111-4111-8111-111111111111", b = "22222222-2222-4222-8222-222222222222";
  await db.getThreadsByIds([a, "not-an-id),title.eq.x", b]);
  assert.equal(seen.length, 1);
  const u = new URL(seen[0]!);
  assert.equal(u.searchParams.get("id"), `in.(${a},${b})`);
  assert.equal(u.searchParams.get("select"), "id,project_id,title");
});

test("ARN-287: the workspace page has no duplicate element ids, and the inbox script only uses its own", async () => {
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../dashboard/workspace.html", import.meta.url), "utf8");
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids.filter((v, i) => ids.indexOf(v) !== i), [], "every id appears once");
  const js = readFileSync(new URL("../dashboard/workspace.js", import.meta.url), "utf8");
  const start = js.indexOf("async function loadInbox()");
  const body = js.slice(start, js.indexOf("\n  }\n", start));
  const used = [...body.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(used)].sort(), ["ibH", "ibList", "ibPanel", "ibUnread"]);
  for (const id of used) assert.ok(ids.includes(id), `${id} exists on the page`);
});
