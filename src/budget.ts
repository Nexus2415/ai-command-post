import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentKey } from "./config.ts";

/**
 * USD per million tokens, plus any flat per-request fee. Free-tier entries cost 0 but are still metered.
 * List prices for the default models, checked 2026-10-20 (re-check before raising the budget above $0):
 * claude-sonnet-5-5 $2/$10 (Anthropic model table); gpt-5-mini $0.25/$2 (OpenAI standard tier, per public
 * price trackers); sonar $1/$1 plus a search fee of $5-$12 per 1,000 requests by context size, metered here at the
 * highest ($0.012) so the cap check stays worst-case; gemini-2.5-flash on Google's free tier.
 */
export interface Rate {
  inputPerM: number;
  outputPerM: number;
  /** Flat USD charged per request on top of tokens (Perplexity's search fee). */
  perRequestUsd?: number;
  /** True when the provider offers a no-cost tier for this model that the engine may use at a $0 cap. */
  freeTier: boolean;
}

export const DEFAULT_RATES: Record<AgentKey, Rate> = {
  claude: { inputPerM: 2, outputPerM: 10, freeTier: false },
  chatgpt: { inputPerM: 0.25, outputPerM: 2, freeTier: false },
  gemini: { inputPerM: 0, outputPerM: 0, freeTier: true },
  perplexity: { inputPerM: 1, outputPerM: 1, perRequestUsd: 0.012, freeTier: false },
};

export interface LedgerEntry {
  at: string;
  agent: AgentKey;
  issue: string;
  inputTokens: number;
  outputTokens: number;
  usd: number;
  /** The squadron agent (src/roster.ts) the call was made for, when there was one. */
  member?: string;
}

export interface LedgerState {
  month: string;
  entries: LedgerEntry[];
}

/** Title of the Linear project document that keeps a durable copy of the ledger next to the Actions cache. */
export const LEDGER_TITLE = "AI Command Post: spend ledger";

export function ledgerContent(state: LedgerState): string {
  const usd = state.entries.reduce((s, e) => s + e.usd, 0);
  return [
    "Written by the AI Command Post engine. Don't edit it: spend recorded here counts against the monthly cap.",
    "",
    `- Month: ${state.month}, spent $${usd.toFixed(4)} over ${state.entries.length} calls`,
    "",
    "```json",
    JSON.stringify(state),
    "```",
  ].join("\n");
}

/** The JSON value in a ledger document, or `undefined` when there is no parseable block. */
export function ledgerFromContent(content: string): unknown {
  const m = /```json\n([^\n]*)\n```/.exec(content);
  if (!m) return undefined;
  try {
    return JSON.parse(m[1]!);
  } catch {
    return undefined;
  }
}

export function monthKey(d = new Date()): string {
  return d.toISOString().slice(0, 7);
}

export function costUsd(rate: Rate, inputTokens: number, outputTokens: number): number {
  return (inputTokens * rate.inputPerM + outputTokens * rate.outputPerM) / 1_000_000 + (rate.perRequestUsd ?? 0);
}

export class Budget {
  private state: LedgerState;
  private readonly path: string | null;
  readonly capUsd: number;
  readonly rates: Record<AgentKey, Rate>;

  /** Why the stored month-to-date spend can't be trusted, or null when it can. Paid calls are refused while set. */
  readonly ledgerProblem: string | null;

  /**
   * `resetMonth` (ACP_LEDGER_RESET) is the owner's acknowledgement, for that month only, that a missing or unreadable
   * ledger may restart at $0. Without it a lost ledger is not silently reset while paid calls are possible (ARN-83 F5).
   *
   * `remote` is the durable copy kept in Linear: `null` when none exists yet, `"unreadable"` when it couldn't be read,
   * omitted when no durable copy is in use. Both copies are merged, so spend is lost only if both lose it.
   */
  constructor(opts: {
    capUsd: number;
    path?: string | null;
    rates?: Record<AgentKey, Rate>;
    now?: Date;
    resetMonth?: string;
    remote?: unknown;
  }) {
    this.capUsd = opts.capUsd;
    this.path = opts.path ?? null;
    this.rates = { ...(opts.rates ?? DEFAULT_RATES) };
    const month = monthKey(opts.now);
    let loaded: LedgerState | null = null;
    let problem: string | null = null;
    if (this.path) {
      let raw: string | null = null;
      try {
        raw = readFileSync(this.path, "utf8");
      } catch {
        problem = "the spend ledger is missing";
      }
      if (raw !== null) {
        try {
          const v: unknown = JSON.parse(raw);
          loaded = validLedger(v) ? v : null;
        } catch {
          loaded = null;
        }
        if (!loaded) problem = "the spend ledger is unreadable";
        else if (loaded.month > month) problem = `the spend ledger is dated ${loaded.month}, after ${month}`;
      }
    }
    if (opts.remote !== undefined && opts.remote !== null) {
      const remote = opts.remote !== "unreadable" && validLedger(opts.remote) ? opts.remote : null;
      if (!remote) problem ??= "the Linear spend ledger couldn't be read";
      else if (remote.month > month) problem ??= `the Linear spend ledger is dated ${remote.month}, after ${month}`;
      else {
        // The cache was evicted but the durable copy survived: that is the record, not a loss.
        if (problem === "the spend ledger is missing") problem = null;
        loaded = mergeLedgers(loaded, remote);
      }
    }
    // Nothing paid can run at a $0 cap, so a fresh ledger is safe there; otherwise only the owner's reset for this month.
    if (problem && (this.capUsd <= 0 || opts.resetMonth === month)) problem = null;
    this.ledgerProblem = problem;
    this.state = !problem && loaded && loaded.month === month ? loaded : { month, entries: [] };
    // Keep a trusted ledger on disk every run so a later cap increase starts from a real record.
    if (!problem) this.persist();
  }

