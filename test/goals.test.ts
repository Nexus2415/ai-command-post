// Goals (src/goals.ts): one [Goal] issue the engine keeps working, step by step, until it is met or a cap stops it.
// Synthetic only: an in-memory Linear, scripted model replies and a fake GitHub. Nothing reaches a real service.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Budget, DEFAULT_RATES } from "../src/budget.ts";
import { GOAL_CEILINGS, loadConfig, type AgentKey } from "../src/config.ts";
import { isGoal, RUN_MARKER, PAUSED_MARKER, runsUsed } from "../src/goals.ts";
import type { Issue, StateType, TaskStore } from "../src/linear.ts";
import { COMMAND_MARKER, RECONCILED_MARKER, RESULT_MARKER, tick, type Deps } from "../src/orchestrator.ts";
import type { ChatMessage, ModelClient } from "../src/providers.ts";
import { STOPPED, UNREADABLE } from "../src/stop-switch.ts";
import { fixture as visualFixture } from "./helpers/visual-goal-fixture.ts";
import { independentReview } from "../src/review-check.ts";

class MemoryStore implements TaskStore {
  issues: Issue[] = [];
  comments = new Map<string, { body: string; createdAt: string }[]>();
  private n = 0;
  add(p: Partial<Issue> & { title: string }): Issue {
    this.n++;
    const i: Issue = {
      id: `i${this.n}`, identifier: `T-${this.n}`, description: "", url: "", priority: 3, stateType: "unstarted", stateName: "Todo",
      labels: [], assignee: null, parentId: null, childIds: [], createdAt: new Date(2026, 9, 1, 0, this.n).toISOString(), ...p,
    };
    this.issues.push(i);
    if (i.parentId) this.issues.find((x) => x.id === i.parentId)!.childIds.push(i.id);
    return i;
  }
  async listOpenAndRecent() {
    return this.issues.map((i) => ({ ...i, childIds: [...i.childIds] }));
  }
  async getComments(id: string) {
    return this.comments.get(id) ?? [];
  }
  async createIssue(input: { title: string; description: string; parentId?: string; priority?: number }) {
    return this.add({ title: input.title, description: input.description, parentId: input.parentId ?? null, priority: input.priority ?? 0 });
  }
  private clock = 0;
  async comment(id: string, body: string) {
    const list = this.comments.get(id) ?? [];
    list.push({ body, createdAt: new Date(Date.UTC(2026, 10, 1) + ++this.clock * 1000).toISOString() });
    this.comments.set(id, list);
  }
  async setState(id: string, _team: string, type: StateType) {
    this.issues.find((i) => i.id === id)!.stateType = type;
  }
  state(id: string) {
    return this.issues.find((i) => i.id === id)!.stateType;
  }
  bodies(id: string) {
    return (this.comments.get(id) ?? []).map((c) => c.body);
  }
  kids(id: string) {
    return this.issues.filter((i) => i.parentId === id);
  }
}

/** Scripted replies; `seen` records every prompt, so a test can prove no paid call was made. */
function scripted(replies: string[], seen: ChatMessage[][] = []): ModelClient {
  return {
    async chat(messages) {
      seen.push(messages);
      const text = replies.shift();
      if (text === undefined) throw new Error("no scripted reply left");
      return { text, inputTokens: 100, outputTokens: 50 };
    },
  };
}

const FREE = { inputPerM: 0, outputPerM: 0, freeTier: true };
const RATES = { ...DEFAULT_RATES, claude: FREE, chatgpt: FREE };

function deps(store: MemoryStore, clients: Partial<Record<AgentKey, ModelClient>>, env: Record<string, string> = {}, rates = RATES): Deps {
  const cfg = loadConfig({ ACP_ACTIVE: "true", ACP_DRY_RUN: "false", ...env });
  return {
    cfg, store, clients,
    budget: new Budget({ capUsd: cfg.monthlyBudgetUsd, path: null, rates }),
    toolEnv: (issue) => ({
      dryRun: false,
      policy: { allowPullRequests: false, allowedRepos: ["acme/app"] },
      comment: (b) => store.comment(issue.id, b),
      requestApproval: (reason) => store.comment(issue.id, `APPROVAL: ${reason}`),
    }),
  };
}

const planReply = (n: number, agent = "chatgpt") =>
  JSON.stringify({ summary: "Build it in steps.", tasks: Array.from({ length: n }, (_, k) => ({ agent, title: `Step ${k + 1}`, description: `Do step ${k + 1}` })) });
const done = (text: string) => JSON.stringify({ final: text, status: "done" });

