// ARN-53: behavioural tests of dashboard/console.js against a tiny in-test fake DOM.
// No jsdom/happy-dom/playwright is installed, so this fake implements only what console.js touches.
// All network calls go to a scripted fake fetch; nothing reaches a real API or model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = readFileSync(new URL("../dashboard/console.js", import.meta.url), "utf8");

class FakeEl {
  tagName: string; id = ""; className = ""; hidden = false; disabled = false; value = "";
  type = ""; href = ""; target = ""; rel = ""; tabIndex = 0;
  attrs: Record<string, string> = {}; dataset: Record<string, string> = {};
  children: any[] = []; listeners: Record<string, Function[]> = {};
  onclick: any = null; onkeydown: any = null; private _text = "";
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  get textContent(): string { return this._text + this.children.map(c => c.textContent).join(""); }
  set textContent(v: string) { this._text = String(v); this.children = []; }
  set innerHTML(_v: string) { throw new Error("innerHTML must not be used by the console"); }
  insertAdjacentHTML() { throw new Error("insertAdjacentHTML must not be used by the console"); }
  append(...n: any[]) { this.children.push(...n); }
  prepend(...n: any[]) { this.children.unshift(...n); }
  appendChild(n: any) { this.children.push(n); return n; }
  replaceChildren(...n: any[]) { this._text = ""; this.children = n; }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v); }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  addEventListener(t: string, f: Function) { (this.listeners[t] ||= []).push(f); }
  focus() { doc.activeElement = this; }
  click() { return this.onclick && this.onclick({}); }
  all(): any[] { return this.children.flatMap(c => (c instanceof FakeEl ? [c, ...c.all()] : [])); }
}

let doc: any;
function setup(responses: (path: string, init: any) => any, search = "") {
  const byId: Record<string, FakeEl> = {};
  const intentBtns = ["command", "question"].map(k => { const b = new FakeEl("button"); b.dataset["intent"] = k; return b; });
  const legacy = [new FakeEl("span"), new FakeEl("section")];
  doc = {
    activeElement: null, hidden: false, listeners: {} as Record<string, Function[]>,
    getElementById: (id: string) => (byId[id] ||= Object.assign(new FakeEl("div"), { id })),
    createElement: (t: string) => new FakeEl(t),
    createTextNode: (t: string) => ({ textContent: String(t) }),
    querySelectorAll: (q: string) => (q === "#cIntent button" ? intentBtns : q === "[data-legacy]" ? legacy : []),
    addEventListener(t: string, f: Function) { (this.listeners[t] ||= []).push(f); },
    contains: () => true,
  };
  const store = new Map<string, string>([["acp.pw", "old-leaked"]]);
  const writes: [string, string][] = [];
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { writes.push([k, v]); store.set(k, v); },
    removeItem: (k: string) => store.delete(k),
  };
  const sessionWrites: any[] = [];
  const calls: { path: string; init: any; body: any }[] = [];
  const prompts: string[] = [];
  const expired: string[] = [];
  const ctx: any = {
    document: doc, localStorage,
    sessionStorage: { getItem: () => null, setItem: (...a: any[]) => sessionWrites.push(a), removeItem() {} },
    crypto: { randomUUID: (() => { let n = 0; return () => "key-" + (++n); })() },
    setInterval: () => 0, console,
    prompt: () => { prompts.push("asked"); return "s3cret"; },
    // Signing in happens on the sign-in page now; a 401 sends you there instead of asking for a password here.
    ACPSession: { expired: () => { expired.push("sign-in"); return new Promise(() => {}); } },
    fetch: async (path: string, init: any) => {
      calls.push({ path, init, body: JSON.parse(init.body) });
      const r = await responses(path, init);
      if (r instanceof Error) throw r;
      return { status: r.status ?? 200, ok: (r.status ?? 200) < 400, json: async () => r.json ?? {} };
    },
  };
  ctx.window = ctx;
  if (search) { ctx.location = { search }; ctx.URLSearchParams = URLSearchParams; }
  vm.runInNewContext(src, ctx);
  ctx.ACPConsole.start();
  return { ctx, $: doc.getElementById, store, writes, sessionWrites, calls, prompts, expired, intentBtns, legacy };
}
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
const ok = (json: any = {}) => ({ status: 200, json });
const overviewJson = { issues: [], lanes: {}, agents: [{ key: "claude", connection: "online" }], fetchedAt: "2026-10-01T00:00:00Z", hasNextPage: false };

