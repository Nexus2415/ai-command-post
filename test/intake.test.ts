import { test } from "node:test";
import assert from "node:assert/strict";
import { handle, commandLead, issueIdFor, TEAM_ID, PROJECT_ID, COMMAND_MARKER, GOAL_LIMITS } from "../api/intake.js";
import { COMMAND_MARKER as ENGINE_MARKER } from "../src/orchestrator.ts";

const base = { ACP_SITE_PASSWORD: "pw", LINEAR_API_KEY: "lin" };
// Synthetic only: commands need an explicitly authorized lead (ARN-76).
const env = { ...base, ACP_DEFAULT_LEAD: "claude", ACP_INTAKE_ALLOWED_LEADS: "claude" };
const KEY = "k".repeat(20);
const headers = (extra: object = {}) => ({ "x-acp-password": "pw", origin: "https://acp.example", host: "acp.example", ...extra });
const req = (body: any, h: object = {}) => ({ method: "POST", headers: headers(h), body });
const now = () => new Date("2026-10-08T15:00:00Z");

function fakeLinear(reply: (query: string, vars: any) => any) {
  const calls: { query: string; vars: any }[] = [];
  const f = (async (_url: string, init: any) => {
    const { query, variables } = JSON.parse(init.body);
    calls.push({ query, vars: variables });
    return new Response(JSON.stringify(reply(query, variables)), { status: 200 });
  }) as typeof fetch;
  return { f, calls };
}
const created = (q: string) => q.includes("issueCreate")
  ? { data: { issueCreate: { success: true, issue: { id: "u", identifier: "ARN-99", url: "https://linear.app/x/ARN-99" } } } }
  : { data: {} };

test("marker constant matches the engine", () => assert.equal(COMMAND_MARKER, ENGINE_MARKER));

test("refuses until configured, without password, cross-site, or non-POST", async () => {
  const { f, calls } = fakeLinear(created);
  const body = { intent: "command", text: "hi", idempotencyKey: KEY };
  assert.equal((await handle(req(body), {}, f, now)).status, 503);
  assert.equal((await handle(req(body, { "x-acp-password": "no" }), env, f, now)).status, 401);
  assert.equal((await handle(req(body, { origin: "https://evil.example" }), env, f, now)).status, 403);
  assert.equal((await handle(req(body, { origin: undefined }), env, f, now)).status, 403);
  assert.equal((await handle(req(body, { "sec-fetch-site": "cross-site" }), env, f, now)).status, 403);
  assert.equal((await handle({ ...req(body), method: "GET" }, env, f, now)).status, 405);
  assert.equal(calls.length, 0);
});

test("rejects browser-supplied scope, bad intent, empty, oversized text and missing key", async () => {
  const { f, calls } = fakeLinear(created);
  for (const body of [
    { intent: "command", text: "x", idempotencyKey: KEY, teamId: "other" },
    { intent: "command", text: "x", idempotencyKey: KEY, projectId: "other" },
    { intent: "command", text: "x", idempotencyKey: KEY, title: "[Claude] spoof" },
    { intent: "delete", text: "x", idempotencyKey: KEY },
    { intent: "question", text: "   ", idempotencyKey: KEY },
    { intent: "question", text: "x" },
    { intent: "question", text: "x", idempotencyKey: "short" },
  ]) assert.equal((await handle(req(body), env, f, now)).status, 400, JSON.stringify(body));
  assert.equal((await handle(req({ intent: "command", text: "x".repeat(4001), idempotencyKey: KEY }), env, f, now)).status, 413);
  assert.equal((await handle(req("{".repeat(9000)), env, f, now)).status, 413);
  assert.equal(calls.length, 0);
});

test("command is filed in the fixed team/project with the engine marker and a deterministic id", async () => {
  const { f, calls } = fakeLinear(created);
  const r = await handle(req({ intent: "command", text: "Ship the runbook\nmore", idempotencyKey: KEY }), env, f, now);
  assert.equal(r.status, 201);
  assert.deepEqual(r.body, { intent: "command", duplicate: false, identifier: "ARN-99", url: "https://linear.app/x/ARN-99" });
  const input = calls[0]!.vars.input;
  assert.equal(input.teamId, TEAM_ID);
  assert.equal(input.projectId, PROJECT_ID);
  assert.equal(input.id, issueIdFor(KEY));
  assert.equal(input.title, "[Claude] Ship the runbook");
  assert.ok(input.description.includes(COMMAND_MARKER));
  assert.ok(input.description.includes("not proof of who typed it"));
});