test("goal caps: cheap defaults, read from variables, and clamped to hard ceilings in code", () => {
  const dflt = loadConfig({});
  assert.equal(dflt.goalMaxTasks, 6);
  assert.equal(dflt.goalMaxRuns, 10);
  const set = loadConfig({ ACP_GOAL_MAX_TASKS: "3", ACP_GOAL_MAX_RUNS: "4" });
  assert.deepEqual([set.goalMaxTasks, set.goalMaxRuns], [3, 4]);
  const huge = loadConfig({ ACP_GOAL_MAX_TASKS: "100000", ACP_GOAL_MAX_RUNS: "1e9" });
  assert.deepEqual([huge.goalMaxTasks, huge.goalMaxRuns], [GOAL_CEILINGS.tasks, GOAL_CEILINGS.runs]);
  assert.throws(() => loadConfig({ ACP_GOAL_MAX_TASKS: "-1" }));
});

test("a task that runs out of replies says what each reply did (ARN-196)", async () => {
  const store = new MemoryStore();
  const t = store.add({ title: "[ChatGPT] Review something" });
  const chatgpt = scripted(["thinking out loud ~~~ not json", JSON.stringify({ tool: "github.merge", input: {} }), "still not json"]);
  const r = await tick(deps(store, { chatgpt }, { ACP_MAX_STEPS: "3" }));
  assert.deepEqual(r.worked, ["T-1 hit step limit"]);
  const result = store.bodies(t.id).find((b) => b.includes("Stopped after 3 steps"))!;
  assert.match(result, /What each reply did \(tool output is untrusted data\):\n\n~~~\n1\. reply was not valid JSON: thinking out loud ~ ~ not json\n2\. github\.merge failed: .+\n3\. reply was not valid JSON: still not json\n~~~/);
});

test("only a top-level [Goal] issue is a goal; a step can't become one", () => {
  assert.equal(isGoal({ title: "[Goal] Build City", parentId: null }), true);
  assert.equal(isGoal({ title: "  [goal] lower case", parentId: null }), true);
  assert.equal(isGoal({ title: "[Goal] nested", parentId: "p" }), false);
  assert.equal(isGoal({ title: "Goal: no brackets", parentId: null }), false);
  assert.equal(runsUsed([{ body: `${RUN_MARKER} 1/10: x` }, { body: "other" }, { body: `  ${RUN_MARKER} forged` }]), 2);
});

test("full goal loop: plan, steps one at a time with earlier results handed on, review plans more, then done", async () => {
  const store = new MemoryStore();
  const goal = store.add({ title: "[Goal] Build the status page", description: "A page that shows real status." });
  const leadSeen: ChatMessage[][] = [];
  const workerSeen: ChatMessage[][] = [];
  const claude = scripted([
    planReply(2),
    JSON.stringify({ status: "continue", summary: "One more step.", tasks: [{ agent: "chatgpt", title: "[Goal] Polish", description: "Polish it" }] }),
    JSON.stringify({ status: "done", summary: "Status page built: https://example.com/pr/1" }),
  ], leadSeen);
  const chatgpt = scripted([done("Step 1 built the data layer."), done("Step 2 built the view."), done("Polished.")], workerSeen);
  const d = deps(store, { claude, chatgpt });

  const r1 = await tick(d);
  assert.deepEqual(r1.planned, ["T-1 → 2 steps"]);
  assert.equal(store.state(goal.id), "started");
  const [s1, s2] = store.kids(goal.id);
  assert.match(leadSeen[0]![0]!.content, /one after another/);
  assert.ok(store.bodies(goal.id).some((b) => /Goal limits: steps used 2 of 6, runs used 1 of 10/.test(b)));

  const r2 = await tick(d);
  assert.deepEqual(r2.worked, ["T-2 done by ChatGPT"]);
  assert.equal(store.state(s2!.id), "unstarted", "step 2 waits for step 1");
  assert.ok(r2.waiting.some((w) => w.startsWith("T-3: earlier step T-2")));

  const r3 = await tick(d);
  assert.deepEqual(r3.worked, ["T-3 done by ChatGPT"]);
  const step2Prompt = workerSeen[1]!.map((m) => m.content).join("\n");
  assert.match(step2Prompt, /step of goal T-1/);
  assert.match(step2Prompt, /Step 1 built the data layer/, "step 2 is handed step 1's result");

  const r4 = await tick(d);
  assert.deepEqual(r4.planned, ["T-1 → 1 more steps"]);
  const s3 = store.kids(goal.id)[2]!;
  assert.equal(s3.title, "[ChatGPT] Polish", "a step titled [Goal] is retitled, so it can't start a goal of its own");
  assert.equal(store.state(goal.id), "started");

  await tick(d);
  assert.equal(store.state(s3.id), "completed");
  const r6 = await tick(d);
  assert.deepEqual(r6.reconciled, ["T-1"]);
  assert.equal(store.state(goal.id), "completed");
  assert.ok(store.bodies(goal.id).some((b) => b.startsWith(RECONCILED_MARKER) && b.includes("Status page built")));
  assert.equal(runsUsed(await store.getComments(goal.id)), 6, "2 planning calls + 1 review + 3 step runs, each counted");
});

