// ARN-267: cross-run objective continuity, synthetic only (in-memory Linear, scripted models, in-memory budget).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Budget, DEFAULT_RATES } from "../src/budget.ts";
import { loadConfig } from "../src/config.ts";
import type { Issue, StateType, TaskStore } from "../src/linear.ts";
import { OBJECTIVE_DONE_MARKER } from "../src/objectives.ts";
import { evidenceDigest, RECONCILED_MARKER, tick, type Deps } from "../src/orchestrator.ts";
import { signComment } from "../src/provenance.ts";
import type { ChatMessage, ModelClient } from "../src/providers.ts";
import { STOPPED } from "../src/stop-switch.ts";

const SECRET = "test-only-provenance-secret-1234567890";
const FREE = { inputPerM: 0, outputPerM: 0, freeTier: true };

class MemoryStore implements TaskStore {
  issues: Issue[] = [];
  comments = new Map<string, { body: string; createdAt: string }[]>();
  private n = 0;
  private clock = 0;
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
  async comment(id: string, body: string) {
    const list = this.comments.get(id) ?? [];
    list.push({ body, createdAt: new Date(Date.UTC(2026, 10, 1) + ++this.clock * 1000).toISOString() });
    this.comments.set(id, list);
  }
  async setState(id: string, _team: string, type: StateType) { this.issues.find((i) => i.id === id)!.stateType = type; }
  state(id: string) { return this.issues.find((i) => i.id === id)!.stateType; }
  bodies(id: string) { return (this.comments.get(id) ?? []).map((c) => c.body); }
  goals() { return this.issues.filter((i) => /^\[Goal\]/.test(i.title)); }
  commentCount() { let n = 0; for (const v of this.comments.values()) n += v.length; return n; }
}

function scripted(replies: string[], seen: ChatMessage[][]): ModelClient {
  return {
    async chat(messages) {
      seen.push(messages);
      const text = replies.shift();
      if (text === undefined) throw new Error("no scripted reply left");
      return { text, inputTokens: 100, outputTokens: 50 };
    },
  };
}

function deps(store: MemoryStore, replies: string[], seen: ChatMessage[][], halt?: Deps["halt"]): Deps {
  const cfg = loadConfig({ ACP_ACTIVE: "true", ACP_DRY_RUN: "false", ACP_PROVENANCE_SECRET: SECRET });
  return {
    cfg, store, clients: { claude: scripted(replies, seen) },
    budget: new Budget({ capUsd: cfg.monthlyBudgetUsd, path: null, rates: { ...DEFAULT_RATES, claude: FREE, chatgpt: FREE } }),
    ...(halt ? { halt } : {}),
    toolEnv: (issue) => ({
      dryRun: false,
      policy: { allowPullRequests: false, allowedRepos: [] },
      comment: (b) => store.comment(issue.id, b),
      requestApproval: (r) => store.comment(issue.id, `APPROVAL: ${r}`),
    }),
  };
}

const NEXT = JSON.stringify({ status: "next", summary: "First milestone.", goal: { title: "Floorplan", description: "Draw the floorplan." } });
const MET = JSON.stringify({ status: "done", summary: "All milestones are built." });

/** Faked worker side: the goal's one child is done and the goal carries a signed reconciliation with the evidence digest. */
async function finishGoal(store: MemoryStore, goal: Issue): Promise<void> {
  goal.stateType = "completed";
  const child = store.add({ title: "[Claude] floorplan", parentId: goal.id, stateType: "completed" });
  const body = signComment(SECRET, "result", child.id, "## Result (Claude, done)\n\nVerified floorplan.");
  await store.comment(child.id, body);
  const digest = evidenceDigest(goal, "claude", [child], [`### ${child.identifier} ${child.title}\n${body}`]);
  const report = `${RECONCILED_MARKER} (Claude)\n<!-- acp-evidence: ${digest} -->\n\nFloorplan merged.`;
  await store.comment(goal.id, signComment(SECRET, "result", goal.id, report));
}

/** Runs: file goal, (goal finishes), objective met, duplicate wake. Optionally a brand-new engine for every run. */
async function scenario(freshEngineEachRun: boolean) {
  const store = new MemoryStore();
  const obj = store.add({ title: "[Objective] Build the synthetic office view", description: "Fictional objective." });
  const seen: ChatMessage[][] = [];
  const replies = [NEXT, MET];
  const shared = deps(store, replies, seen);
  const engine = () => (freshEngineEachRun ? deps(store, replies, seen) : shared);
  let runs = 0;
  const run = async () => { runs++; return tick(engine()); };
  await run();
  await finishGoal(store, store.goals()[0]!);
  await run();
  const afterMet = { comments: store.commentCount(), calls: seen.length };
  await run(); // duplicate wake
  await run();
  return { store, obj, seen, afterMet, runs };
}

test("a brand-new engine on every run reaches the same objective outcome as one engine, with no extra effects", async (t) => {
  const a = await scenario(false);
  const b = await scenario(true);
  for (const [name, s] of [["single", a], ["fresh-per-run", b]] as const) {
    assert.equal(s.store.goals().length, 1, `${name}: one goal filed`);
    assert.equal(s.store.state(s.obj.id), "completed", `${name}: objective met`);
    assert.equal(s.store.bodies(s.obj.id).filter((x) => x.startsWith(OBJECTIVE_DONE_MARKER)).length, 1, `${name}: one completion record`);
    assert.equal(s.seen.length, 2, `${name}: exactly plan + met-check model calls`);
    assert.equal(s.store.commentCount(), s.afterMet.comments, `${name}: duplicate wake wrote nothing`);
    assert.equal(s.seen.length, s.afterMet.calls, `${name}: duplicate wake did not call a model`);
  }
  assert.equal(a.store.commentCount(), b.store.commentCount(), "same number of durable writes");
  // Report only observed counters. The worker completion is a fixture, not measured end-to-end execution.
  t.diagnostic(`fixture objective-continuity: runs=${b.runs} modelCalls=${b.seen.length} goalRecords=${b.store.goals().length} comments=${b.store.commentCount()} duplicateWakeModelCalls=${b.seen.length - b.afterMet.calls} duplicateWakeComments=${b.store.commentCount() - b.afterMet.comments}`);
});

test("stop switch between runs: nothing is filed and no model is called until it is released", async () => {
  const store = new MemoryStore();
  const obj = store.add({ title: "[Objective] Build the synthetic office view", description: "Fictional objective." });
  const seen: ChatMessage[][] = [];
  const replies = [NEXT, MET];
  await tick(deps(store, replies, seen, async () => STOPPED));
  assert.equal(seen.length, 0);
  assert.equal(store.goals().length, 0);
  await tick(deps(store, replies, seen)); // released, new engine: resumes without a manual restart
  assert.equal(seen.length, 1);
  assert.equal(store.goals().length, 1);
  assert.equal(store.state(obj.id), "started");
});
