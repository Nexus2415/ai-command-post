// Squadron agents at work (src/roster.ts wired into src/orchestrator.ts): "[Engineer] ..." tasks run as that agent,
// on its model, with only its tools and inside its own monthly cap. Synthetic only: in-memory Linear, scripted models.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Budget, DEFAULT_RATES } from "../src/budget.ts";
import { loadConfig, type AgentKey } from "../src/config.ts";
import type { Issue, StateType, TaskStore } from "../src/linear.ts";
import { tick, type Deps } from "../src/orchestrator.ts";
import type { ChatMessage, ModelClient } from "../src/providers.ts";
import { ROSTER } from "../src/roster.ts";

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
  async listOpenAndRecent() { return this.issues.map((i) => ({ ...i, childIds: [...i.childIds] })); }
  async getComments(id: string) { return this.comments.get(id) ?? []; }
  async createIssue(input: { title: string; description: string; parentId?: string; priority?: number }) {
    return this.add({ title: input.title, description: input.description, parentId: input.parentId ?? null, priority: input.priority ?? 0 });
  }
  private clock = 0;
  async comment(id: string, body: string) {
    const list = this.comments.get(id) ?? [];
    list.push({ body, createdAt: new Date(Date.UTC(2026, 10, 1) + ++this.clock * 1000).toISOString() });
    this.comments.set(id, list);
  }
  async setState(id: string, _team: string, type: StateType) { this.issues.find((i) => i.id === id)!.stateType = type; }
  state(id: string) { return this.issues.find((i) => i.id === id)!.stateType; }
  bodies(id: string) { return (this.comments.get(id) ?? []).map((c) => c.body); }
  kids(id: string) { return this.issues.filter((i) => i.parentId === id); }
}
function scripted(replies: string[], seen: ChatMessage[][] = []): ModelClient {
  return {
    async chat(messages) {
      seen.push(messages.map((m) => ({ ...m })));
      const text = replies.shift();
      if (text === undefined) throw new Error("no scripted reply left");
      return { text, inputTokens: 100, outputTokens: 50 };
    },
  };
}
const FREE = { inputPerM: 0, outputPerM: 0, freeTier: true };
function deps(store: MemoryStore, clients: Partial<Record<AgentKey, ModelClient>>, budget?: Budget): Deps {
  const cfg = loadConfig({ ACP_ACTIVE: "true", ACP_DRY_RUN: "false" });
  return {
    cfg, store, clients,
    budget: budget ?? new Budget({ capUsd: 15, path: null, rates: { ...DEFAULT_RATES, claude: FREE, chatgpt: FREE } }),
    toolEnv: (issue) => ({ dryRun: false, policy: { allowPullRequests: false, allowedRepos: [] }, comment: (b) => store.comment(issue.id, `TOOL: ${b}`), requestApproval: async () => {} }),
  };
}
const done = (text: string, extra: Record<string, unknown> = {}) => JSON.stringify({ final: text, status: "done", ...extra });
const results = (s: MemoryStore, id: string) => s.bodies(id).filter((b) => b.startsWith("## Result"));