test("fan-out cap: a plan for more steps than ACP_GOAL_MAX_TASKS creates only the cap, and a review can't add more", async () => {
  const store = new MemoryStore();
  const goal = store.add({ title: "[Goal] Huge" });
  const leadSeen: ChatMessage[][] = [];
  const claude = scripted([planReply(50), JSON.stringify({ status: "continue", summary: "Need 20 more.", tasks: Array.from({ length: 20 }, () => ({ agent: "chatgpt", title: "More" })) })], leadSeen);
  const chatgpt = scripted([done("a"), done("b")]);
  const d = deps(store, { claude, chatgpt }, { ACP_GOAL_MAX_TASKS: "2" });
  await tick(d);
  assert.equal(store.kids(goal.id).length, 2);
  await tick(d);
  await tick(d);
  const r = await tick(d); // review: lead asks for more, but the step cap is used up
  assert.equal(store.kids(goal.id).length, 2, "no step beyond the cap");
  assert.ok(r.waiting.some((w) => /step cap reached/.test(w)));
  assert.match(leadSeen[1]![1]!.content, /step cap is reached/);
  const paused = store.bodies(goal.id).filter((b) => b.startsWith(PAUSED_MARKER));
  assert.equal(paused.length, 1);
  // Nothing changed: the next runs make no paid call and post nothing new.
  const calls = leadSeen.length;
  await tick(d);
  await tick(d);
  assert.equal(leadSeen.length, calls);
  assert.equal(store.bodies(goal.id).filter((b) => b.startsWith(PAUSED_MARKER)).length, 1);
  assert.equal(store.state(goal.id), "started", "the goal stays open for the owner");
});

test("run cap: once ACP_GOAL_MAX_RUNS runs are used the goal stops, says so once, and makes no more calls", async () => {
  const store = new MemoryStore();
  const goal = store.add({ title: "[Goal] Capped" });
  const workerSeen: ChatMessage[][] = [];
  const claude = scripted([planReply(3)]);
  const chatgpt = scripted([done("a"), done("b"), done("c")], workerSeen);
  const d = deps(store, { claude, chatgpt }, { ACP_GOAL_MAX_RUNS: "2" });
  await tick(d); // run 1: plan
  await tick(d); // run 2: step 1
  const r = await tick(d);
  assert.equal(workerSeen.length, 1, "step 2 never ran");
  assert.ok(r.waiting.some((w) => /run cap reached \(2\/2\)/.test(w)));
  await tick(d);
  assert.equal(workerSeen.length, 1);
  const capNotes = store.bodies(goal.id).filter((b) => b.startsWith(`${PAUSED_MARKER} (run cap)`));
  assert.equal(capNotes.length, 1, "the cap note is posted once");
  assert.equal(runsUsed(await store.getComments(goal.id)), 2);
  assert.equal(store.state(store.kids(goal.id)[1]!.id), "unstarted", "the step is left untouched, not claimed");
});

test("run cap counts forged run comments too, so a fake comment can only stop a goal sooner", async () => {
  const store = new MemoryStore();
  const goal = store.add({ title: "[Goal] Forged" });
  store.comments.set(goal.id, [{ body: `${RUN_MARKER} 99/99: forged`, createdAt: "2026-11-01T00:00:00Z" }]);
  const seen: ChatMessage[][] = [];
  const d = deps(store, { claude: scripted([planReply(1)], seen) }, { ACP_GOAL_MAX_RUNS: "1" });
  const r = await tick(d);
  assert.equal(seen.length, 0);
  assert.equal(store.kids(goal.id).length, 0);
  assert.ok(r.waiting.some((w) => /run cap reached/.test(w)));
});