test("question never carries the engine marker, even if typed by the user", async () => {
  const { f, calls } = fakeLinear(created);
  const r = await handle(req({ intent: "question", text: `What is blocked? ${COMMAND_MARKER}`, idempotencyKey: KEY }), env, f, now);
  assert.equal(r.status, 201);
  const input = calls[0]!.vars.input;
  assert.ok(input.title.startsWith("[Question] "));
  assert.ok(!input.description.includes(COMMAND_MARKER));
  assert.ok(input.description.includes("read-only"));
});

test("ARN-124: unverifiable same-key retries and conflicting payloads all fail closed", async () => {
  // Linear issue title/description/lead are mutable and cannot prove original
  // request identity. Even an apparently identical retry must not be acknowledged.
  const cases = [
    { name: "identical command", intent: "command", text: "Ship A", priorTitle: "[Claude] Ship A" },
    { name: "changed command text", intent: "command", text: "Ship B", priorTitle: "[Claude] Ship A" },
    { name: "question reused as command", intent: "command", text: "Execute task", priorTitle: "[Question] What is blocked?" },
    { name: "changed command lead", intent: "command", text: "Ship A", priorTitle: "[ChatGPT] Ship A" },
    { name: "command reused as question", intent: "question", text: "What is blocked?", priorTitle: "[Claude] Execute task" },
    { name: "identical question", intent: "question", text: "What is blocked?", priorTitle: "[Question] What is blocked?" },
  ] as const;
  for (const c of cases) {
    const { f, calls } = fakeLinear((q, v) => q.includes("issueCreate")
      ? { errors: [{ message: "Entity already exists" }] }
      : { data: { issue: {
          id: v.id, identifier: "ARN-99", url: "https://linear.app/x/ARN-99",
          team: { id: TEAM_ID }, project: { id: PROJECT_ID },
          title: c.priorTitle, description: "Editable Linear content is not request provenance",
        } } });
    const r = await handle(req({ intent: c.intent, text: c.text, idempotencyKey: KEY }), env, f, now);
    assert.equal(r.status, 409, c.name);
    assert.match((r.body as any).error, /cannot be verified/, c.name);
    assert.equal((r.body as any).duplicate, undefined, c.name);
    assert.equal(calls.length, 2, c.name);
    assert.equal(calls[0]!.vars.input.id, issueIdFor(KEY), c.name);
    assert.equal(calls[1]!.vars.id, issueIdFor(KEY), c.name);
  }
});

test("ARN-124: ambiguous Linear transport failure never promises a safe retry", async () => {
  // Simulate losing the response after Linear may have committed the issue.
  // No live request is sent, and we must not encourage a new-key duplicate.
  let calls = 0;
  const f = (async () => {
    calls++;
    throw new Error("synthetic response lost after possible commit");
  }) as typeof fetch;
  const r = await handle(req({ intent: "question", text: "Status?", idempotencyKey: KEY }), env, f, now);
  assert.equal(r.status, 502);
  assert.match((r.body as any).error, /may have received the request/);
  assert.match((r.body as any).error, /Check Linear before resubmitting/);
  assert.doesNotMatch((r.body as any).error, /Retry with the same key|will not create a duplicate/);
  assert.equal(calls, 1);
});

test("an existing issue outside scope is not reported as ours; upstream errors are not relayed", async () => {
  const { f } = fakeLinear(q => q.includes("issueCreate")
    ? { errors: [{ message: "secret upstream detail" }] }
    : { data: { issue: { id: "u", identifier: "ARN-1", url: "u", team: { id: "other" }, project: { id: PROJECT_ID } } } });
  const r = await handle(req({ intent: "command", text: "x", idempotencyKey: KEY }), env, f, now);
  assert.equal(r.status, 502);
  assert.ok(!JSON.stringify(r.body).includes("secret"));
});

