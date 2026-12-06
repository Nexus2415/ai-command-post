#!/usr/bin/env node
// Usage:
//   node src/cli.ts status   — read Linear, report what's waiting, call no models
//   node src/cli.ts tick     — run one cycle
//   node src/cli.ts run      — run cycles every ACP_POLL_SECONDS until stopped

import { linearImageFetcher } from "./reference-images.ts";
import { AGENTS } from "./agents.ts";
import { Budget, LedgerCheckpoint } from "./budget.ts";
import { loadConfig } from "./config.ts";
import { DryRunStore, LinearStore, type TaskStore } from "./linear.ts";
import { tick, workerModelFor, type Deps } from "./orchestrator.ts";
import { appendFileSync } from "node:fs";
import { chainFrom, shouldChain } from "./chain.ts";
import { createTokenSource } from "./identity.ts";
import { liveRefusal } from "./provenance.ts";
import { buildClients } from "./providers.ts";
import { stopSwitchFrom } from "./stop-switch.ts";
import { claimStoreFrom } from "./claims.ts";
import { activitySinkFrom } from "./activity.ts";
import { memoryStoreFrom } from "./memory.ts";
import { linearDocumentCapability, wantsDocument } from "./document-linear.ts";

// The claim store and the live activity sink share one run id, so the Team map only trusts rows from the run that
// holds a task's claim (ARN-163). Either may be missing; activity without claims is never written.
function claimsAndActivity(): Pick<Deps, "claims" | "activity"> {
  const claims = claimStoreFrom(process.env);
  if (!claims) return {};
  const activity = activitySinkFrom(process.env, claims.runId, fetch, (l) => console.log(l));
  return activity ? { claims, activity } : { claims };
}