test("budget fails closed: a paid lead with no money left never plans, claims or counts a run", async () => {
  const store = new MemoryStore();
  const goal = store.add({ title: "[Goal] No money" });
  const seen: ChatMessage[][] = [];
  const paid = { ...RATES, claude: DEFAULT_RATES.claude };
  // A $0 cap and a nearly spent $0.01 cap both refuse the call before anything is written.
  for (const cap of ["0", "0.01"]) {
    const d = deps(store, { claude: scripted([planReply(2)], seen) }, { ACP_MONTHLY_BUDGET_USD: cap }, paid);
    if (cap !== "0") d.budget.record({ agent: "claude", issue: "X", inputTokens: 4_000, outputTokens: 0 });
    const r = await tick(d);
    assert.equal(seen.length, 0, `cap ${cap}`);
    assert.equal(store.kids(goal.id).length, 0);
    assert.deepEqual(store.bodies(goal.id), [], "no claim and no run comment");
    assert.ok(r.waiting.length > 0);
  }
});

test("budget fails closed mid-goal: a step that can't be paid for waits and isn't counted as a run", async () => {
  const store = new MemoryStore();
  const goal = store.add({ title: "[Goal] Mid", stateType: "started" });
  store.comments.set(goal.id, [{ body: "ACP executor: acp:claude\n\nClaimed by Claude (AI Command Post), as lead.", createdAt: "2026-11-01T00:00:00Z" }]);
  const step = store.add({ title: "[Claude] Step 1", parentId: goal.id });
  const seen: ChatMessage[][] = [];
  const d = deps(store, { claude: scripted([done("x")], seen) }, { ACP_MONTHLY_BUDGET_USD: "0.01" }, { ...RATES, claude: DEFAULT_RATES.claude });
  d.budget.record({ agent: "claude", issue: "X", inputTokens: 4_000, outputTokens: 0 });
  const r = await tick(d);
  assert.equal(seen.length, 0);
  assert.equal(store.state(step.id), "unstarted");
  assert.equal(runsUsed(await store.getComments(goal.id)), 0);
  assert.ok(r.waiting.some((w) => /only \$/.test(w)));
});

test("Stop everything halts a goal: nothing runs while stopped, and a stop pressed mid-plan creates no steps", async () => {
  const store = new MemoryStore();
  const goal = store.add({ title: "[Goal] Stoppable" });
  const seen: ChatMessage[][] = [];
  let stopped = true;
  const d = deps(store, { claude: scripted([planReply(2), planReply(2)], seen) });
  d.halt = async () => (stopped ? STOPPED : null);
  const r1 = await tick(d);
  assert.deepEqual(r1.waiting, [STOPPED]);
  assert.equal(seen.length, 0);
  assert.deepEqual(store.bodies(goal.id), []);

  // Turned back on, then pressed again while the lead is planning: the plan reply is thrown away.
  stopped = false;
  const lead = d.clients.claude!;
  d.clients.claude = { chat: async (m, o) => { const r = await lead.chat(m, o); stopped = true; return r; } };
  const r2 = await tick(d);
  assert.equal(seen.length, 1);
  assert.equal(store.kids(goal.id).length, 0, "no step created after the stop");
  assert.ok(r2.waiting.includes(`T-1: ${STOPPED}`));
});

test("a blocked step pauses the goal for the owner with no paid call; later steps wait", async () => {
  const store = new MemoryStore();
  const goal = store.add({ title: "[Goal] Blocks" });
  const leadSeen: ChatMessage[][] = [];
  const claude = scripted([planReply(2)], leadSeen);
  const chatgpt = scripted([JSON.stringify({ final: "No access.", status: "blocked" })]);
  const d = deps(store, { claude, chatgpt });
  await tick(d);
  await tick(d);
  const [s1, s2] = store.kids(goal.id);
  assert.equal(store.state(s1!.id), "canceled");
  const r = await tick(d);
  assert.ok(r.waiting.some((w) => w.startsWith(`${s2!.identifier}: earlier step ${s1!.identifier} was blocked`)));
  assert.equal(store.state(s2!.id), "unstarted");
  // Skipping the last step by hand: the goal is reviewed, sees the blocked step and pauses without a model call.
  await store.setState(s2!.id, "ARN", "duplicate");
  await tick(d);
  await tick(d);
  assert.equal(leadSeen.length, 1);
  assert.equal(store.bodies(goal.id).filter((b) => b.startsWith(PAUSED_MARKER)).length, 1);
});