test("no password is asked for or stored here: a 401 sends you to the sign-in page", async () => {
  const t = setup(() => ({ status: 401, json: { error: "Sign in required." } }));
  await flush();
  assert.equal(t.prompts.length, 0, "no password prompt on the page");
  assert.deepEqual(t.expired, ["sign-in"]);
  assert.equal(t.calls.length, 1, "nothing more is tried after the 401");
  assert.equal(t.store.has("acp.pw"), false, "a password left by older builds is cleared");
  assert.deepEqual(t.writes, []);
  assert.deepEqual(t.sessionWrites, []);
});

test("double-click on Send files one intake request; button is disabled while busy", async () => {
  let release: Function = () => {};
  const t = setup(path => path === "/api/intake" ? new Promise(r => { release = () => r(ok({ identifier: "ARN-77" })); }) : ok(overviewJson));
  await flush();
  t.$("cText").value = "ship it";
  t.$("cSend").click(); t.$("cSend").click();
  await flush();
  assert.equal(t.$("cSend").disabled, true);
  // Ctrl+Enter while busy is ignored too.
  t.$("cText").listeners.keydown[0]({ key: "Enter", ctrlKey: true, preventDefault() {} });
  await flush();
  assert.equal(t.calls.filter(c => c.path === "/api/intake").length, 1);
  release(); await flush();
  assert.equal(t.$("cSend").disabled, false);
  assert.match(t.$("cSendMsg").textContent, /Command received as ARN-77/);
  assert.equal(t.$("cText").value, "");
});

test("retry of the same draft reuses its idempotency key; a new draft gets a new one", async () => {
  let fail = true;
  const t = setup(path => path === "/api/intake" ? (fail ? { status: 500, json: { error: "boom" } } : ok({ identifier: "ARN-5", duplicate: true })) : ok(overviewJson));
  await flush();
  t.$("cText").value = "do x";
  t.$("cSend").click(); await flush();
  t.$("cSend").click(); await flush();
  const intake = () => t.calls.filter(c => c.path === "/api/intake").map(c => c.body.idempotencyKey);
  assert.equal(intake()[0], intake()[1]);
  t.$("cText").value = "do y";
  t.$("cSend").click(); await flush();
  assert.notEqual(intake()[2], intake()[0]);
  fail = false; t.$("cSend").click(); await flush();
  assert.equal(intake()[3], intake()[2]);
  assert.match(t.$("cSendMsg").textContent, /already filed earlier/);
});

