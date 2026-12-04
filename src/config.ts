// Runtime configuration. Every value comes from the environment; nothing secret lives in the repo.
import { appSettingFor, type AppSetting } from "./identity.ts";
import { provenanceSecret } from "./provenance.ts";

export type AgentKey = "claude" | "chatgpt" | "gemini" | "perplexity";

export interface Config {
  /** Kill switch. When false the engine reads state and reports, but never calls a model or writes anywhere. */
  active: boolean;
  /** When true, every write (Linear, GitHub) is logged instead of performed. Default true. */
  dryRun: boolean;
  /**
   * ARN-172: count a call at the provider's reported cost instead of its worst case. Off by default. It never raises
   * the cap; it changes how spend under the cap is counted. Set only by the owner, as ACP_SETTLE_ACTUAL_USAGE.
   */
  settleActualUsage: boolean;
  /** Hard monthly cap in USD across all paid model calls. 0 = free tiers only. */
  monthlyBudgetUsd: number;
  /** Default lead AI when a command title doesn't name one. A suspended lead is accepted here (so a disabled engine
   *  still starts and reports) but never runs: see SUSPENDED_AGENTS. */
  defaultLead: AgentKey;
  linearTeamKey: string;
  pollSeconds: number;
  /** Max model turns a worker may take on one task before it must stop and report. */
  maxStepsPerTask: number;
  /** Goal caps (src/goals.ts): most steps one [Goal] issue may ever create, and most engine runs it may use. */
  goalMaxTasks: number;
  goalMaxRuns: number;
  /** ARN-232: the engine merges City pull requests after Inspector PASS. Can only be switched off (ACP_CITY_SELF_MERGE=false). */
  citySelfMerge: boolean;
  objectiveMaxGoals: number;
  /** Allow agents to open pull requests (never merge). */
  allowPullRequests: boolean;
  ledgerPath: string;
  /** ACP_LEDGER_RESET=YYYY-MM: owner acknowledges that a lost ledger may restart at $0 for that month only. */
  ledgerResetMonth: string | undefined;
  /** ACP_PROVENANCE_SECRET (32+ characters): signs the engine's claims and results so a typed marker can't pass for
   *  one (src/provenance.ts). Unset = unsigned, and the engine refuses to run live. */
  provenanceSecret: string | undefined;
  keys: {
    linear?: string;
    github?: string;
    firecrawl?: string;
    vercel?: string;
    openai?: string;
    anthropic?: string;
    gemini?: string;
    perplexity?: string;
  };
  models: Record<AgentKey, string>;
  /** Each AI's own GitHub App (src/identity.ts). Missing = that AI uses the shared GITHUB_TOKEN. */
  githubApps: Partial<Record<AgentKey, AppSetting>>;
  /** Repos agents may touch, as owner/name. Empty = GitHub tools disabled. */
  githubRepos: string[];
}

function bool(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined || v.trim() === "") return dflt;
  return ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());
}