async function main() {
  const cmd = process.argv[2] ?? "status";
  const cfg = loadConfig();
  if (!cfg.keys.linear) throw new Error("LINEAR_API_KEY is required");
  const refused = cmd === "status" ? null : liveRefusal(cfg);
  if (refused) throw new Error(refused);
  // The site's Stop everything switch. Live writes never run without it connected: an engine the owner can't stop
  // from the site doesn't start.
  const halt = stopSwitchFrom(process.env);
  if (cmd !== "status" && cfg.active && !cfg.dryRun && !halt) {
    throw new Error("Live writes refused: the Stop everything switch isn't connected. Set ACP_WORKSPACE_DB_URL and ACP_WORKSPACE_DB_KEY (the workspace project's service_role key) for the engine.");
  }

  const real = new LinearStore(cfg.keys.linear);
  const store: TaskStore = cfg.dryRun ? new DryRunStore(real) : real;
  const clients = buildClients(cfg);
  // The durable ledger copy in Linear is merged with the Actions cache copy; an unreadable one blocks paid calls.
  let remote: unknown = null;
  if (store.readLedger) {
    try {
      remote = await store.readLedger();
    } catch {
      remote = "unreadable";
    }
  }
  const budget = new Budget({ capUsd: cfg.monthlyBudgetUsd, path: cfg.ledgerPath, resetMonth: cfg.ledgerResetMonth, remote: structuredClone(remote), settleActual: cfg.settleActualUsage });

  // Each AI acts on GitHub as its own app when one is set up, otherwise through the shared token.
  const tokens = createTokenSource({ apps: cfg.githubApps, sharedToken: cfg.keys.github });
  const deps: Deps = {
    cfg: cmd === "status" ? { ...cfg, active: false } : cfg,
    store,
    clients,
    budget,
    ledgerCheckpoint: new LedgerCheckpoint({ read: () => real.readLedger(), write: (content) => real.saveLedger(content) }, remote),
    ...(halt ? { halt } : {}),
    // In a dry run nothing is really claimed, so the shared claim store isn't touched either.
    ...(cfg.dryRun ? {} : claimsAndActivity()),
    // Shared memory between tasks (src/memory.ts): read and written only on live runs, never in a dry run.
    ...((): Pick<Deps, "memory"> => { const m = cfg.dryRun ? undefined : memoryStoreFrom(process.env, fetch, (l) => console.log(l)); return m ? { memory: m } : {}; })(),
    log: (l) => console.log(l),
    // Reference images the owner linked in a goal or task (src/reference-images.ts, ARN-164): Linear uploads only.
    images: linearImageFetcher(cfg.keys.linear),
    // Standing briefs and named docs (src/briefs.ts): read once per run with the lead's GitHub App token.
    ...((): Pick<Deps, "repoBrief" | "repoDoc"> => {
      const cache = new Map<string, Promise<string | null>>();
      const readFile = (repo: string, path: string) => {
        const key = `${repo}:${path}`;
        if (!cache.has(key)) cache.set(key, (async () => {
          const token = (await tokens.tokenFor(cfg.defaultLead).catch(() => undefined)) ?? cfg.keys.github;
          if (!token) return null;
          const r = await fetch(`https://api.github.com/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`, {
            headers: { accept: "application/vnd.github.raw+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
            signal: AbortSignal.timeout(15_000),
          });
          return r.ok ? await r.text() : null;
        })().catch(() => null));
        return cache.get(key)!;
      };
      return { repoBrief: (repo) => readFile(repo, "CLAUDE.md"), repoDoc: readFile };
    })(),
    toolEnv: (issue) => ({
      githubToken: cfg.keys.github,
      ...((): { githubAuth?: () => Promise<string | undefined> } => {
        // Same rule as the engine's routing, so a "[Inspector] ..." task gets its model's GitHub App token.
        const agent = workerModelFor(issue);
        return agent ? { githubAuth: () => tokens.tokenFor(agent) } : {};
      })(),
      firecrawlKey: cfg.keys.firecrawl,
      vercelToken: cfg.keys.vercel,
      dryRun: cfg.dryRun,
      // A task that asks for a Word document or a PDF gets document.create; the file is attached to that Linear task (ARN-169).
      ...(!cfg.dryRun && wantsDocument(issue) ? { document: linearDocumentCapability(issue, real, halt ?? undefined) } : {}),
      policy: { allowPullRequests: cfg.allowPullRequests, allowedRepos: cfg.githubRepos },
      comment: (body) => store.comment(issue.id, body),
      requestApproval: (reason, call) =>
        store.comment(issue.id, `**Owner approval needed**\n\n${reason}\n\nRequested: \`${call.tool}\`\n\nNothing was done. Reply here or change the task to proceed.`),
    }),
  };

  console.log(
    `AI Command Post — team ${cfg.linearTeamKey} · ${cfg.active ? "ACTIVE" : "off"} · ${cfg.dryRun ? "dry run" : "live writes"} · cap $${cfg.monthlyBudgetUsd}` +
      ` · GitHub as: ${Object.entries(cfg.githubApps).map(([k, v]) => `${k}=${v && "error" in v ? "MISCONFIGURED" : "own app"}`).join(", ") || "shared account"}` +
      ` · claims ${cfg.provenanceSecret ? "signed" : "UNSIGNED"}, ${claimStoreFrom(process.env) ? "atomic" : "Linear-only"}` +
      ` · stop switch ${halt ? "connected" : "NOT connected"}` +
      ` · agents online: ${Object.keys(clients).map((k) => AGENTS[k as keyof typeof AGENTS].name).join(", ") || "none"}`,
  );
  // Which spelling each key was read under, so a misnamed secret is visible in the log (names only, never values).
  const usedName = (a: string, b: string) => (process.env[a]?.trim() ? a : process.env[b]?.trim() ? b : null);
  const keyNames = [usedName("ANTHROPIC_API_KEY", "ANTHROPIC_API_KE"), usedName("ACP_PROVENANCE_SECRET", "ACP_PROVENCE_SECRET")].filter(Boolean);
  console.log(`Keys read from: ${keyNames.join(", ") || "none of the alternates"}`);
  // Say why an app is refused (the reason names settings, never their values), so the owner can fix the right one.
  for (const [k, v] of Object.entries(cfg.githubApps)) if (v && "error" in v) console.log(`GitHub app ${k}: ${v.error}`);
  // ARN-214: what each app's installation actually holds, so a grant beyond what the engine uses is visible.
  for (const [k, v] of Object.entries(cfg.githubApps)) {
    if (!v || "error" in v) continue;
    const agent = k as keyof typeof cfg.githubApps;
    try {
      await tokens.tokenFor(agent);
      console.log(tokens.permissionReport(agent) ?? `GitHub app ${k}: permissions not read`);
    } catch (e) {
      console.log(`GitHub app ${k}: permissions not read (${(e as Error).message})`);
    }
  }

  const once = async () => {
    const r = await tick(deps);
    if (store instanceof DryRunStore && store.log.length) {
      console.log("Dry-run writes:\n" + store.log.splice(0).map((l) => `  ${l}`).join("\n"));
    }
    return r;
  };

  if (cmd === "status" || cmd === "tick") {
    const r = await once();
    console.log(JSON.stringify(r, null, 2));
    // Back-to-back runs (src/chain.ts): tell the workflow whether to start the next run now. Live runs only.
    if (cmd === "tick" && process.env["GITHUB_OUTPUT"]) {
      const chain = chainFrom(process.env["ACP_CHAIN"]);
      const more = await shouldChain({ dryRun: cfg.dryRun, halt, report: r, chain });
      appendFileSync(process.env["GITHUB_OUTPUT"], `more=${more}\nnext_chain=${chain + 1}\n`);
      console.log(more ? `Work moved forward; starting run ${chain + 1} of a chain of at most 12 next.` : "No next run: nothing moved forward this run.");
    }
    return;
  }
  if (cmd === "run") {
    let stop = false;
    process.on("SIGINT", () => (stop = true));
    process.on("SIGTERM", () => (stop = true));
    while (!stop) {
      try {
        await once();
      } catch (e) {
        console.error(`tick failed: ${(e as Error).message}`);
      }
      for (let s = 0; s < cfg.pollSeconds && !stop; s++) await new Promise((r) => setTimeout(r, 1000));
    }
    return;
  }
  throw new Error(`Unknown command "${cmd}". Use status, tick or run.`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