test("a [Quartermaster] task runs as the Quartermaster on Claude, offered only its own tools", async () => {
  const store = new MemoryStore();
  const t = store.add({ title: "[Quartermaster] Report this month's spend" });
  const seen: ChatMessage[][] = [];
  // It tries a tool Claude has but the Quartermaster doesn't, then finishes.
  const claude = scripted([JSON.stringify({ tool: "github.read_file", input: { repo: "a/b", path: "x" } }), done("Spend is $0 so far.")], seen);
  await tick(deps(store, { claude }));
  const system = seen[0]![0]!.content;
  assert.match(system, /^You are Quartermaster\. Keeps the books/);
  assert.match(system, /- linear\.comment:/);
  assert.doesNotMatch(system, /github\.|document\.create|firecrawl\./, "only the Quartermaster's tools are offered");
  assert.match(seen[1]!.at(-1)!.content, /Tool github\.read_file is not available to this agent/, "an unlisted tool is refused in code");
  assert.equal(store.state(t.id), "completed");
  assert.match(results(store, t.id)[0]!, /^## Result \(Quartermaster, done\)/);
});

test("each squadron agent has its own cap: a spent Researcher waits while the Engineer still works", async () => {
  const store = new MemoryStore();
  const r = store.add({ title: "[Researcher] Find three competitors" });
  const budget = new Budget({ capUsd: 15, path: null, rates: DEFAULT_RATES }); // Claude is paid here
  const researcher = ROSTER.find((m) => m.id === "researcher")!;
  // $3.99 of the Researcher's $4 already used this month: less than a whole task's reserve is left.
  budget.record({ agent: "claude", issue: "T-0", inputTokens: 0, outputTokens: 399_000, member: "researcher" });
  assert.ok(Math.abs(budget.memberSpentUsd("researcher") - 3.99) < 1e-9);
  const report = await tick(deps(store, { claude: scripted([]) }, budget));
  assert.equal(store.state(r.id), "unstarted", "never claimed, never stuck In Progress");
  assert.ok(report.waiting.some((w) => w.includes("less than the $1.50 a task needs to finish") && w.includes(`$${researcher.monthlyCapUsd.toFixed(2)} monthly cap`)));

  const e = store.add({ title: "[Engineer] Read the README" });
  const r2 = await tick(deps(store, { claude: scripted([done("Read it.")]) }, budget));
  assert.deepEqual(r2.worked, [`${e.identifier} done by Engineer`]);
  const entries = budget.snapshot().entries.filter((x) => x.issue === e.identifier);
  assert.ok(entries.length && entries.every((x) => x.member === "engineer"), "the ledger says which agent spent it");
  assert.ok(Math.abs(budget.memberSpentUsd("researcher") - 3.99) < 1e-9, "the Engineer's spend isn't charged to the Researcher");
});

test("the member cap never loosens the overall budget", () => {
  const b = new Budget({ capUsd: 0.001, path: null, rates: DEFAULT_RATES });
  const r = b.checkMember("engineer", 6, "claude", 1_000, 1_000);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && /only \$/.test(r.reason), "the overall cap still refuses first");
  assert.equal(new Budget({ capUsd: 15, path: null, rates: DEFAULT_RATES }).checkMember("writer", 0, "claude", 10, 10).ok, false, "a $0 member cap refuses paid calls");
});

test("the lead plans for squadron agents by id, and a goal step can hand off to one", async () => {
  const store = new MemoryStore();
  const goal = store.add({ title: "[Goal] Ship the roster page", description: "x" });
  const lead: ChatMessage[][] = [];
  const claude = scripted([
    JSON.stringify({ summary: "Build then check.", tasks: [{ agent: "engineer", title: "Build the page", description: "Do it" }, { agent: "claude", title: "Write the notes", description: "Notes" }] }),
    done("Built.", { handoff: { to: "inspector", title: "Check the page", brief: "Look for fake status." } }),
  ], lead);
  const d = deps(store, { claude });
  await tick(d);
  assert.match(lead[0]![0]!.content, /Squadron agents \(prefer these\):\n- Commander \(commander\), leadership section, runs on Claude/);
  const [s1, s2] = store.kids(goal.id);
  assert.equal(s1!.title, "[Engineer] Build the page");
  assert.equal(s2!.title, "[Claude] Write the notes");
  assert.ok(store.bodies(goal.id).some((b) => b.includes(`${s1!.identifier} → Engineer: Build the page`)));

  await tick(d); // the Engineer works step 1 and hands off to the Inspector
  const h = store.kids(goal.id)[2]!;
  assert.equal(h.title, "[Inspector] Check the page");
  assert.ok(store.bodies(s1!.id).some((b) => b.includes(`Handed off to Inspector as ${h.identifier}`)));
  assert.match(lead[1]![0]!.content, /Agents online: claude, commander, engineer, inspector, writer, researcher, quartermaster/);
});

test("a squadron agent whose model is offline isn't listed, and its planned task goes to the lead", async () => {
  const store = new MemoryStore();
  const goal = store.add({ title: "[Goal] Small", description: "x" });
  const seen: ChatMessage[][] = [];
  // Only ChatGPT is online here; every founding agent runs on Claude.
  const chatgpt = scripted([JSON.stringify({ summary: "s", tasks: [{ agent: "engineer", title: "Build", description: "b" }] })], seen);
  await tick({ ...deps(store, { chatgpt }), cfg: loadConfig({ ACP_ACTIVE: "true", ACP_DRY_RUN: "false", ACP_DEFAULT_LEAD: "chatgpt" }) });
  assert.doesNotMatch(seen[0]![0]!.content, /Squadron agents/);
  assert.equal(store.kids(goal.id)[0]!.title, "[ChatGPT] Build");
});