test("rejected requests are reported as errors, never as received", async () => {
  for (const [resp, re] of [
    [{ status: 404, json: {} }, /isn't available yet \(404\)\. Nothing was sent/],
    [{ status: 500, json: { error: "Linear down" } }, /Linear down\. Nothing was confirmed as received/],
    [new Error("offline"), /Network error/],
    [{ status: 403, json: { error: "red-tier refused" } }, /red-tier refused/],
  ] as const) {
    const t = setup(path => path === "/api/intake" ? resp : ok(overviewJson));
    await flush();
    t.$("cText").value = "x";
    t.$("cSend").click(); await flush();
    assert.match(t.$("cSendMsg").textContent, re);
    assert.equal(t.$("cSendMsg").className, "msg err");
    assert.doesNotMatch(t.$("cSendMsg").textContent, /received as/);
    assert.equal(t.$("cText").value, "x", "draft is kept for retry");
  }
  const t = setup(() => ({ status: 500, json: { error: "nope" } }));
  await flush();
  assert.match(t.$("cOverviewMsg").textContent, /nope/);
  assert.equal(t.$("cUpdated").textContent, "Not loaded");
});

test("empty text is refused locally without any request", async () => {
  const t = setup(() => ok(overviewJson));
  await flush();
  t.$("cText").value = "   ";
  t.$("cSend").click(); await flush();
  assert.equal(t.calls.filter(c => c.path === "/api/intake").length, 0);
  assert.match(t.$("cSendMsg").textContent, /Write something first/);
});

test("fixed scope: only relative /api/console (overview|thread) and /api/intake (command|question) are called", async () => {
  const t = setup((path, init) => {
    const b = JSON.parse(init.body);
    if (b.action === "thread") return ok({ issue: { id: "ARN-9", title: "t" }, comments: [], hasPreviousPage: false, fetchedAt: "2026-10-01T00:00:00Z" });
    return ok({ ...overviewJson, issues: [{ id: "ARN-9", lane: "active", title: "t" }], lanes: { active: ["ARN-9"] } });
  });
  await flush();
  t.$("cList").all().find((e: any) => e.className === "linkbtn")!.click(); await flush();
  t.intentBtns[1]!.click();
  assert.equal(t.$("cSend").textContent, "Ask question");
  t.$("cText").value = "why?";
  t.$("cSend").click(); await flush();
  for (const c of t.calls) {
    assert.ok(["/api/console", "/api/intake"].includes(c.path), c.path);
    assert.equal(c.init.method, "POST");
    if (c.path === "/api/console") assert.ok(["overview", "thread"].includes(c.body.action));
    else assert.deepEqual(Object.keys(c.body).sort(), ["idempotencyKey", "intent", "text"]);
  }
  const q = t.calls.find(c => c.path === "/api/intake")!.body;
  assert.equal(q.intent, "question");
  assert.equal(t.calls.find(c => c.body.action === "thread")!.body.identifier, "ARN-9");
});

test("hostile comments, titles and URLs render as inert text; only http(s) links are kept", async () => {
  const xss = '<img src=x onerror="alert(1)">';
  for (const [url, expect] of [["javascript:alert(1)", null], ["data:text/html,hi", null], ["https://linear.app/x/ARN-9", "https://linear.app/x/ARN-9"]] as const) {
    const t = setup((_p, init) => JSON.parse(init.body).action === "thread"
      ? ok({ issue: { id: "ARN-9", title: xss, url, description: xss }, comments: [{ id: "c1", author: xss, body: xss, createdAt: "2026-10-01T00:00:00Z" }], hasPreviousPage: false, fetchedAt: "2026-10-01T00:00:00Z" })
      : ok({ ...overviewJson, issues: [{ id: "ARN-9", lane: "active", title: xss }] }));
    await flush();
    t.$("cList").all().find((e: any) => e.className === "linkbtn")!.click(); await flush();
    const body = t.$("cDetailBody");
    const links = body.all().filter((e: any) => e.tagName === "A");
    assert.equal(links.length ? links[0].href : null, expect);
    if (links.length) assert.equal(links[0].rel, "noopener noreferrer");
    assert.ok(body.textContent.includes(xss), "markup shown literally as text");
    assert.ok(body.all().every((e: any) => e.tagName !== "IMG"));
  }
  const t = setup(() => ok(overviewJson));
  assert.equal(t.ctx.ACPConsoleCore.safeUrl(" HTTP://a.b/c "), "HTTP://a.b/c");
  assert.equal(t.ctx.ACPConsoleCore.safeUrl("//evil.com"), null);
});

test("a malformed 200 thread reply is shown as incomplete, never as a thread with no comments", async () => {
  const good = { issue: { id: "ARN-9", title: "t" }, comments: [{ id: "c1", author: "A", body: "hello", createdAt: "2026-10-01T00:00:00Z" }],
    hasPreviousPage: false, fetchedAt: "2026-10-01T00:00:00Z", lifecycle: null };
  const open = async (reply: any) => {
    const t = setup((_p, init) => JSON.parse(init.body).action === "thread" ? ok(reply) : ok({ ...overviewJson, issues: [{ id: "ARN-9", lane: "active", title: "t" }] }));
    await flush();
    t.$("cList").all().find((e: any) => e.className === "linkbtn")!.click(); await flush();
    return t;
  };
  const { hasPreviousPage: _h, ...noCompleteness } = good;
  const { fetchedAt: _f, ...noTime } = good;
  for (const bad of [{}, [], "thread", { issue: { id: "ARN-9", title: "t" }, comments: [] }, { ...good, comments: "bad" },
    { ...good, comments: [null] }, { ...good, issue: null }, { ...good, issue: { id: "ARN-10", title: "other" } }, noCompleteness,
    { ...good, hasPreviousPage: "false" }, { ...good, hasPreviousPage: 0 }, noTime, { ...good, fetchedAt: "not a date" },
    { ...good, lifecycle: "completed" },
    // Every comment object must carry a non-empty string id, a string body and a parseable string createdAt.
    { ...good, comments: [{}] }, { ...good, comments: [{ ...good.comments[0], id: undefined }] }, { ...good, comments: [{ ...good.comments[0], id: "" }] },
    { ...good, comments: [{ ...good.comments[0], id: 7 }] }, { ...good, comments: [{ ...good.comments[0], body: undefined }] },
    { ...good, comments: [{ ...good.comments[0], body: 5 }] }, { ...good, comments: [{ ...good.comments[0], createdAt: undefined }] },
    { ...good, comments: [{ ...good.comments[0], createdAt: "not a date" }] }, { ...good, comments: [{ ...good.comments[0], createdAt: 1700000000000 }] },
    { ...good, comments: [good.comments[0], { ...good.comments[0], id: "c2", body: null }] }]) {
    const t = await open(bad);
    const text = t.$("cDetailBody").textContent;
    assert.match(text, /The thread reply was incomplete, so it wasn't shown/, JSON.stringify(bad));
    assert.doesNotMatch(text, /No comments yet|Comments \(/, JSON.stringify(bad));
  }
  const t = await open(good);
  assert.match(t.$("cDetailBody").textContent, /Comments \(1\)/);
  assert.match(t.$("cDetailBody").textContent, /hello/);
  const older = await open({ ...good, hasPreviousPage: true });
  assert.match(older.$("cDetailBody").textContent, /Comments \(1, older not shown\)/);
});

test("no fake engine-live or online claims once the console starts", async () => {
  const t = setup(() => ok(overviewJson));
  await flush();
  assert.ok(t.legacy.every(n => n.hidden), "legacy 'Engine live' chip and panels are hidden");
  const roster = t.$("cRoster").textContent;
  assert.match(roster, /Connection not verified/, "server saying 'online' is not trusted");
  assert.doesNotMatch(roster, /online|live|spend/i);
  assert.match(t.$("cIntentNote").textContent, /filed in Linear as a new command.*can't confirm/, "commands are described as filed, never as guaranteed to run");
});

test("stale thread responses don't overwrite a closed or newer thread", async () => {
  const pending: Record<string, Function> = {};
  const t = setup((_p, init) => {
    const b = JSON.parse(init.body);
    if (b.action === "thread") return new Promise(r => { pending[b.identifier] = () => r(ok({ issue: { id: b.identifier, title: "T" + b.identifier }, comments: [], hasPreviousPage: false, fetchedAt: "2026-10-01T00:00:00Z" })); });
    return ok({ ...overviewJson, issues: [{ id: "ARN-1", lane: "active", title: "a" }, { id: "ARN-2", lane: "active", title: "b" }] });
  });
  await flush();
  const [b1, b2] = t.$("cList").all().filter((e: any) => e.className === "linkbtn");
  b1.click(); b2.click(); await flush();
  pending["ARN-2"]!(); await flush();
  pending["ARN-1"]!(); await flush();
  assert.match(t.$("cDetailTitle").textContent, /ARN-2/);
});

test("overlapping overview reads: only the newest request updates the snapshot, freshness and Refresh button", async () => {
  const at = (n: number) => `2026-10-0${n}T12:00:00Z`;
  for (const [older, newer] of [["ok", "ok"], ["err", "ok"], ["ok", "err"], ["err", "err"]] as const) {
    const pending: ((r: any) => void)[] = [];
    let n = 0;
    const t = setup(() => {
      if (n++ === 0) return ok({ ...overviewJson, fetchedAt: at(1), issues: [{ id: "ARN-1", lane: "active", title: "base" }], lanes: { active: ["ARN-1"] } });
      return new Promise(r => pending.push(r));
    });
    await flush();
    // Older read (e.g. the 60-second timer) and a newer one (e.g. Refresh after a send) overlap.
    t.$("cRefresh").onclick(); t.$("cRefresh").onclick(); await flush();
    assert.equal(t.$("cRefresh").disabled, true);
    const reply = (kind: string, day: number) => kind === "ok"
      ? ok({ ...overviewJson, fetchedAt: at(day), issues: [{ id: "ARN-" + day, lane: "active", title: "day" + day }], lanes: { active: ["ARN-" + day] } })
      : { status: 500, json: { error: "boom" } };
    pending[1]!(reply(newer, 3)); await flush();
    const afterNewer = { updated: t.$("cUpdated").textContent, msg: t.$("cOverviewMsg").textContent, list: t.$("cList").textContent };
    assert.equal(t.$("cRefresh").disabled, false, "the newest request settled");
    if (newer === "ok") assert.doesNotMatch(afterNewer.updated, /stale/);
    else assert.match(afterNewer.updated, /stale/);
    pending[0]!(reply(older, 2)); await flush();
    assert.equal(t.$("cUpdated").textContent, afterNewer.updated, `${older}->${newer}: late older reply must not change freshness`);
    assert.equal(t.$("cOverviewMsg").textContent, afterNewer.msg, `${older}->${newer}: late older reply must not change the message`);
    assert.equal(t.$("cList").textContent, afterNewer.list, `${older}->${newer}: late older reply must not replace the list`);
    assert.doesNotMatch(t.$("cList").textContent, /day2/);
  }
});

test("a malformed 200 overview is a failed read: never shown as a fresh empty board, never replaces good data", async () => {
  for (const bad of [{}, [], { ...overviewJson, issues: null }, { ...overviewJson, agents: undefined }, { ...overviewJson, lanes: [] },
    { ...overviewJson, lanes: { active: "ARN-1" } }, { ...overviewJson, fetchedAt: "not a date" }, { ...overviewJson, fetchedAt: undefined },
    { ...overviewJson, hasNextPage: undefined }, { ...overviewJson, hasNextPage: null }, { ...overviewJson, hasNextPage: 0 },
    { ...overviewJson, hasNextPage: "" }, { ...overviewJson, hasNextPage: "false" }]) {
    // Initial malformed reply: nothing is presented as loaded.
    let t = setup(() => ok(bad));
    await flush();
    assert.equal(t.$("cUpdated").textContent, "Not loaded");
    assert.match(t.$("cOverviewMsg").textContent, /incomplete/);
    assert.equal(t.$("cOverviewMsg").hidden, false);
    assert.equal(t.$("cRefresh").disabled, false);
    // Healthy snapshot, then a malformed refresh: the good snapshot stays, labelled stale.
    let n = 0;
    t = setup(() => n++ === 0
      ? ok({ ...overviewJson, issues: [{ id: "ARN-1", lane: "active", title: "kept" }], lanes: { active: ["ARN-1"] } })
      : ok(bad));
    await flush();
    const good = t.$("cList").textContent;
    assert.match(good, /kept/);
    t.$("cRefresh").onclick(); await flush();
    assert.match(t.$("cUpdated").textContent, /stale/);
    assert.match(t.$("cOverviewMsg").textContent, /incomplete.*Showing the last data received/);
    assert.equal(t.$("cList").textContent, good);
  }
});

test("the older-issues warning follows a stated hasNextPage: true warns, false does not", async () => {
  let t = setup(() => ok({ ...overviewJson, hasNextPage: true }));
  await flush();
  assert.match(t.$("cOverviewMsg").textContent, /older ones are not counted/);
  t = setup(() => ok({ ...overviewJson, hasNextPage: false }));
  await flush();
  assert.doesNotMatch(t.$("cOverviewMsg").textContent, /older ones are not counted|incomplete/);
  assert.doesNotMatch(t.$("cUpdated").textContent, /Not loaded|stale/);
});

test("a malformed engine report is a failed read: it never throws or replaces the last good engine panel", async () => {
  const engine = { at: "2026-10-01T00:00:00Z", active: true, dryRun: true, agentsOnline: ["claude"],
    budget: { month: "2026-10", spentUsd: 0, capUsd: 0, calls: 0, ledgerProblem: null },
    counts: { planned: 1, worked: 0, reconciled: 0, waiting: 0, errors: 0 } };
  const { counts: _c, ...noCounts } = engine;
  const { agentsOnline: _a, ...noAgents } = engine;
  const { active: _act, ...noActive } = engine;
  for (const badEngine of [{}, [], "engine", noCounts, noAgents, { ...engine, budget: null }, { ...engine, budget: { ...engine.budget, month: undefined } },
    { ...engine, counts: { ...engine.counts, errors: "0" } }, { ...engine, agentsOnline: [1] }, { ...engine, at: "not a date" }, { ...engine, dryRun: "yes" },
    { ...engine, budget: { ...engine.budget, ledgerProblem: {} } }, { ...engine, budget: { ...engine.budget, spentUsd: -1 } },
    { ...engine, budget: { ...engine.budget, capUsd: -5 } }, { ...engine, counts: { ...engine.counts, errors: -1 } },
    { ...engine, counts: { ...engine.counts, planned: 1.5 } }, { ...engine, budget: { ...engine.budget, spentUsd: Infinity } },
    noActive, { ...engine, active: null }, { ...engine, active: "false" }, { ...engine, active: 0 }]) {
    const bad = { ...overviewJson, engine: badEngine };
    // Initial reply with a malformed engine report: nothing is presented as loaded, and nothing throws.
    let t = setup(() => ok(bad));
    await flush();
    assert.equal(t.$("cUpdated").textContent, "Not loaded");
    assert.match(t.$("cOverviewMsg").textContent, /incomplete/);
    assert.equal(t.$("cEngine").textContent, "");
    assert.equal(t.$("cRefresh").disabled, false);
    // Healthy engine report, then a malformed one: the good panel and list stay, labelled stale.
    let n = 0;
    t = setup(() => n++ === 0
      ? ok({ ...overviewJson, engine, issues: [{ id: "ARN-1", lane: "active", title: "kept" }], lanes: { active: ["ARN-1"] } })
      : ok(bad));
    await flush();
    const good = { engine: t.$("cEngine").textContent, list: t.$("cList").textContent };
    assert.match(good.engine, /1 planned/);
    t.$("cRefresh").onclick(); await flush();
    assert.match(t.$("cUpdated").textContent, /stale/);
    assert.match(t.$("cOverviewMsg").textContent, /incomplete.*Showing the last data received/);
    assert.equal(t.$("cEngine").textContent, good.engine);
    assert.equal(t.$("cList").textContent, good.list);
    assert.equal(t.$("cRefresh").disabled, false);
  }
  // Zero amounts and counts, fractional dollars and a reported ledger problem are real values and are shown.
  const t0 = setup(() => ok({ ...overviewJson, engine: { ...engine, budget: { ...engine.budget, spentUsd: 0.0125, capUsd: 0, ledgerProblem: "ledger unreadable" }, counts: { planned: 0, worked: 0, reconciled: 0, waiting: 0, errors: 0 } } }));
  await flush();
  assert.doesNotMatch(t0.$("cUpdated").textContent, /Not loaded|stale/);
  assert.match(t0.$("cEngine").textContent, /0 planned.*0 errors/);
  assert.match(t0.$("cEngine").textContent, /Blocked: ledger unreadable/);
  // A boolean active, either way, is a valid report.
  for (const active of [true, false]) {
    const t = setup(() => ok({ ...overviewJson, engine: { ...engine, active } }));
    await flush();
    assert.doesNotMatch(t.$("cUpdated").textContent, /Not loaded|stale/);
    assert.match(t.$("cEngine").textContent, /1 planned/);
  }
  // No engine report yet (absent or null) is still a valid overview.
  for (const e of [undefined, null]) {
    const t = setup(() => ok({ ...overviewJson, engine: e }));
    await flush();
    assert.doesNotMatch(t.$("cUpdated").textContent, /Not loaded|stale/);
    assert.match(t.$("cEngine").textContent, /Not reported yet/);
  }
});

test("ARN-47: a failed engine report read keeps the last verified report, flagged, and recovers", async () => {
  const engine = { at: "2026-10-01T00:00:00Z", active: true, dryRun: true, agentsOnline: ["claude"],
    budget: { month: "2026-10", spentUsd: 0, capUsd: 0, calls: 0, ledgerProblem: null },
    counts: { planned: 1, worked: 0, reconciled: 0, waiting: 0, errors: 0 } };
  const reported = { ...overviewJson, engine, engineStatus: "reported" };
  const unavailable = { ...overviewJson, engine: null, engineStatus: "unavailable" };
  // Healthy, then the report read fails, then it recovers.
  const replies = [reported, unavailable, unavailable, { ...reported, engine: { ...engine, counts: { ...engine.counts, planned: 2 } } }];
  let n = 0;
  const t = setup(() => ok(replies[Math.min(n++, replies.length - 1)]));
  await flush();
  const good = t.$("cEngine").textContent;
  assert.match(good, /1 planned/);
  for (let i = 0; i < 2; i++) {
    t.$("cRefresh").onclick(); await flush();
    const shown = t.$("cEngine").textContent;
    assert.match(shown, /Unavailable: the engine report could not be read.*last verified report/);
    assert.match(shown, /1 planned/, "the last verified report is kept");
    assert.ok(shown.endsWith(good), "kept with its original run time");
    assert.doesNotMatch(shown, /Not reported yet/);
    assert.doesNotMatch(t.$("cUpdated").textContent, /stale|Not loaded/, "the board itself is current");
  }
  t.$("cRefresh").onclick(); await flush();
  assert.match(t.$("cEngine").textContent, /2 planned/);
  assert.doesNotMatch(t.$("cEngine").textContent, /Unavailable/);
  // Unavailable with nothing kept says so; absent is still "not reported yet".
  const t1 = setup(() => ok(unavailable));
  await flush();
  assert.match(t1.$("cEngine").textContent, /^Engine statusUnavailable/);
  assert.doesNotMatch(t1.$("cEngine").textContent, /Not reported yet/);
  const t2 = setup(() => ok({ ...overviewJson, engine: null, engineStatus: "absent" }));
  await flush();
  assert.match(t2.$("cEngine").textContent, /Not reported yet/);
  // engineStatus must agree with engine; a mismatch is an incomplete reply.
  for (const bad of [{ ...overviewJson, engine: null, engineStatus: "reported" }, { ...overviewJson, engine, engineStatus: "unavailable" },
    { ...overviewJson, engine, engineStatus: "absent" }, { ...overviewJson, engine: null, engineStatus: "down" }]) {
    const t3 = setup(() => ok(bad));
    await flush();
    assert.match(t3.$("cOverviewMsg").textContent, /incomplete/);
    assert.equal(t3.$("cEngine").textContent, "");
  }
});

test("ARN-77 malformed successful intake preserves the draft and retry key", async () => {
  for (const intent of ["command", "question"]) {
    let receipt: any = {};
    const t = setup(path => path === "/api/intake" ? ok(receipt) : ok(overviewJson));
    await flush();
    if (intent === "question") t.intentBtns[1]!.click();
    t.$("cText").value = "synthetic retry";
    for (const invalid of [{}, [], { identifier: "invalid" }, { identifier: 77 }, { id: "ARN-77" }]) {
      receipt = invalid; t.$("cSend").click(); await flush();
      assert.equal(t.$("cSendMsg").className, "msg err");
      assert.match(t.$("cSendMsg").textContent, /Nothing was confirmed as received/);
      assert.doesNotMatch(t.$("cSendMsg").textContent, /received as|Issue created|completed/i);
      assert.equal(t.$("cText").value, "synthetic retry");
    }
    const calls = () => t.calls.filter(c => c.path === "/api/intake");
    assert.equal(new Set(calls().map(c => c.body.idempotencyKey)).size, 1);
    receipt = { identifier: "ARN-77", duplicate: true }; t.$("cSend").click(); await flush();
    assert.equal(new Set(calls().map(c => c.body.idempotencyKey)).size, 1);
    assert.match(t.$("cSendMsg").textContent, /received as ARN-77.*already filed earlier/);
    assert.equal(t.$("cText").value, "");
  }
});

test("closing a thread returns focus to the control that opened it, even after moving to a sub-task", async () => {
  for (const nested of [false, true]) {
    const t = setup((_p, init) => {
      const b = JSON.parse(init.body);
      if (b.action === "thread") return ok({ issue: { id: b.identifier, title: "T" + b.identifier }, comments: [], hasPreviousPage: false, fetchedAt: "2026-10-01T00:00:00Z",
        lifecycle: b.identifier === "ARN-1" ? { stage: "claimed", label: "Claimed", detail: "", evidence: [{ kind: "issue", issue: "ARN-2" }] } : null });
      return ok({ ...overviewJson, issues: [{ id: "ARN-1", lane: "active", title: "parent" }], lanes: { active: ["ARN-1"] } });
    });
    await flush();
    const origin = t.$("cList").all().find((e: any) => e.className === "linkbtn");
    origin.focus(); origin.click(); await flush();
    assert.match(t.$("cDetailTitle").textContent, /ARN-1/);
    if (nested) {
      const sub = t.$("cDetailBody").all().find((e: any) => e.tagName === "BUTTON" && /Open sub-task ARN-2/.test(e.textContent));
      sub.focus(); sub.click(); await flush();
      assert.match(t.$("cDetailTitle").textContent, /ARN-2/);
    }
    t.$("cDetailClose").onclick({});
    assert.equal(t.$("cDetail").hidden, true);
    assert.equal(doc.activeElement, origin, nested ? "parent -> sub-task -> Close" : "parent -> Close");
  }
});

test("closing a thread after its opener was redrawn away focuses the task list, even while Refresh is disabled", async () => {
  const t = setup((_p, init) => {
    const b = JSON.parse(init.body);
    if (b.action === "thread") return ok({ issue: { id: b.identifier, title: "T" }, comments: [], hasPreviousPage: false, fetchedAt: "2026-10-01T00:00:00Z" });
    return ok({ ...overviewJson, issues: [{ id: "ARN-1", lane: "active", title: "parent" }], lanes: { active: ["ARN-1"] } });
  });
  await flush();
  const origin = t.$("cList").all().find((e: any) => e.className === "linkbtn");
  origin.focus(); origin.click(); await flush();
  doc.contains = (n: any) => n !== origin; // a list redraw detached the opener
  t.$("cRefresh").disabled = true; // a reload is in flight
  t.$("cDetailClose").onclick({});
  assert.equal(doc.activeElement, t.$("cList"));
});

test("Home's Objective/Goal shortcuts pick that button and fill the box, but send nothing", async () => {
  const t = setup(() => ok(overviewJson), "?intent=objective&text=" + encodeURIComponent("Build the City office"));
  await flush();
  assert.equal(t.$("cSend").textContent, "Start objective");
  assert.equal(t.$("cText").value, "Build the City office");
  assert.equal(t.calls.filter(c => c.path === "/api/intake").length, 0, "nothing filed until Send");
  const g = setup(() => ok(overviewJson), "?intent=goal");
  await flush();
  assert.equal(g.$("cSend").textContent, "Start goal");
  assert.equal(g.$("cText").value, "");
  for (const bad of ["?intent=merge", "?intent=", "?text=x&intent=__proto__"]) {
    const b = setup(() => ok(overviewJson), bad);
    await flush();
    assert.equal(b.$("cSend").textContent, "Send command", bad);
  }
});
