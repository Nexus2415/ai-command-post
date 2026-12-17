import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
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
  /** USD per million input tokens read from the provider's prompt cache / written to it; full input price if unset. */
  cacheReadPerM?: number;
  cacheWritePerM?: number;
}

export const DEFAULT_RATES: Record<AgentKey, Rate> = {
  // Sonnet 5.5 (the default): cache reads $0.10 per million (0.05x input), 5-minute cache writes 1.25x (Anthropic pricing).
  claude: { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.1, cacheWritePerM: 2.5, freeTier: false },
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
  /** Identity of this reservation, so its settlement replaces it instead of adding a second entry (ARN-172). */
  id?: string;
  /** What the provider's own usage report prices this call at. Absent: no report (call failed, lost or unmetered). */
  reportedUsd?: number;
  /** The provider answered with a different model than the one priced, so its report can't lower the charge. */
  modelMismatch?: boolean;
  /**
   * ARN-12 A07: the provider answered but gave no usable reply (a fixed label such as "refusal"). With
   * `holdConfirmed` unset, the issue's hold comment was never confirmed written, so this entry is the durable hold.
   */
  declined?: string;
  holdConfirmed?: boolean;
}

/** The provider's own usage report for one call (src/providers.ts ReportedUsage). */
export interface UsageReport {
  requestedModel: string;
  reportedModel: string;
  totalInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}

/** USD for a provider usage report, cache reads and writes at their own prices. */
export function reportedCostUsd(rate: Rate, u: UsageReport): number {
  const read = u.cacheReadTokens ?? 0, write = u.cacheWriteTokens ?? 0;
  const plain = Math.max(0, u.totalInputTokens - read - write);
  return (plain * rate.inputPerM + read * (rate.cacheReadPerM ?? rate.inputPerM) + write * (rate.cacheWritePerM ?? rate.inputPerM) + u.outputTokens * rate.outputPerM) / 1_000_000 + (rate.perRequestUsd ?? 0);
}

export interface LedgerState {
  month: string;
  entries: LedgerEntry[];
  /**
   * ARN-12 A07: declined calls from earlier months whose hold comment was not confirmed when their month closed. The
   * monthly reset drops spent entries, but a hold only ends when its comment is confirmed and then deleted by the owner,
   * so these are carried forward. Once confirmed, an entry stays here marked `holdConfirmed`, so a stale copy of the
   * ledger can't bring the hold back in a merge. They are not spend and never count against the cap.
   */
  held?: LedgerEntry[];
}

const unconfirmed = (e: LedgerEntry) => typeof e.declined === "string" && !e.holdConfirmed;
const entryKey = (e: LedgerEntry) => (typeof e.id === "string" && e.id ? `id:${e.id}` : `${e.at}|${e.agent}|${e.issue}|${e.usd}`);

/**
 * Carried holds of a ledger, confirmed ones included as evidence, plus the declined entries of its own month when that
 * month is over.
 */
function carriedHolds(l: LedgerState | null, closing: boolean): LedgerEntry[] {
  if (!l) return [];
  return [...(l.held ?? []), ...(closing ? l.entries : [])].filter((e) => typeof e.declined === "string").map((e) => ({ ...e, usd: 0 }));
}

