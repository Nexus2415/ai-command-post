// ARN-12 A07: a provider answer that is not a usable reply (refusal, content filter, unexpected stop) is settled at the
// provider's reported usage, closes the task blocked with a fixed reason, and is never sent again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Budget, DEFAULT_RATES } from "../src/budget.ts";
import { loadConfig, type AgentKey } from "../src/config.ts";
import type { Issue, StateType, TaskStore } from "../src/linear.ts";
import { RESULT_MARKER, tick, type Deps } from "../src/orchestrator.ts";
import type { ModelClient } from "../src/providers.ts";

class MemoryStore implements TaskStore {
  issues: Issue[] = [];
  comments = new Map<string, { body: string; createdAt: string }[]>();
  add(p: Partial<Issue> & { title: string }): Issue {
    const n = this.issues.length + 1;
    const i: Issue = {
      id: `i${n}`, identifier: `T-${n}`, description: "", url: "", priority: 3, stateType: "unstarted", stateName: "Todo",
      labels: [], assignee: null, parentId: null, childIds: [], createdAt: new Date(2026, 9, 1, 0, n).toISOString(), ...p,
    };
    this.issues.push(i);
    return i;
  }
  async listOpenAndRecent() { return this.issues.map((i) => ({ ...i, childIds: [...i.childIds] })); }
  async getComments(id: string) { return this.comments.get(id) ?? []; }
  async createIssue(input: { title: string; description: string; parentId?: string; priority?: number }) {
    return this.add({ title: input.title, description: input.description, parentId: input.parentId ?? null, priority: input.priority ?? 0 });
  }
  async comment(id: string, body: string) {
    this.comments.set(id, [...(this.comments.get(id) ?? []), { body, createdAt: new Date().toISOString() }]);
  }
  async setState(id: string, _team: string, type: StateType) { this.issues.find((i) => i.id === id)!.stateType = type; }
}

function deps(store: MemoryStore, clients: Partial<Record<AgentKey, ModelClient>>, budget: Budget): Deps {
  const cfg = loadConfig({ ACP_ACTIVE: "true", ACP_DRY_RUN: "false", ACP_MONTHLY_BUDGET_USD: "5" });
  return {
    cfg, store, clients, budget,
    toolEnv: (issue) => ({
      dryRun: false,
      policy: { allowPullRequests: false, allowedRepos: ["acme/app"] },
      comment: (b) => store.comment(issue.id, b),
      requestApproval: (reason) => store.comment(issue.id, `APPROVAL: ${reason}`),
    }),
  };
}

for (const declined of ["refusal", "content filter", "unexpected stop reason tool_calls"]) {
  test(`ARN-12 A07: a declined reply (${declined}) is settled, closes the task blocked and is never replayed`, async () => {
    const store = new MemoryStore();
    const task = store.add({ title: "[ChatGPT] Write a synthetic note", description: "note" });
    const budget = new Budget({ capUsd: 5, path: null, rates: { ...DEFAULT_RATES, chatgpt: { inputPerM: 1, outputPerM: 1, freeTier: false } }, settleActual: true });
    let calls = 0;
    const chatgpt: ModelClient = {
      async chat() {
        calls += 1;
        return {
          text: "", inputTokens: 8, outputTokens: 3, declined,
          reportedUsage: { provider: "openai", requestedModel: "gpt-5-mini", reportedModel: "gpt-5-mini", responseId: "r1", totalInputTokens: 8, outputTokens: 3, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null },
        };
      },
    };
    const d = deps(store, { chatgpt }, budget);
    await tick(d);
    await tick(d);
    assert.equal(calls, 1, "a declined call is never sent again");
    const bodies = (store.comments.get(task.id) ?? []).map((c) => c.body);
    assert.ok(bodies.some((b) => b.startsWith(RESULT_MARKER) && b.includes(`gave no usable reply (${declined})`) && b.includes("not retrying automatically")), bodies.join("\n---\n"));
    assert.equal(store.issues.find((i) => i.id === task.id)!.stateType, "canceled", "closed blocked, never completed");
    const entries = budget.snapshot().entries;
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.reportedUsd, 11 / 1_000_000, "settled at the provider's reported usage, not left at the worst-case estimate");
  });
}