test("authorized synthetic image goal opens a draft PR, checks it, and waits for owner merge", async () => {
  const store = new MemoryStore();
  const visual = visualFixture();
  const commit = visual.p.commit;
  visual.p.commit = async (grant, draft) => {
    const receipt = await commit(grant, draft);
    store.add({ id: draft.goalId, title: draft.title, description: draft.description });
    return receipt;
  };
  assert.equal((await visual.run()).status, "recorded");
  const draft = visual.draft()!;
  const goal = store.issues.find(i => i.id === draft.goalId)!;
  assert.match(goal.description, /Observed: Blue square/);
  const drafts: unknown[] = [];
  let checked = false, outOfScopeFetches = 0;
  const f = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    if (init.method === "PUT" && u.pathname.includes("/merge")) throw new Error("the engine must never merge");
    if(u.pathname.includes("/repos/acme/other")) { outOfScopeFetches++; throw new Error("out-of-scope request"); }
    if (u.pathname === "/repos/acme/app/pulls" && init.method === "POST") drafts.push(JSON.parse(String(init.body)).draft);
    if (u.pathname === "/repos/acme/app/pulls/7") return Response.json({ head: { sha: "a".repeat(40) }, state: "open", draft: true });
    if (u.pathname.includes("/check-runs")) { checked = true; return Response.json({ check_runs: [{ id: 1, name: "Validate", status: "completed", conclusion: "success", app: { slug: "github-actions" } }] }); }
    if (u.pathname === "/repos/acme/app") return Response.json({ default_branch: "main" });
    if (u.pathname.includes("/git/ref/heads/")) return Response.json({ object: { sha: "base" } });
    if (u.pathname === "/repos/acme/app/pulls" && init.method === "POST") return Response.json({ number: 7, html_url: "https://github.com/acme/app/pull/7", draft: JSON.parse(String(init.body)).draft });
    return Response.json({});
  }) as unknown as typeof fetch;
  const seen: ChatMessage[][] = [];
  const claude = scripted([
    planReply(2, "claude"),
    JSON.stringify({ tool: "github.read_file", input: { repo: "acme/other", path: "secret.txt" } }),
    JSON.stringify({ tool: "github.open_pull_request", input: { repo: "acme/app", title: "Step 1", branch: "acp/step-1", files: [{ path: "a.ts", content: "a" }] } }),
    JSON.stringify({ tool: "github.pr_checks", input: { repo: "acme/app", pr: 7 } }),
    done("Opened https://github.com/acme/app/pull/7, ALL PASSED."),
  ], seen);
  const d = deps(store, { claude });
  const base = d.toolEnv;
  // The engine, not a model-selected repository, narrows the existing broad tool policy.
  d.toolEnv = (i) => ({ ...base(i), githubToken: "t", f, sleep: async () => {}, policy: { allowPullRequests: true, allowedRepos: [draft.repository,"acme/other"] } });
  d.visualScope = async id => id===goal.id ? {goalId:id,repository:draft.repository,syntheticOnly:true,expiresAt:Date.now()+60000} : null;
  const lookup=d.visualScope; d.visualScope=undefined;
  assert.ok((await tick(d)).waiting.some(w=>w.includes("verified visual scope unavailable")));
  assert.equal(seen.length,0,"no planning without trusted scope");
  d.visualScope=lookup;
  await tick(d);
  const [s1, s2] = store.kids(goal.id);
  await tick(d);
  assert.deepEqual(drafts, [true], "the PR is a draft");
  assert.equal(checked, true, "the actual PR-check tool ran against the synthetic head");
  assert.equal(outOfScopeFetches,0,"no network call to the other globally allowed repository");
  assert.ok(seen.some(messages => messages.some(m => m.role === "user" && m.content.includes("ALL PASSED") && m.content.includes("Validate: success"))));
  const logins = new Map<string, AgentKey>([["builder[bot]", "claude"], ["reviewer[bot]", "perplexity"]]);
  const pr = { author: "builder[bot]", headSha: "a".repeat(40), reviews: [{ login: "reviewer[bot]", state: "APPROVED", commitId: "b".repeat(40), submittedAt: "2026-11-28T12:00:00Z" }] };
  assert.equal(independentReview(pr, logins).status, "missing", "stale review is not accepted");
  pr.reviews[0]!.commitId = pr.headSha;
  assert.equal(independentReview(pr, logins).status, "approved", "different synthetic reviewer and exact head");
  assert.equal(store.state(s1!.id), "started", "held for the owner's merge");
  assert.ok(store.bodies(s1!.id).some((b) => b.startsWith(RESULT_MARKER) && /stays In Progress until its pull request is merged/.test(b)));
  const r = await tick(d);
  assert.ok(r.waiting.some((w) => w.startsWith(`${s2!.identifier}: earlier step ${s1!.identifier} is In Progress`)));
  assert.equal(store.state(s2!.id), "unstarted");
});