/** Holds from several sources once each; any copy marked confirmed ends the hold, and the confirmation is kept. */
function unionHolds(lists: LedgerEntry[][], current: LedgerEntry[]): LedgerEntry[] {
  const confirmed = new Set([...lists.flat(), ...current].filter((e) => e.holdConfirmed).map(entryKey));
  const inMonth = new Set(current.map(entryKey));
  const out = new Map<string, LedgerEntry>();
  for (const e of lists.flat()) {
    const k = entryKey(e);
    if (inMonth.has(k) || out.has(k)) continue;
    out.set(k, confirmed.has(k) ? { ...e, holdConfirmed: true } : e);
  }
  return [...out.values()];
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
   * ARN-172. Off (the default): every call counts at its worst case, as before, and the provider's report is only
   * recorded beside it. On (ACP_SETTLE_ACTUAL_USAGE=true, the owner's setting): a call that the provider reported,
   * for the model it was priced as, counts at the reported cost. Either way a report ABOVE the reservation is counted
   * in full, and the cap (capUsd, from the owner's ACP_MONTHLY_BUDGET_USD) is never changed here.
   */
  readonly settleActual: boolean;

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
    settleActual?: boolean;
  }) {
    this.capUsd = opts.capUsd;
    this.settleActual = opts.settleActual === true;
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
    // A month reset (or an untrusted ledger) still keeps unconfirmed declined holds: they cost nothing and only the
    // owner ends them (Codex review of #228).
    const held = unionHolds([carriedHolds(loaded, !!loaded && this.state !== loaded)], this.state.entries);
    if (held.length) this.state.held = held;
    else delete this.state.held;
    // With settlement on, calls recorded before it was switched on (or by a run that didn't pass the setting) count at
    // their reported cost too, so one month isn't half estimate, half real. Same rule as settle(): only a report for
    // the priced model, and never an unreported call. The cap itself is untouched.
    if (this.settleActual) {
      for (const e of this.state.entries) if (e.reportedUsd !== undefined && !e.modelMismatch) e.usd = e.reportedUsd;
    }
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

  record(entry: Omit<LedgerEntry, "usd" | "at" | "id" | "reportedUsd" | "modelMismatch">): LedgerEntry {
    const full: LedgerEntry = {
      ...entry,
      id: randomUUID(),
      at: new Date().toISOString(),
      usd: costUsd(this.rates[entry.agent], entry.inputTokens, entry.outputTokens),
    };
    this.state.entries.push(full);
    this.persist();
    return full;
  }

  /**
   * Settle a reservation against the provider's usage report. Settles once; an unknown id or a second report changes
   * nothing. Never lowers a charge unless the owner turned settlement on and the report is for the priced model.
   */
  /** ARN-12 A07: records on the call's own entry that it gave no usable reply, and whether its hold comment was saved. */
  markDeclined(id: string, label: string, holdConfirmed: boolean): void {
    const e = this.state.entries.find((x) => x.id === id);
    const h = this.state.held?.find((x) => x.id === id);
    if (!e && !h) return;
    if (e) {
      e.declined = label;
      if (holdConfirmed) e.holdConfirmed = true;
      else delete e.holdConfirmed;
    }
    // A carried hold stays recorded once confirmed: the comment is now the hold, and the mark outlives stale copies.
    if (h && holdConfirmed) h.holdConfirmed = true;
    this.persist();
  }

  /** ARN-12 A07: declined calls on an issue whose hold comment was never confirmed, this month's and carried ones. */
  unconfirmedDeclined(issue: string): LedgerEntry[] {
    return [...this.state.entries, ...(this.state.held ?? [])].filter((e) => e.issue === issue && unconfirmed(e));
  }

  settle(id: string, u: UsageReport): LedgerEntry | null {
    const e = this.state.entries.find((x) => x.id === id);
    if (!e || e.reportedUsd !== undefined) return null;
    const reported = reportedCostUsd(this.rates[e.agent], u);
    if (!Number.isFinite(reported) || reported < 0) return null;
    // A dated model id ("claude-x-20261101") reports for the alias it was asked as; anything else is another model.
    const mismatch = !(u.reportedModel === u.requestedModel || u.reportedModel.startsWith(`${u.requestedModel}-`));
    e.reportedUsd = reported;
    if (mismatch) e.modelMismatch = true;
    e.usd = this.settleActual && !mismatch ? reported : Math.max(e.usd, reported);
    this.persist();
    return { ...e };
  }

  /** A copy of this month's ledger, for the durable store. */
  snapshot(): LedgerState {
    return structuredClone(this.state);
  }

  summary(): { month: string; spentUsd: number; capUsd: number; calls: number; ledgerProblem: string | null; reportedUsd: number; unreportedCalls: number; settleActual: boolean } {
    const reported = this.state.entries.filter((e) => e.reportedUsd !== undefined);
    return {
      month: this.state.month, spentUsd: this.spentUsd(), capUsd: this.capUsd, calls: this.state.entries.length, ledgerProblem: this.ledgerProblem,
      reportedUsd: reported.reduce((n, e) => n + e.reportedUsd!, 0), unreportedCalls: this.state.entries.length - reported.length, settleActual: this.settleActual,
    };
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
  const merged = mergeMonth(a, b);
  // Unconfirmed holds survive whichever month wins, from both copies (ARN-12 A07).
  const held = unionHolds([carriedHolds(a, !!a && a.month < merged.month), carriedHolds(b, b.month < merged.month)], merged.entries);
  return held.length ? { ...merged, held } : merged;
}

function mergeMonth(a: LedgerState | null, b: LedgerState): LedgerState {
  if (a && a.month > b.month) return { month: a.month, entries: a.entries };
  if (!a || a.month < b.month) a = { month: b.month, entries: [] };
  const seen = new Map<string, LedgerEntry>();
  // A settled copy of a reservation (same id) wins over the unsettled one, so a call is never counted twice.
  for (const e of [...a.entries, ...b.entries]) {
    const key = typeof e.id === "string" && e.id ? `id:${e.id}` : `${e.at}|${e.agent}|${e.issue}|${e.usd}`;
    const prev = seen.get(key);
    if (!prev || (prev.reportedUsd === undefined && e.reportedUsd !== undefined)) seen.set(key, e);
    // A declined mark is never lost in a merge, and a confirmed hold comment stays confirmed (ARN-12 A07).
    const kept = seen.get(key)!;
    const declined = kept.declined ?? prev?.declined ?? e.declined;
    if (declined !== undefined) seen.set(key, { ...kept, declined, ...(kept.holdConfirmed || prev?.holdConfirmed || e.holdConfirmed ? { holdConfirmed: true } : {}) });
  }
  return { month: a.month, entries: [...seen.values()].sort((x, y) => String(x.at).localeCompare(String(y.at))) };
}

function validLedger(v: unknown): v is LedgerState {
  if (!v || typeof v !== "object") return false;
  const l = v as Record<string, unknown>;
  const entryOk = (e: unknown) => {
    const x = e as Record<string, unknown> | null;
    return !!x && typeof x["usd"] === "number" && Number.isFinite(x["usd"]) && x["usd"] >= 0;
  };
  return typeof l["month"] === "string" && /^\d{4}-\d{2}$/.test(l["month"]) && Array.isArray(l["entries"]) &&
    l["entries"].every(entryOk) && (l["held"] === undefined || (Array.isArray(l["held"]) && l["held"].every(entryOk)));
}

/** Rough token estimate (≈4 chars/token) used only for the pre-call budget check. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Existing Linear ledger, checkpointed for the serialized production engine.
 * This is not a transactional multi-writer broker. Detect divergence, stop on uncertainty,
 * and never dispatch after a failed write or mismatched readback. */
export class LedgerCheckpoint {
  private expected: unknown;
  private problem: string | null = null;
  get failure(): string | null { return this.problem; }
  private readonly port: { read: () => Promise<unknown>; write: (content: string) => Promise<void> };
  constructor(port: { read: () => Promise<unknown>; write: (content: string) => Promise<void> }, initial: unknown) {
    this.port = port;
    this.expected = structuredClone(initial);
  }
  async save(state: LedgerState): Promise<void> {
    if (this.problem) throw new Error(this.problem);
    try {
      const before = await this.port.read();
      if (!isDeepStrictEqual(before, this.expected)) throw new Error("durable spend ledger changed since its last confirmed read");
      if (isDeepStrictEqual(before,state)) return;
      await this.port.write(ledgerContent(state));
      const after = await this.port.read();
      if (!isDeepStrictEqual(after,state)) throw new Error("durable spend ledger write could not be verified");
      this.expected = structuredClone(after);
    } catch (e) {
      this.problem = "Paid execution held: durable spend checkpoint failed (" + (e instanceof Error ? e.message : "unknown failure") + ")";
      throw new Error(this.problem);
    }
  }
}