  spentUsd(): number {
    return this.state.entries.reduce((s, e) => s + e.usd, 0);
  }

  remainingUsd(): number {
    return Math.max(0, this.capUsd - this.spentUsd());
  }

  /**
   * Decide whether a call may run. A call is allowed when it is free, or when its
   * worst-case cost (all max output tokens used) still fits under the cap.
   */
  check(agent: AgentKey, estInputTokens: number, maxOutputTokens: number): { ok: true } | { ok: false; reason: string } {
    const rate = this.rates[agent];
    if (rate.freeTier) return { ok: true };
    const worst = costUsd(rate, estInputTokens, maxOutputTokens);
    if (this.capUsd <= 0) {
      return { ok: false, reason: `${agent} has no free tier and the monthly cap is $0` };
    }
    if (this.ledgerProblem) {
      return {
        ok: false,
        reason: `${agent} has no free tier and ${this.ledgerProblem}, so this month's spend can't be proven; set ACP_LEDGER_RESET=${this.state.month} to restart it at $0`,
      };
    }
    if (this.spentUsd() + worst > this.capUsd) {
      return {
        ok: false,
        reason: `${agent} call could cost up to $${worst.toFixed(4)}; only $${this.remainingUsd().toFixed(4)} left of $${this.capUsd.toFixed(2)}`,
      };
    }
    return { ok: true };
  }

  /** This month's spend on calls made for one squadron agent. */
  memberSpentUsd(member: string): number {
    return this.state.entries.reduce((s, e) => s + (e.member === member ? e.usd : 0), 0);
  }

  /**
   * The overall check, then the squadron agent's own monthly cap: a call runs only when its worst case fits under both.
   * Free-tier models are still free; a $0 member cap refuses every paid call for that member.
   */
  checkMember(member: string, memberCapUsd: number, agent: AgentKey, estInputTokens: number, maxOutputTokens: number, reserveUsd = 0): { ok: true } | { ok: false; reason: string } {
    const overall = this.check(agent, estInputTokens, maxOutputTokens);
    if (!overall.ok) return overall;
    const rate = this.rates[agent];
    if (rate.freeTier) return { ok: true };
    const worst = costUsd(rate, estInputTokens, maxOutputTokens);
    const spent = this.memberSpentUsd(member);
    // Before a task starts, also demand a whole task's reserve, so the agent can't run out partway through.
    if (reserveUsd > worst && spent + reserveUsd > memberCapUsd) {
      return { ok: false, reason: `${member} has $${Math.max(0, memberCapUsd - spent).toFixed(4)} left of its $${memberCapUsd.toFixed(2)} monthly cap, less than the $${reserveUsd.toFixed(2)} a task needs to finish; it waits rather than stop partway` };
    }
    if (spent + worst > memberCapUsd) {
      return { ok: false, reason: `${member}'s call could cost up to $${worst.toFixed(4)}; it has $${Math.max(0, memberCapUsd - spent).toFixed(4)} left of its $${memberCapUsd.toFixed(2)} monthly cap` };
    }
    return { ok: true };
  }

  record(entry: Omit<LedgerEntry, "usd" | "at">): LedgerEntry {
    const full: LedgerEntry = {
      ...entry,
      at: new Date().toISOString(),
      usd: costUsd(this.rates[entry.agent], entry.inputTokens, entry.outputTokens),
    };
    this.state.entries.push(full);
    this.persist();
    return full;
  }

  /** A copy of this month's ledger, for the durable store. */
  snapshot(): LedgerState {
    return structuredClone(this.state);
  }

  summary(): { month: string; spentUsd: number; capUsd: number; calls: number; ledgerProblem: string | null } {
    return { month: this.state.month, spentUsd: this.spentUsd(), capUsd: this.capUsd, calls: this.state.entries.length, ledgerProblem: this.ledgerProblem };
  }

  private persist(): void {
    // An untrusted ledger is never overwritten: a fresh file would be trusted on the next run.
    if (!this.path || this.ledgerProblem) return;
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(this.state, null, 2));
  }
}

/** Union of two ledgers: the later month wins; within one month every distinct entry is kept once. */
function mergeLedgers(a: LedgerState | null, b: LedgerState): LedgerState {
  if (!a || a.month < b.month) return b;
  if (a.month > b.month) return a;
  const seen = new Map<string, LedgerEntry>();
  for (const e of [...a.entries, ...b.entries]) seen.set(`${e.at}|${e.agent}|${e.issue}|${e.usd}`, e);
  return { month: a.month, entries: [...seen.values()].sort((x, y) => String(x.at).localeCompare(String(y.at))) };
}

function validLedger(v: unknown): v is LedgerState {
  if (!v || typeof v !== "object") return false;
  const l = v as Record<string, unknown>;
  return typeof l["month"] === "string" && /^\d{4}-\d{2}$/.test(l["month"]) && Array.isArray(l["entries"]) &&
    l["entries"].every((e: unknown) => {
      const x = e as Record<string, unknown> | null;
      return !!x && typeof x["usd"] === "number" && Number.isFinite(x["usd"]) && x["usd"] >= 0;
    });
}

/** Rough token estimate (≈4 chars/token) used only for the pre-call budget check. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