test("visual planning discards a returned plan when the trusted scope expires during inference", async()=>{
  const store=new MemoryStore(), goal=store.add({title:"[Goal] Synthetic visual build",description:"[ACP visual scope required]"});
  let revoked=false;
  const d=deps(store,{claude:{async chat(){revoked=true;return {text:planReply(1),inputTokens:100,outputTokens:50};}}});
  d.visualScope=async id=>id===goal.id&&!revoked?{goalId:id,repository:"acme/app",syntheticOnly:true,expiresAt:Date.now()+60000}:null;
  const result=await tick(d);
  assert.equal(store.kids(goal.id).length,0);
  assert.ok(result.waiting.some(w=>w.includes("verified visual scope unavailable")));
});

test("the planner and the step worker both get the standing brief of the repo the goal names", async () => {
  const store = new MemoryStore();
  store.add({ title: "[Goal] City home page shows the sections", description: "One line is enough." });
  const leadSeen: ChatMessage[][] = [];
  const workerSeen: ChatMessage[][] = [];
  const d = deps(store, { claude: scripted([planReply(1)], leadSeen), chatgpt: scripted([done("built")], workerSeen) },
    { ACP_GITHUB_REPOS: "acme/app,Nexus2415/arnexyia-city" });
  const read: string[] = [];
  d.repoBrief = async (repo) => { read.push(repo); return "CITY CHARTER: headquarters, drafts only."; };
  await tick(d);
  await tick(d);
  assert.match(leadSeen[0]![1]!.content, /Standing brief from the owner[\s\S]*CITY CHARTER/);
  assert.match(workerSeen[0]![1]!.content, /CITY CHARTER/, "the step's worker sees it too (through the goal context)");
  assert.ok(read.every((r) => r === "Nexus2415/arnexyia-city"), "only the named repo's brief is read");
});

test("the planner reads the spec a goal names; the step worker isn't sent it", async () => {
  const store = new MemoryStore();
  store.add({ title: "[Goal] Build the City office view", description: "Follow arnexyia-city docs/office-layout-spec.md exactly." });
  const leadSeen: ChatMessage[][] = [];
  const workerSeen: ChatMessage[][] = [];
  const d = deps(store, { claude: scripted([planReply(1)], leadSeen), chatgpt: scripted([done("built")], workerSeen) },
    { ACP_GITHUB_REPOS: "acme/app,Nexus2415/arnexyia-city" });
  const read: string[] = [];
  d.repoDoc = async (repo, path) => { read.push(`${repo}:${path}`); return "SPEC: seven rooms, Market Desk has no agent."; };
  await tick(d);
  await tick(d);
  assert.match(leadSeen[0]![1]!.content, /Documents the goal names[\s\S]*arnexyia-city\/docs\/office-layout-spec\.md\nSPEC: seven rooms/);
  assert.ok(!workerSeen[0]![1]!.content.includes("SPEC: seven rooms"), "workers read files themselves");
  assert.deepEqual(read, ["Nexus2415/arnexyia-city:docs/office-layout-spec.md"]);
});

test("reference images (ARN-164): the lead and every step see the goal's pictures; budget counts them", async () => {
  const store = new MemoryStore();
  const pic = "https://uploads.linear.app/org/aaa/bbb";
  const goal = store.add({ title: "[Goal] Build a page like this", description: `Make it look like the picture.\n\n![sketch](${pic})\n![elsewhere](https://evil.example/x.png)` });
  const leadSeen: ChatMessage[][] = [];
  const workerSeen: ChatMessage[][] = [];
  const claude = scripted([planReply(1)], leadSeen);
  const chatgpt = scripted([done("Built it.")], workerSeen);
  const fetched: string[] = [];
  const d: Deps = { ...deps(store, { claude, chatgpt }), images: async (url) => { fetched.push(url); return { mediaType: "image/png", data: "iVBORw0K" }; } };

  await tick(d);
  const plan = leadSeen[0]!.find((m) => m.role === "user")!;
  assert.deepEqual(plan.images, [{ mediaType: "image/png", data: "iVBORw0K" }], "the planner gets the picture");
  assert.match(plan.content, /1 reference image\(s\) from the owner are attached/);
  const [step] = store.kids(goal.id);
  assert.ok(step!.description.includes(`![reference 1](${pic})`), "the step carries the goal's picture link");
  assert.ok(!step!.description.includes("evil.example"), "only Linear uploads are carried");

  await tick(d);
  assert.deepEqual(workerSeen[0]!.find((m) => m.role === "user")!.images?.length, 1, "the worker sees the picture too");
  assert.deepEqual(fetched, [pic, pic], "only the Linear upload was ever downloaded");
});