function num(v: string | undefined, dflt: number): number {
  if (v === undefined || v.trim() === "") return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid number in environment: ${v}`);
  return n;
}

/** Cheap defaults for one goal: at most 6 steps and 10 engine runs (each run is one step attempt or one planning call). */
export const GOAL_DEFAULTS = Object.freeze({ tasks: 6, runs: 10 });
/** Hard ceilings in code: a variable set higher is cut back to these, so a typo can't let one goal fan out. */
export const GOAL_CEILINGS = Object.freeze({ tasks: 25, runs: 50 });
/** Goals one [Objective] may start (src/objectives.ts): ACP_OBJECTIVE_MAX_GOALS, default 3, never above the ceiling. */
export const OBJECTIVE_DEFAULT_GOALS = 3;
export const OBJECTIVE_CEILING_GOALS = 20;

function capped(n: number, ceiling: number): number {
  return Math.min(Math.floor(n), ceiling);
}

const AGENT_KEYS: AgentKey[] = ["claude", "chatgpt", "gemini", "perplexity"];

export function isAgentKey(v: string): v is AgentKey {
  return (AGENT_KEYS as string[]).includes(v);
}

/**
 * Owner suspension (ARN-43 decision of 2026-10-09; enforced by ARN-115). A suspended agent never gets a runnable
 * client, never leads or works a task, and is never a fallback, whatever ACP_DEFAULT_LEAD, the intake allowlist or
 * its API key say. Historical tasks that name it are still recognised and displayed. Restoring an agent needs a dated
 * written owner decision in Linear and a reviewed change here (and to SUSPENDED_LEADS in api/intake.js).
 */
export const SUSPENDED_AGENTS: readonly AgentKey[] = Object.freeze(["gemini"] as AgentKey[]);

export function isSuspended(key: AgentKey): boolean {
  return SUSPENDED_AGENTS.includes(key);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const lead = (env["ACP_DEFAULT_LEAD"] ?? "claude").toLowerCase();
  if (!isAgentKey(lead)) throw new Error(`ACP_DEFAULT_LEAD must be one of ${AGENT_KEYS.join(", ")}`);
  const opt = (k: string) => {
    const v = env[k]?.trim();
    return v ? v : undefined;
  };
  return {
    active: bool(env["ACP_ACTIVE"], false),
    dryRun: bool(env["ACP_DRY_RUN"], true),
    monthlyBudgetUsd: num(env["ACP_MONTHLY_BUDGET_USD"], 0),
    settleActualUsage: bool(env["ACP_SETTLE_ACTUAL_USAGE"], false),
    defaultLead: lead,
    linearTeamKey: env["ACP_LINEAR_TEAM_KEY"] ?? "ARN",
    pollSeconds: num(env["ACP_POLL_SECONDS"], 120),
    maxStepsPerTask: num(env["ACP_MAX_STEPS"], 6),
    goalMaxTasks: capped(num(env["ACP_GOAL_MAX_TASKS"], GOAL_DEFAULTS.tasks), GOAL_CEILINGS.tasks),
    goalMaxRuns: capped(num(env["ACP_GOAL_MAX_RUNS"], GOAL_DEFAULTS.runs), GOAL_CEILINGS.runs),
    objectiveMaxGoals: capped(num(env["ACP_OBJECTIVE_MAX_GOALS"], OBJECTIVE_DEFAULT_GOALS), OBJECTIVE_CEILING_GOALS),
    allowPullRequests: bool(env["ACP_ALLOW_PULL_REQUESTS"], false),
    citySelfMerge: bool(env["ACP_CITY_SELF_MERGE"], true),
    ledgerPath: env["ACP_LEDGER_PATH"] ?? ".acp/ledger.json",
    ledgerResetMonth: opt("ACP_LEDGER_RESET"),
    provenanceSecret: provenanceSecret(env["ACP_PROVENANCE_SECRET"] || env["ACP_PROVENCE_SECRET"]),
    keys: {
      linear: opt("LINEAR_API_KEY"),
      github: opt("GITHUB_TOKEN"),
      firecrawl: opt("FIRECRAWL_API_KEY"),
      vercel: opt("VERCEL_API_KEY"),
      openai: opt("OPENAI_API_KEY"),
      // ANTHROPIC_API_KE: the owner's secret name (missing the final Y), accepted so he needn't re-paste the key.
      anthropic: opt("ANTHROPIC_API_KEY") ?? opt("ANTHROPIC_API_KE"),
      gemini: opt("GEMINI_API_KEY"),
      perplexity: opt("PERPLEXITY_API_KEY"),
    },
    // Model ids are configurable because providers rename them often. Verify against each provider's docs.
    models: {
      claude: env["ACP_MODEL_CLAUDE"] ?? "claude-sonnet-5-5",
      chatgpt: env["ACP_MODEL_CHATGPT"] ?? "gpt-5-mini",
      gemini: env["ACP_MODEL_GEMINI"] ?? "gemini-2.5-flash",
      perplexity: env["ACP_MODEL_PERPLEXITY"] ?? "sonar",
    },
    githubApps: Object.fromEntries(AGENT_KEYS.map((k) => [k, appSettingFor(env, k)]).filter(([, v]) => v !== undefined)),
    githubRepos: (env["ACP_GITHUB_REPOS"] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}