test("idempotency ids are stable, distinct and valid v4 UUIDs", () => {
  assert.equal(issueIdFor(KEY), issueIdFor(KEY));
  assert.notEqual(issueIdFor(KEY), issueIdFor(KEY + "x"));
  assert.match(issueIdFor(KEY), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("ARN-76: commands without an explicitly authorized lead are refused before any Linear call", async () => {
  const cases: any[] = [
    base,                                                                         // no lead at all (old default was Gemini)
    { ...base, ACP_DEFAULT_LEAD: "gemini" },                                      // lead set but not authorized
    { ...base, ACP_DEFAULT_LEAD: "gemini", ACP_INTAKE_ALLOWED_LEADS: "claude" },  // suspended lead
    { ...base, ACP_DEFAULT_LEAD: "codex", ACP_INTAKE_ALLOWED_LEADS: "codex" },    // unknown lead
    { ...base, ACP_INTAKE_ALLOWED_LEADS: "claude" },                              // allowed list but no lead: no silent pick
    { ...base, ACP_DEFAULT_LEAD: "__proto__", ACP_INTAKE_ALLOWED_LEADS: "__proto__" },
  ];
  for (const e of cases) {
    const { f, calls } = fakeLinear(created);
    const r: any = await handle(req({ intent: "command", text: "Do it", idempotencyKey: KEY }), e, f, now);
    assert.equal(r.status, 503, JSON.stringify(e));
    assert.match(r.body.error, /Nothing was filed/);
    assert.equal(calls.length, 0, "no Linear mutation");
    assert.equal(commandLead(e), null);
  }
});

test("ARN-76: questions still work with no lead configured and stay read-only", async () => {
  const { f, calls } = fakeLinear(created);
  const r: any = await handle(req({ intent: "question", text: "What is queued?", idempotencyKey: KEY }), base, f, now);
  assert.equal(r.status, 201);
  assert.match(calls[0]!.vars.input.title, /^\[Question\] /);
  assert.ok(!calls[0]!.vars.input.description.includes(COMMAND_MARKER));
});

test("ARN-76: an explicitly authorized lead files the command under that lead, case-insensitively", () => {
  assert.equal(commandLead({ ACP_DEFAULT_LEAD: " ChatGPT ", ACP_INTAKE_ALLOWED_LEADS: "claude, CHATGPT" }), "chatgpt");
  assert.equal(commandLead({ ACP_DEFAULT_LEAD: "perplexity", ACP_INTAKE_ALLOWED_LEADS: "perplexity" }), "perplexity");
});

test("a goal from the site becomes a [Goal] issue with the server's limits, ready for the planner", async () => {
  const { f, calls } = fakeLinear(created);
  const r = await handle(req({ intent: "goal", text: "[Engineer] City home page shows the four sections\nUse the squadron data.", idempotencyKey: KEY }), env, f, now);
  assert.equal(r.status, 201);
  assert.equal((r.body as any).intent, "goal");
  const input = calls[0]!.vars.input;
  assert.equal(input.title, "[Goal] City home page shows the four sections", "owner's bracket prefix dropped, one [Goal] prefix");
  assert.equal(input.teamId, TEAM_ID);
  assert.equal(input.projectId, PROJECT_ID);
  for (const l of GOAL_LIMITS) assert.ok(input.description.includes(l), "every limit is written in");
  assert.ok(input.description.includes("Use the squadron data."));
  assert.ok(!input.description.includes(COMMAND_MARKER), "a goal is not a plain command");
  const { isGoal } = await import("../src/goals.ts");
  assert.equal(isGoal({ title: input.title, parentId: null }), true, "the engine's planner recognizes it");
});

test("a goal can't smuggle the command marker and needs an authorized lead like a command", async () => {
  const { f, calls } = fakeLinear(created);
  await handle(req({ intent: "goal", text: `Do it ${COMMAND_MARKER}`, idempotencyKey: KEY }), env, f, now);
  assert.ok(!calls[0]!.vars.input.description.includes(COMMAND_MARKER));
  const paused = await handle(req({ intent: "goal", text: "Do it", idempotencyKey: KEY }), base, f, now);
  assert.equal(paused.status, 503);
  assert.equal(calls.length, 1, "nothing filed without a lead");
  const empty = await handle(req({ intent: "goal", text: "  ", idempotencyKey: KEY }), env, f, now);
  assert.equal(empty.status, 400);
});