test("a squadron task's GitHub token comes from its model, so it keeps its GitHub tools (ARN-185)", async () => {
  const { workerModelFor } = await import("../src/orchestrator.ts");
  assert.equal(workerModelFor({ title: "[Inspector] Check City PR #1", labels: [], assignee: null }), "claude");
  assert.equal(workerModelFor({ title: "[Claude] Fix it", labels: [], assignee: null }), "claude");
  assert.equal(workerModelFor({ title: "No owner here", labels: [], assignee: null }), null);
  // The engine's real toolEnv uses the same rule; the Inspector is then offered GitHub reads.
  const store = new MemoryStore();
  store.add({ title: "[Inspector] Read the README" });
  const seen: ChatMessage[][] = [];
  const d = deps(store, { claude: scripted([done("Read it.")], seen) });
  const base = d.toolEnv;
  d.toolEnv = (issue) => ({ ...base(issue), ...(workerModelFor(issue) ? { githubAuth: async () => "t" } : {}) });
  await tick(d);
  assert.match(seen[0]![0]!.content, /- github\.read_file:/);
  assert.doesNotMatch(seen[0]![0]!.content, /github\.open_pull_request/, "still only the Inspector's tools");
});

test("an agent starts a task only with a whole task's reserve left, but a task already running can finish its steps", () => {
  const b = new Budget({ capUsd: 50, path: null, rates: DEFAULT_RATES });
  b.record({ agent: "claude", issue: "T-0", inputTokens: 0, outputTokens: 700_000, member: "inspector" }); // $7 of $8
  const start = b.checkMember("inspector", 8, "claude", 2_000, 4_000, 1.5);
  assert.equal(start.ok, false);
  assert.ok(!start.ok && /waits rather than stop partway/.test(start.reason));
  assert.equal(b.checkMember("inspector", 8, "claude", 2_000, 4_000).ok, true, "a mid-task step still fits under the cap");
  assert.equal(b.checkMember("engineer", 20, "claude", 2_000, 4_000, 1.5).ok, true, "another agent's spend doesn't count");
});

test("a [Researcher] task with no links can search the web, then read a page the search found (ARN-213 W6)", async () => {
  const store = new MemoryStore();
  const t = store.add({ title: "[Researcher] Find marketplaces for printable planners" });
  const seen: ChatMessage[][] = [];
  const hits: string[] = [];
  const f = (async (url: string) => {
    hits.push(new URL(url).pathname);
    const json = url.endsWith("/v2/search")
      ? { success: true, data: { web: [{ title: "Market A", url: "https://market-a.example/sellers", description: "fees" }] } }
      : { success: true, data: { markdown: "# Seller fees: 6.5%" } };
    return new Response(JSON.stringify(json), { status: 200 });
  }) as unknown as typeof fetch;
  const claude = scripted([
    JSON.stringify({ tool: "firecrawl.search", input: { query: "printable planner marketplace seller fees" } }),
    JSON.stringify({ tool: "firecrawl.scrape", input: { url: "https://market-a.example/sellers" } }),
    done("Market A charges 6.5%. Source: https://market-a.example/sellers"),
  ], seen);
  const d = deps(store, { claude });
  const base = d.toolEnv;
  d.toolEnv = (issue) => ({ ...base(issue), firecrawlKey: "fc-test", f });
  await tick(d);
  assert.match(seen[0]![0]!.content, /^You are Researcher\./);
  assert.match(seen[0]![0]!.content, /- firecrawl\.search:/, "the Researcher is offered web search");
  assert.doesNotMatch(seen[0]![0]!.content, /github\.|document\.create/, "and still nothing else");
  assert.deepEqual(hits, ["/v2/search", "/v2/scrape"], "a link from the search may be opened");
  assert.equal(store.state(t.id), "completed");
});

test("an XML-form tool call still runs, and a last reply in the wrong shape is kept on a step-limit stop (ARN-226)", async () => {
  const store = new MemoryStore();
  const t = store.add({ title: "[Researcher] Ko-fi fees" });
  const hits: string[] = [];
  const f = (async (url: string) => {
    hits.push(new URL(url).pathname);
    return new Response(JSON.stringify({ success: true, data: { web: [{ title: "Ko-fi", url: "https://ko-fi.example/pricing", description: "5%" }] } }), { status: 200 });
  }) as unknown as typeof fetch;
  const claude = scripted([
    '<invoke name="firecrawl.search"> <parameter name="input">{"query":"ko-fi fees"}</parameter> </invoke>',
    "# Ko-fi report\n\nKo-fi charges 5%. Source: https://ko-fi.example/pricing",
  ]);
  const d = deps(store, { claude });
  d.cfg = { ...d.cfg, maxStepsPerTask: 2 };
  const base = d.toolEnv;
  d.toolEnv = (issue) => ({ ...base(issue), firecrawlKey: "fc-test", f });
  await tick(d);
  assert.deepEqual(hits, ["/v2/search"], "the XML call ran as a real search");
  const r = results(store, t.id)[0]!;
  assert.match(r, /^## Result \(Researcher, blocked\)/, "still blocked: a report in the wrong shape never counts as done");
  assert.match(r, /kept here so the work isn't lost[\s\S]*Ko-fi charges 5%/);
  assert.match(r, /2\. reply was not valid JSON/);
});