test("reference images: a picture that can't be loaded is named, never guessed, and the work still runs", async () => {
  const store = new MemoryStore();
  store.add({ title: "[ChatGPT] Match the screenshot", description: "![shot](https://uploads.linear.app/org/x/y)" });
  const seen: ChatMessage[][] = [];
  const d: Deps = { ...deps(store, { chatgpt: scripted([done("ok")], seen) }), images: async () => { throw new Error("Linear answered 404"); } };
  const r = await tick(d);
  assert.deepEqual(r.worked, ["T-1 done by ChatGPT"]);
  const user = seen[0]!.find((m) => m.role === "user")!;
  assert.equal(user.images, undefined);
  assert.match(user.content, /Could not load reference 1: Linear answered 404\. Don't guess/);
});

test("ARN-225: with the claim store on, a goal is reviewed by the very next run once its last step finishes", async () => {
  const { memoryClaims } = await import("../src/claims.ts");
  const rows = new Map();
  const store = new MemoryStore();
  const goal = store.add({ title: "[Goal] Write a short report" });
  const claude = scripted([planReply(1), JSON.stringify({ status: "done", summary: "Report written." })]);
  const chatgpt = scripted([done("Report done.")]);
  // Each tick is a separate engine run (its own run id), sharing one claim table, seconds apart as in a chain.
  const run = () => tick({ ...deps(store, { claude, chatgpt }), claims: memoryClaims(rows) });
  assert.deepEqual((await run()).planned, ["T-1 → 1 steps"]);
  assert.deepEqual((await run()).worked, ["T-2 done by ChatGPT"]);
  const third = await run();
  assert.ok(!third.waiting.some((w) => /holds it in the claim store/.test(w)), third.waiting.join("; "));
  assert.equal(store.state(goal.id), "completed");
  assert.equal(rows.has(goal.id), false, "the goal's row was given back when the run ended");
});

test("ARN-238: lead plans get 8,000 tokens and skip the cache write; workers keep the cache; a cut-off plan says so", async () => {
  const store = new MemoryStore();
  store.add({ title: "[Goal] Build City rooms", description: "Three steps." });
  const opts: { maxOutputTokens: number; cache?: boolean }[] = [];
  const replies = [planReply(1), done("Built.")];
  const client = (truncated: boolean): ModelClient => ({
    async chat(_messages, o) {
      opts.push(o);
      return { text: replies.shift()!, inputTokens: 100, outputTokens: 50, truncated };
    },
  });
  await tick(deps(store, { claude: client(false), chatgpt: client(false) }));
  assert.deepEqual(opts[0], { maxOutputTokens: 8_000, cache: false }, "the plan: room for every step, no cache write");
  await tick(deps(store, { claude: client(false), chatgpt: client(false) }));
  assert.equal(opts[1]!.cache, undefined, "a worker's multi-reply loop keeps the prompt cache");

  const cut = new MemoryStore();
  const g = cut.add({ title: "[Goal] Long plan", description: "x" });
  replies.splice(0, replies.length, '{"summary":"Three steps","tasks":[{"agent":"chatgpt","title":"Step 1","descr');
  const r = await tick(deps(cut, { claude: client(true) }));
  assert.deepEqual(r.errors, ["T-1: unusable plan (reply cut off at the output limit)"]);
  assert.ok(cut.bodies(g.id).some((b) => b.includes("The reply was cut off at the 8000-token limit.")));
});

test("ARN-256: a goal closed early by a merged PR, with steps still open, is reopened once; an engine-closed goal stays", async () => {
  const store = new MemoryStore();
  const goal = store.add({ title: "[Goal] City floor", stateType: "completed" });
  const s1 = store.add({ title: "[ChatGPT] step 1", parentId: goal.id, stateType: "completed" });
  const s2 = store.add({ title: "[ChatGPT] step 2", parentId: goal.id, stateType: "backlog" });
  const r = await tick(deps(store, {}));
  assert.equal(store.state(goal.id), "started");
  assert.deepEqual(r.worked, ["T-1 reopened: 1 step(s) still open"]);
  assert.ok(store.bodies(goal.id).some((b) => b.includes("Goal reopened by the engine") && b.includes("T-3")));
  void s1; void s2;

  await store.setState(goal.id, "ARN", "completed");
  const again = await tick(deps(store, {}));
  assert.equal(store.state(goal.id), "completed", "closed again: left for the owner");
  assert.ok(again.waiting.some((w) => w.includes("left closed for the owner")));

  const done = store.add({ title: "[Goal] Engine closed", stateType: "completed" });
  store.add({ title: "[ChatGPT] leftover", parentId: done.id, stateType: "backlog" });
  await store.comment(done.id, `${RECONCILED_MARKER} (Claude)\n\nGoal met.`);
  await tick(deps(store, {}));
  assert.equal(store.state(done.id), "completed", "a goal with the lead's closing report is never reopened");
});

test("ARN-278: goal review cannot apply any outcome after Stop changes during the model call", async () => {
  const outcomes = [
    JSON.stringify({ status: "done", summary: "Synthetic report complete." }),
    JSON.stringify({ status: "continue", summary: "One more step.", tasks: [{ agent: "chatgpt", title: "Verify report", description: "Verify synthetic report." }] }),
    "not usable JSON",
  ];
  for (const failure of ["stopped", "unreadable"] as const) {
    for (const outcome of outcomes) {
      const store = new MemoryStore();
      const goal = store.add({ title: "[Goal] Write synthetic report", stateType: "started" });
      const child = store.add({ title: "[ChatGPT] Write report", parentId: goal.id, stateType: "completed" });
      await store.comment(child.id, "## Result (ChatGPT, done)\n\nSynthetic report.");
      let interrupted = false;
      let calls = 0;
      const d = deps(store, { claude: { async chat() {
        calls++;
        interrupted = true;
        return { text: outcome, inputTokens: 100, outputTokens: 50 };
      } } });
      d.halt = async () => {
        if (!interrupted) return null;
        if (failure === "unreadable") throw new Error("synthetic stop read failure");
        return STOPPED;
      };
      const held = await tick(d);
      assert.equal(calls, 1);
      assert.equal(store.state(goal.id), "started");
      assert.equal(store.kids(goal.id).length, 1);
      assert.ok(!store.bodies(goal.id).some(b => b.startsWith(RECONCILED_MARKER) || b.startsWith(PAUSED_MARKER) || b.includes("Next steps from")));
      assert.equal(runsUsed(await store.getComments(goal.id)), 1);
      assert.ok(held.waiting.includes(`${goal.identifier}: ${failure === "stopped" ? STOPPED : UNREADABLE}`));
      assert.ok(!held.reconciled.includes(goal.identifier));
      const resumed: ChatMessage[][] = [];
      const fresh = await tick(deps(store, { claude: scripted([JSON.stringify({ status: "done", summary: "Synthetic report complete." })], resumed) }));
      assert.equal(resumed.length, 1);
      assert.equal(store.state(goal.id), "completed");
      assert.equal(store.kids(goal.id).length, 1);
      assert.equal(store.bodies(goal.id).filter(b => b.startsWith(RECONCILED_MARKER)).length, 1);
      assert.equal(runsUsed(await store.getComments(goal.id)), 2);
      assert.ok(fresh.reconciled.includes(goal.identifier));
    }
  }
});

test("ARN-280: initial planning holds usable and unusable replies when Stop changes during the call", async () => {
  for (const isGoalCase of [false, true]) {
    for (const failure of ["stopped", "unreadable"] as const) {
      for (const valid of [false, true]) {
        const store = new MemoryStore();
        const cmd = store.add(isGoalCase
          ? { title: "[Goal] Synthetic plan" }
          : { title: "[Claude] Synthetic command", description: `**${COMMAND_MARKER}**` });
        let interrupted = false;
        let calls = 0;
        const d = deps(store, { claude: { async chat() {
          calls++;
          interrupted = true;
          return { text: valid ? planReply(1, "claude") : "not JSON", inputTokens: 100, outputTokens: 50 };
        } } });
        d.halt = async () => {
          if (!interrupted) return null;
          if (failure === "unreadable") throw new Error("synthetic stop read failure");
          return STOPPED;
        };
        const held = await tick(d);
        assert.equal(calls, 1);
        assert.equal(store.state(cmd.id), "unstarted");
        assert.equal(store.kids(cmd.id).length, 0);
        assert.ok(!store.bodies(cmd.id).some(b => b.includes("could not produce a usable plan") || b.includes("**Plan from")));
        assert.ok(held.waiting.includes(`${cmd.identifier}: ${failure === "stopped" ? STOPPED : UNREADABLE}`));
        assert.deepEqual(held.planned, []);
        assert.ok(!held.errors.some(e => e.includes("unusable plan")));
        if (isGoalCase) assert.equal(runsUsed(await store.getComments(cmd.id)), 1);
        const seen: ChatMessage[][] = [];
        const fresh = await tick(deps(store, { claude: scripted([planReply(1, "claude")], seen) }));
        assert.equal(seen.length, 1);
        assert.equal(store.state(cmd.id), "started");
        assert.equal(store.kids(cmd.id).length, 1);
        assert.equal(fresh.planned.length, 1);
        if (isGoalCase) assert.equal(runsUsed(await store.getComments(cmd.id)), 2);
      }
    }
  }
});
