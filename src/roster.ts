// The squadron roster (Arnexyia City plan v2, step 3): the AI agents the platform has, as records checked in code.
//
// The owner's structure is a military squadron with four sections. Each agent belongs to one section, has one role,
// runs on one of the connected AI models (src/agents.ts), may use only a SUBSET of that model's tools, and has its own
// monthly spending cap. An agent is a record, not a new paid service: every agent runs on the same engine.
//
// Creating an agent = adding a record here in a pull request. This file is protected (src/tools.ts), so no AI can
// add, widen or re-cap an agent by itself: Leadership may PROPOSE one in a draft PR, and it exists only once the owner
// merges it. validateRoster() runs in the tests, so a record that breaks the rules can never pass CI.
//
// Not wired into the engine yet: the next change routes "[<agent name>] ..." tasks to these records and enforces
// each agent's tool list and cap.
import { AGENTS } from "./agents.ts";
import { isAgentKey, type AgentKey } from "./config.ts";

export const SECTIONS = {
  leadership: {
    name: "Leadership",
    purpose: "The Super Brain: understands the owner's objectives, plans them, assigns work, reviews results, manages dependencies and escalates decisions to the owner.",
    covers: ["Central Command"],
  },
  production: {
    name: "Production",
    purpose: "Makes the deliverables: documents, proposals, reports, marketing material and other real, retrievable outputs.",
    covers: ["Creative Studio", "Commercial Headquarters (drafts only; nothing is sent without the owner)"],
  },
  material: {
    name: "Material",
    purpose: "Supplies the squadron: money, research, records and knowledge.",
    covers: ["Finance Headquarters", "Intelligence Agency", "Records and Knowledge Center", "Business Incubator (research and qualification)"],
  },
  systems: {
    name: "Systems",
    purpose: "Keeps the machinery running and honest: engineering, testing, security, compliance checks and operations.",
    covers: ["Engineering Center", "Quality Assurance", "Security Operations", "Legal and Compliance (research only)", "Operations Center"],
  },
} as const;
export type SectionKey = keyof typeof SECTIONS;

export interface RosterAgent {
  /** Stable lowercase id, used in records and telemetry. */
  id: string;
  /** Display name, also the title prefix that will route a task to it: "[Engineer] Fix the page". */
  name: string;
  section: SectionKey;
  role: string;
  /** The connected AI model this agent runs on. */
  runsOn: AgentKey;
  /** Tools it may use: always a subset of its model's tools. The policy layer still checks every call. */
  tools: readonly string[];
  /** Its own monthly spending cap in USD, inside the engine's overall budget. */
  monthlyCapUsd: number;
}

/** The founding squadron: six agents, all on Claude (the only AI the owner has switched on), $50 of caps in all, matching ACP_MONTHLY_BUDGET_USD=50 (raised 2026-11-30). */
export const ROSTER: readonly RosterAgent[] = Object.freeze([
  {
    id: "commander", name: "Commander", section: "leadership", runsOn: "claude", monthlyCapUsd: 8,
    role: "Turns the owner's objectives into plans, assigns steps to the right agents, reviews results and escalates anything that needs the owner's approval.",
    tools: ["linear.comment"],
  },
  {
    id: "engineer", name: "Engineer", section: "systems", runsOn: "claude", monthlyCapUsd: 20,
    role: "Builds and maintains the platform's code as small draft pull requests with passing checks.",
    tools: ["github.read_file", "github.read_files", "github.list_tree", "github.search_issues", "github.open_pull_request", "github.update_pull_request", "github.pr_diff", "github.pr_checks", "linear.comment"],
  },
  {
    id: "inspector", name: "Inspector", section: "systems", runsOn: "claude", monthlyCapUsd: 12,
    role: "Independently checks other agents' work: reads the code and test results, and reports what is wrong. Never writes code.",
    tools: ["github.read_file", "github.read_files", "github.list_tree", "github.pr_diff", "github.pr_checks", "vercel.list_deployments", "vercel.deployment_status", "linear.comment"],
  },
  {
    id: "writer", name: "Writer", section: "production", runsOn: "claude", monthlyCapUsd: 2,
    role: "Writes documents, proposals and reports as real Word files attached to the task.",
    tools: ["document.create", "firecrawl.scrape", "linear.comment"],
  },
  {
    id: "researcher", name: "Researcher", section: "material", runsOn: "claude", monthlyCapUsd: 4,
    role: "Finds and researches markets, competitors and opportunities on the public web (search, then read the pages), with sources.",
    tools: ["firecrawl.search", "firecrawl.scrape", "linear.comment"],
  },
  {
    id: "quartermaster", name: "Quartermaster", section: "material", runsOn: "claude", monthlyCapUsd: 4,
    role: "Keeps the books: reports spend against caps and keeps records of what was produced and where it lives.",
    tools: ["vercel.list_deployments", "vercel.deployment_status", "linear.comment"],
  },
]);

/**
 * What a squadron agent must have left of its own cap before it STARTS a task, so it never runs dry partway through.
 * Real Inspector reviews cost $0.65 to $1.30 (ARN-184, ARN-187; the second stopped mid-run with $0.07 left).
 */
export const TASK_RESERVE_USD = 1.5;

const ID = /^[a-z][a-z0-9-]{1,30}$/;
const NAME = /^[A-Z][A-Za-z0-9 ]{1,30}$/;

/** Every rule a roster must meet. Empty = valid. `budgetUsd` is the engine's overall monthly cap. */
export function rosterProblems(roster: readonly RosterAgent[], budgetUsd: number): string[] {
  const out: string[] = [];
  const ids = new Set<string>(), names = new Set<string>();
  let total = 0;
  for (const a of roster) {
    const who = a?.name ?? a?.id ?? "?";
    if (!ID.test(a.id)) out.push(`${who}: id must be lowercase letters, digits or dashes`);
    if (!NAME.test(a.name)) out.push(`${who}: name must start with a capital and use letters, digits or spaces`);
    if (ids.has(a.id)) out.push(`${who}: duplicate id`);
    if (names.has(a.name.toLowerCase())) out.push(`${who}: duplicate name`);
    ids.add(a.id); names.add(a.name.toLowerCase());
    if (!(a.section in SECTIONS)) out.push(`${who}: unknown section`);
    if (!isAgentKey(a.runsOn)) { out.push(`${who}: runs on an unknown model`); continue; }
    // A roster name that also names a model would make "[Name] task" ambiguous, so it is refused.
    if (Object.values(AGENTS).some((m) => m.match.test(a.name))) out.push(`${who}: name clashes with a model's name`);
    const allowed = new Set(AGENTS[a.runsOn].tools);
    for (const t of a.tools) if (!allowed.has(t)) out.push(`${who}: tool ${t} is not one ${AGENTS[a.runsOn].name} has`);
    if (!a.tools.length) out.push(`${who}: needs at least one tool`);
    if (!a.role || a.role.length > 300) out.push(`${who}: role must be 1-300 characters`);
    if (!Number.isFinite(a.monthlyCapUsd) || a.monthlyCapUsd < 0) out.push(`${who}: cap must be zero or more`);
    if (a.monthlyCapUsd > 0 && a.monthlyCapUsd < TASK_RESERVE_USD) out.push(`${who}: a cap under $${TASK_RESERVE_USD} can never start a task`);
    total += Number.isFinite(a.monthlyCapUsd) ? a.monthlyCapUsd : 0;
  }
  if (total > budgetUsd + 1e-9) out.push(`caps add up to $${total}, more than the $${budgetUsd} monthly budget`);
  for (const s of Object.keys(SECTIONS)) if (!roster.some((a) => a.section === s)) out.push(`section ${s} has no agent`);
  return out;
}

/** The roster agent a task title names with its bracket prefix ("[Engineer] ..."), or null. Exact name, any case. */
export function rosterAgentFor(title: string, roster: readonly RosterAgent[] = ROSTER): RosterAgent | null {
  const prefix = /^\s*\[([^\]]+)\]/.exec(title)?.[1]?.trim().toLowerCase();
  return prefix ? roster.find((a) => a.name.toLowerCase() === prefix) ?? null : null;
}

/** The roster grouped by section, in squadron order, for pages and reports. */
export function bySection(roster: readonly RosterAgent[] = ROSTER): { key: SectionKey; name: string; purpose: string; agents: RosterAgent[] }[] {
  return (Object.keys(SECTIONS) as SectionKey[]).map((key) => ({ key, name: SECTIONS[key].name, purpose: SECTIONS[key].purpose, agents: roster.filter((a) => a.section === key) }));
}
