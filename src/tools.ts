import { createHash } from "node:crypto";
import { maySelfMerge, SELF_MERGE_REPO } from "./self-merge.ts";
import { decide, type PolicyContext } from "./policy.ts";
import type { DocumentCapability, DocumentReceipt } from "./document-deliverable.ts";

type Fetch = typeof fetch;

export interface ToolCall {
  tool: string;
  input: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  output: string;
}

/** Web searches one task may make: 10 searches = 20 Firecrawl credits at most (page reads are 1 credit each, bounded by ACP_MAX_STEPS). ARN-218 showed 5 was too few to cover 5 marketplaces. */
export const SEARCHES_PER_TASK = 10;

/**
 * ARN-283 (ARN-12 A09): what the engine itself saw a task read. Recorded by firecrawl.scrape, never by the model, so a
 * result can show which sources were actually opened, when, and exactly what text came back (its SHA-256).
 */
export interface ResearchReceipt {
  url: string;
  readAt: string;
  bytes: number;
  sha256: string;
  /** HTTP status the scraper reported for the page, when it gave one. */
  status: number | null;
}
const MAX_LISTED_SOURCES = 10;

export interface ToolEnv {
  githubToken?: string;
  /** This AI's own GitHub token (its GitHub App, src/identity.ts); used instead of githubToken when present. */
  githubAuth?: () => Promise<string | undefined>;
  firecrawlKey?: string;
  vercelToken?: string;
  dryRun: boolean;
  /** ARN-169: explicitly bound synthetic capability; no production default. */
  document?: DocumentCapability;
  documentReceipt?: DocumentReceipt;
  policy: PolicyContext;
  /** Posts a comment on the task being worked (linear.comment). */
  comment: (body: string) => Promise<void>;
  /** Called when a tool is refused for a red-tier reason, so the owner sees it. */
  requestApproval: (reason: string, call: ToolCall) => Promise<void>;
  /**
   * Pages firecrawl.scrape may fetch: links that appeared in the task or in an earlier tool result, matched exactly.
   * Unset = any https page. The engine always sets it (orchestrator `work`), so text in a page or issue can't make an
   * AI send what it has read to an address of the attacker's choosing (e.g. https://evil.example/?d=<file contents>).
   */
  allowedUrls?: Set<string>;
  /**
   * Web searches this task may still make (firecrawl.search). Unset = no limit. The engine sets SEARCHES_PER_TASK, so
   * a confused agent can't drain the Firecrawl credits (2 credits a search; the free plan has 1,000 a month).
   */
  searchesLeft?: number;
  /** ARN-283: pages this task actually read, in order. The engine sets a fresh list per task and attempt. */
  researchReceipts?: ResearchReceipt[];
  f?: Fetch;
  /**
   * acp/ branches this task opened in this run (ARN-149). github.update_pull_request writes only to these, so an AI
   * can fix its own PR but never push onto another AI's or a person's branch.
   */
  openedBranches?: Set<string>;
  /**
   * Links of real (not dry-run) pull requests this task opened in this run. A task that ends blocked with one of these
   * is left In Progress instead of Canceled, because Linear's GitHub link closes a canceled task's pull request.
   */
  openedPullRequests?: string[];
  /**
   * The Linear identifier of the task being worked (e.g. ARN-201). A pull request this task opens always names it in
   * its title, because that is how Linear's GitHub link ties the PR to the task and marks it Done when the owner merges.
   * Without it, a goal step held for its merge stayed In Progress after the merge and the goal stalled until a person
   * marked it Done by hand.
   */
  taskIdentifier?: string;
  /** Waits between check polls; tests pass a fake so nothing sleeps. */
  sleep?: (ms: number) => Promise<void>;
}

/** The pull request title, led by the task's identifier unless it already names it (so Linear links the PR to the task). */
export function prTitle(title: string, identifier: string | undefined): string {
  if (!identifier || !/^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/.test(identifier)) return title;
  if (new RegExp(`(^|[^A-Za-z0-9-])${identifier}(?![0-9])`, "i").test(title)) return title;
  return `${identifier}: ${title}`.slice(0, MAX_TITLE_CHARS);
}

/**
 * ARN-256: Linear's GitHub link ties a pull request to every issue its title, body, branch or commits name, and marks
 * them Done when it merges. A goal step's PR that named its goal ("ARN-236 step 1: ...") closed the whole goal with
 * two steps still undone, and the objective then counted it finished. So a PR names only its own task: any other
 * issue of the same team is written with a space ("ARN 236"), which people still read and Linear doesn't link.
 */
export function unlinkOthers(text: string, own: string | undefined): string {
  const m = own ? /^([A-Z][A-Z0-9]{0,9})-\d{1,7}$/.exec(own) : null;
  if (!m) return text;
  const re = new RegExp(`(^|[^A-Za-z0-9])(${m[1]})-(\\d{1,7})(?![0-9])`, "gi");
  return text.replace(re, (all, pre: string, team: string, n: string) => (`${team}-${n}`.toUpperCase() === own!.toUpperCase() ? all : `${pre}${team} ${n}`));
}

/** A branch that names another issue of the team would link that issue too, so it is refused before anything is written. */
function ownBranch(branch: string, own: string | undefined): string {
  if (unlinkOthers(branch, own) !== branch) throw new Error(`"branch" may name only your own task ${own}, not another issue: Linear would link it to this pull request and close it on merge`);
  return branch;
}

/** Every http(s) link in a text, trailing punctuation removed. */
export function urlsIn(text: string): string[] {
  return [...String(text ?? "").matchAll(/https?:\/\/[^\s<>"'()\[\]{}`]+/g)].map((m) => m[0].replace(/[.,;:!?*_]+$/, ""));
}

const MAX_OUTPUT = 12_000;
const MAX_FILES_PER_READ = 5;
const clip = (s: string) => (s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n…[truncated ${s.length - MAX_OUTPUT} chars]` : s);

function str(input: Record<string, unknown>, key: string): string {
  const v = input[key];
  if (typeof v !== "string" || !v.trim()) throw new Error(`Missing "${key}"`);
  return v.trim();
}

// ---------- pull request input validation (ARN-119, from the ARN-83 review finding F4) ----------

/** Agent branches live under acp/ so they can never be the default branch or a person's branch. */
const BRANCH_RE = /^acp\/[a-z0-9][a-z0-9._-]{0,62}$/;
export const MAX_PR_FILES = 20;
const MAX_PATH = 255;
const SEGMENT_RE = /^[A-Za-z0-9._@+-][A-Za-z0-9 ._@+-]*$/;
export const MAX_FILE_CHARS = 1_000_000;
export const MAX_TITLE_CHARS = 200;
export const MAX_BODY_CHARS = 20_000;
/**
 * Paths an agent may never write: CI and automation config (a PR can run workflows with repository secrets),
 * ownership and security policy, git internals, and environment/secret files.
 */
const PROTECTED: RegExp[] = [
  /^\.github(\/|$)/i,
  /^\.gitlab-ci\.yml$/i,
  /^\.circleci(\/|$)/i,
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)\.gitmodules$/i,
  /(^|\/)\.gitattributes$/i,
  /(^|\/)CODEOWNERS$/i,
  /(^|\/)\.env(rc)?(\.|$)/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)vercel\.json$/i,
  // Files that run on install, commit or deploy (dependency scripts, git hooks, local Vercel config).
  /(^|\/)package(-lock)?\.json$/i,
  /(^|\/)(npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/i,
  /(^|\/)\.husky(\/|$)/i,
  /(^|\/)\.vercel(\/|$)/i,
  // Instruction files that coding agents read as their rules: an agent PR must not rewrite its own (or another AI's) rules.
  // Rule files and rule/hook directories (Windsurf hooks.json can launch local commands).
  /(^|\/)(AGENTS|CLAUDE|GEMINI)(\.local)?\.md$/i,
  /(^|\/)\.(cursorrules|windsurfrules|clinerules|roorules|goosehints)(\/|$)/i,
  /(^|\/)\.(agents|claude|codex|cursor|cline|windsurf|devin|gemini|continue|roo|kiro|amazonq|junie)(\/|$)/i,
  /(^|\/)\.aider[^/]*$/i,
  // The guardrails themselves: an agent PR may never rewrite the code that limits agents (tiers, harm rules, budget,
  // Stop everything, claims, provenance, review check, the approval gate and this file), the database schema, or the
  // owner-facing safety docs. Text an AI read can't talk it into loosening them; a person changes these by hand.
  /^src\/(policy|tools|budget|cli|config|stop-switch|claims|provenance|review-check|identity|orchestrator|memory|goals|objectives|roster|chain|briefs|self-merge|watchdog|cortex-context|cortex-knowledge|cortex-city-seed)\.ts$/i,
  /^api\/_lib\/(workspace-rules|workspace-actions|workspace-memory|workspace-connectors|workspace-plugins|site-auth)\.js$/i,
  /^api\/workspace\.js$/i,
  /^db(\/|$)/i,
  /^docs\/(CODE-OF-CONDUCT|GOVERNANCE)\.md$/i,
];

/** A plain relative path: no empty, ".", ".." or dot/space-terminated segments (".." would climb out of the API path). */
function plainPath(v: unknown, what: string): string {
  if (typeof v !== "string" || !v || v.length > MAX_PATH) throw new Error(`${what} needs a path of 1-255 characters`);
  for (const seg of v.split("/")) {
    if (!seg || seg === "." || seg === ".." || !SEGMENT_RE.test(seg) || seg.endsWith(" ") || seg.endsWith(".")) {
      throw new Error(`${what} path "${v}" is not a plain relative repository path`);
    }
  }
  return v;
}

export function prBranch(v: unknown): string {
  if (typeof v !== "string" || !BRANCH_RE.test(v) || v.includes("..") || v.endsWith(".lock") || v.endsWith(".") || v.includes("/.")) {
    throw new Error('"branch" must look like acp/short-name (lowercase letters, digits, ".", "_" or "-")');
  }
  return v;
}

export function prPath(v: unknown): string {
  const p = plainPath(v, "File");
  if (PROTECTED.some((re) => re.test(p))) throw new Error(`File path "${p}" is protected: agents may not change CI, ownership, git, install-time, secret, agent-instruction or safety-guardrail files`);
  return p;
}

/** One exact find/replace on a file the agent did not rewrite whole (ARN-148). */
export interface FileEdit {
  find: string;
  replace: string;
}
export type PrFile = { path: string; content: string } | { path: string; edits: FileEdit[] };
export const MAX_EDITS_PER_FILE = 40;

/**
 * Files arrive either whole ({path, content}) or as exact edits ({path, edits:[{find, replace}]}). Edits let an AI
 * change a large file without re-sending all of it in one reply; the reply size had capped the engine to small files.
 */
export function prFiles(v: unknown): PrFile[] {
  if (!Array.isArray(v) || !v.length) throw new Error('"files" must be a non-empty array of {path, content} or {path, edits}');
  if (v.length > MAX_PR_FILES) throw new Error(`A pull request may touch at most ${MAX_PR_FILES} files`);
  const seen = new Set<string>();
  return v.map((f) => {
    if (!f || typeof f !== "object") throw new Error("Each file needs path and content, or path and edits");
    const hasContent = typeof f.content === "string";
    const hasEdits = f.edits !== undefined;
    if (hasContent === hasEdits) throw new Error("Each file needs path and content, or path and edits (not both)");
    const path = prPath(f.path);
    const key = path.toLowerCase();
    if (seen.has(key)) throw new Error(`File path "${path}" appears more than once`);
    seen.add(key);
    if (hasContent) {
      if (f.content.length > MAX_FILE_CHARS) throw new Error(`File content may be at most ${MAX_FILE_CHARS} characters`);
      return { path, content: f.content };
    }
    if (!Array.isArray(f.edits) || !f.edits.length) throw new Error(`"edits" for ${path} must be a non-empty array of {find, replace}`);
    if (f.edits.length > MAX_EDITS_PER_FILE) throw new Error(`At most ${MAX_EDITS_PER_FILE} edits per file`);
    const edits = f.edits.map((e: any, i: number) => {
      if (!e || typeof e.find !== "string" || !e.find || typeof e.replace !== "string") {
        throw new Error(`Edit ${i + 1} for ${path} needs a non-empty "find" and a "replace" string`);
      }
      if (e.find.length > MAX_FILE_CHARS || e.replace.length > MAX_FILE_CHARS) throw new Error(`Edit ${i + 1} for ${path} is too large`);
      return { find: e.find, replace: e.replace };
    });
    return { path, edits };
  });
}

/**
 * Applies edits in order. Each "find" must occur exactly once in the text as it stands at that point, so an edit can
 * never land in the wrong place silently; a miss or an ambiguous match fails the whole file before anything is written.
 */
export function applyEdits(path: string, base: string, edits: FileEdit[]): string {
  let text = base;
  edits.forEach((e, i) => {
    const at = text.indexOf(e.find);
    if (at < 0) throw new Error(`Edit ${i + 1} for ${path}: "find" text not found. Read the file again and copy the text exactly`);
    if (text.indexOf(e.find, at + 1) >= 0) throw new Error(`Edit ${i + 1} for ${path}: "find" text appears more than once; include more surrounding lines`);
    text = text.slice(0, at) + e.replace + text.slice(at + e.find.length);
  });
  if (text.length > MAX_FILE_CHARS) throw new Error(`File content may be at most ${MAX_FILE_CHARS} characters`);
  return text;
}

/** Line numbers for github.read_file's optional range (1-based, inclusive). */
export const MAX_READ_LINES = 400;
export function lineRange(input: Record<string, unknown>): { from: number; to: number } | null {
  const { from, to } = input;
  if (from === undefined && to === undefined) return null;
  const a = from === undefined ? 1 : Number(from);
  const b = to === undefined ? a + MAX_READ_LINES - 1 : Number(to);
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a) throw new Error('"from" and "to" must be whole line numbers with from <= to');
  return { from: a, to: Math.min(b, a + MAX_READ_LINES - 1) };
}

/** Returns the asked lines with a header naming the span, so the AI knows where it is in a long file. */
export function sliceLines(text: string, r: { from: number; to: number }): string {
  const lines = text.split("\n");
  const end = Math.min(r.to, lines.length);
  if (r.from > lines.length) return `[file has ${lines.length} lines; nothing at line ${r.from}]`;
  return `[lines ${r.from}-${end} of ${lines.length}]\n${lines.slice(r.from - 1, end).join("\n")}`;
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** Reads may target the repository root (empty path) or any plain relative path; never ".." (ARN-119 review F1). */
export function readPath(v: unknown): string {
  if (v === undefined || v === "") return "";
  return plainPath(typeof v === "string" ? v.replace(/\/+$/, "") : v, "Read");
}

/** A git ref passed as a single URL segment: "." or ".." would be normalised into a different API path. */
export function gitRef(v: unknown, fallback: string): string {
  if (v === undefined) return fallback;
  if (typeof v !== "string" || !v.trim() || v.length > 255 || /^\.{1,2}$/.test(v.trim()) || /[\u0000-\u001f\u007f]/.test(v)) {
    throw new Error('"ref" must be a branch, tag or commit name');
  }
  return v.trim();
}

async function gh(env: ToolEnv, path: string, init: RequestInit = {}): Promise<any> {
  const token = env.githubAuth ? await env.githubAuth() : env.githubToken;
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  const res = await (env.f ?? fetch)(`https://api.github.com${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    signal: AbortSignal.timeout(30_000),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Say which call failed and, on a refusal, which app permission GitHub wants (its x-accepted-github-permissions
    // header), so a 403 tells the owner exactly what to tick instead of leaving everyone guessing.
    const need = res.headers?.get?.("x-accepted-github-permissions");
    const where = `${init.method ?? "GET"} ${path.split("?")[0]}`;
    throw new Error(`GitHub ${res.status}: ${j.message ?? "request failed"} (${where}${need ? `; app permission needed: ${need}` : ""})`);
  }
  return j;
}

/** A search snippet on one short line: Firecrawl can return whole page sections, which every later reply re-sends. */
function oneLineSnippet(d: unknown): string {
  const t = String(d ?? "").replace(/\s+/g, " ").trim();
  return t.length > 300 ? `${t.slice(0, 300)}…` : t;
}

async function firecrawl(env: ToolEnv, path: string, body: unknown): Promise<any> {
  if (!env.firecrawlKey) throw new Error("FIRECRAWL_API_KEY is not set");
  const res = await (env.f ?? fetch)(`https://api.firecrawl.dev${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.firecrawlKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || j.success === false) throw new Error(`Firecrawl ${res.status}: ${j.error ?? "request failed"}`);
  return j;
}


/** Turns validated files into full contents, applying edits to the copy on `ref`. Reads only; throws before any write. */
async function resolveFiles(env: ToolEnv, repo: string, ref: string, parsed: PrFile[]): Promise<{ path: string; content: string }[]> {
  const files: { path: string; content: string }[] = [];
  for (const f of parsed) {
    if ("content" in f) {
      files.push(f);
      continue;
    }
    let current: any;
    try {
      current = await gh(env, `/repos/${repo}/contents/${encodePath(f.path)}?ref=${encodeURIComponent(ref)}`);
    } catch (e) {
      throw new Error(`Cannot edit ${f.path}: it could not be read from ${ref} (${(e as Error).message}). Send the whole file as "content" to create it`);
    }
    if (Array.isArray(current) || typeof current?.content !== "string") throw new Error(`Cannot edit ${f.path}: it is not a file`);
    files.push({ path: f.path, content: applyEdits(f.path, Buffer.from(current.content, "base64").toString("utf8"), f.edits) });
  }
  return files;
}

/** Writes files onto a branch, one commit each (the contents API). */
async function writeFiles(env: ToolEnv, repo: string, branch: string, files: { path: string; content: string }[], message: string): Promise<void> {
  for (const file of files) {
    const path = encodePath(file.path);
    let sha: string | undefined;
    try {
      sha = (await gh(env, `/repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`)).sha;
    } catch {
      sha = undefined;
    }
    await gh(env, `/repos/${repo}/contents/${path}`, {
      method: "PUT",
      body: JSON.stringify({ message, content: Buffer.from(file.content).toString("base64"), branch, ...(sha ? { sha } : {}) }),
    });
  }
}

/**
 * ARN-211: after the Inspector's PASS, the engine flips its own draft pull request to Ready for review, so the owner's
 * only click is Merge. It does so only when every one of these holds, and otherwise leaves the draft for the owner:
 * the repository is allowed and pull requests are on; the PR is open, still a draft, on the branch the signed review
 * link names and at the head that was checked before the review; every check run AND commit status passed, and the
 * statuses could be read. GitHub offers this only as a GraphQL mutation. Nothing here merges or approves.
 */
export async function markReadyForReview(env: ToolEnv, repo: string, n: number, expect: { branch: string; headSha: string }): Promise<string> {
  if (!env.policy.allowedRepos.includes(repo)) throw new Error(`${repo} is not an allowed repository`);
  if (!env.policy.allowPullRequests) return "Left as a draft: pull requests are off (ACP_ALLOW_PULL_REQUESTS).";
  if (env.dryRun) return "DRY RUN: would mark the pull request Ready for review.";
  const pr = await gh(env, `/repos/${repo}/pulls/${n}`);
  if (pr.state !== "open" || pr.merged) return "Not marked Ready: the pull request is closed.";
  if (pr.draft !== true) return "Already Ready for review.";
  if (String(pr.head?.ref ?? "") !== expect.branch) return `Left as a draft: its branch is not ${expect.branch}, the one reviewed.`;
  if (String(pr.head?.sha ?? "") !== expect.headSha) return `Left as a draft: commits were pushed after the review read ${expect.headSha.slice(0, 7)}.`;
  const facts = await reviewFacts(env, repo, n);
  if (facts.headSha !== expect.headSha) return "Left as a draft: the pull request changed while it was being checked.";
  if (facts.checks !== "passed") return `Left as a draft: checks are ${facts.checks}${facts.failing.length ? ` (${facts.failing.join(", ")})` : ""}.`;
  const statuses = await commitStatuses(env, repo, expect.headSha);
  if (statuses.note) return `Left as a draft. ${statuses.note}.`;
  const nodeId = String(pr.node_id ?? "");
  if (!nodeId) return "Left as a draft: GitHub did not return the pull request's id.";
  const j = await gh(env, "/graphql", {
    method: "POST",
    body: JSON.stringify({ query: "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }", variables: { id: nodeId } }),
  });
  if (Array.isArray(j?.errors) && j.errors.length) throw new Error(`GitHub refused Ready for review: ${String(j.errors[0]?.message ?? "unknown error").slice(0, 200)}`);
  if (j?.data?.markPullRequestReadyForReview?.pullRequest?.isDraft !== false) throw new Error("GitHub did not confirm Ready for review");
  return "Marked Ready for review by the engine. Merging is the owner's click.";
}

/**
 * ARN-232: the engine merges a City pull request after the Inspector's PASS (src/self-merge.ts). Every condition below
 * is read fresh from GitHub at merge time; any miss leaves the pull request for the owner, never merges "anyway":
 * the repository is exactly SELF_MERGE_REPO and allowed, pull requests are on, it isn't a dry run; the PR is open and
 * Ready (not a draft), opened by a bot (an agent), into the repository's default branch, from a branch in the same
 * repository that the signed review link names (acp/...), at exactly the head the Inspector read; every check run
 * passed and every commit status (Vercel's build) is success; and no changed file is one agents may never write. The
 * merge itself names that head (GitHub refuses it if anything was pushed since) and squashes.
 */
export async function selfMergeCityPullRequest(env: ToolEnv, repo: string, n: number, expect: { branch: string; headSha: string }): Promise<string> {
  if (!maySelfMerge(repo)) throw new Error(`the engine may merge only in ${SELF_MERGE_REPO}; ${String(repo).slice(0, 100)} stays the owner's click`);
  if (!env.policy.allowedRepos.includes(repo)) throw new Error(`${repo} is not an allowed repository`);
  if (!env.policy.allowPullRequests) return "Not merged: pull requests are off (ACP_ALLOW_PULL_REQUESTS).";
  if (env.dryRun) return "DRY RUN: would merge the pull request.";
  if (!/^acp\/[a-z0-9._-]+$/.test(expect.branch) || !/^[0-9a-f]{40}$/.test(expect.headSha)) return "Not merged: the review link's branch or head isn't one the engine opened.";
  const pr = await gh(env, `/repos/${repo}/pulls/${n}`);
  const repoInfo = pr.state === "open" && pr.draft === false ? await gh(env, `/repos/${repo}`) : {};
  const why =
    pr.state !== "open" || pr.merged ? "the pull request is closed"
    : pr.draft !== false ? "it is still a draft"
    : pr.user?.type !== "Bot" ? "a person opened it, so a person merges it"
    : String(pr.base?.repo?.full_name ?? "") !== repo || String(pr.base?.ref ?? "") !== String(repoInfo?.default_branch ?? "\0") ? "it doesn't target the default branch of this repository"
    : String(pr.head?.repo?.full_name ?? "") !== repo ? "its branch is in another repository"
    : String(pr.head?.ref ?? "") !== expect.branch ? `its branch is not ${expect.branch}, the one reviewed`
    : String(pr.head?.sha ?? "") !== expect.headSha ? `commits were pushed after the review read ${expect.headSha.slice(0, 7)}`
    : null;
  if (why) return `Not merged: ${why}. The owner decides.`;
  const facts = await reviewFacts(env, repo, n);
  if (facts.headSha !== expect.headSha) return "Not merged: the pull request changed while it was being checked. The owner decides.";
  if (facts.checks !== "passed") return `Not merged: checks are ${facts.checks}${facts.failing.length ? ` (${facts.failing.join(", ")})` : ""}. The owner decides.`;
  const statuses = await commitStatuses(env, repo, expect.headSha);
  if (statuses.note) return `Not merged. ${statuses.note}. The owner decides.`;
  if (statuses.list.some((s) => s.state !== "success")) return "Not merged: a commit status (such as Vercel's build) isn't success. The owner decides.";
  for (const f of facts.files) {
    try { prPath(f); } catch { return `Not merged: it changes ${f.slice(0, 120)}, a file agents may never write. The owner decides.`; }
  }
  const out = await gh(env, `/repos/${repo}/pulls/${n}/merge`, { method: "PUT", body: JSON.stringify({ sha: expect.headSha, merge_method: "squash" }) });
  if (out?.merged !== true) throw new Error(`GitHub did not confirm the merge: ${String(out?.message ?? "no reason given").slice(0, 200)}`);
  return `Merged into ${repo}'s main by the engine at ${expect.headSha.slice(0, 7)} under the owner's City rule (checks passed, Inspector PASS). Vercel deploys it; the owner can roll back in one click.`;
}

export const CHECK_WAIT_MS = 240_000;
const CHECK_POLL_MS = 15_000;
/** A check that actually ran: still going, or finished as anything but skipped/neutral. */
/**
 * ARN-205: the facts the engine checks before a review spends a model call (src/review-loop.ts precheck). One look,
 * no waiting: checks that haven't settled are "pending" and the Inspector waits for them itself.
 */
export async function reviewFacts(env: ToolEnv, repo: string, n: number): Promise<import("./review-loop.ts").ReviewFacts> {
  // The same allow-list every GitHub tool call passes (src/policy.ts): the engine reads no other repository.
  if (!env.policy.allowedRepos.includes(repo)) throw new Error(`${repo} is not an allowed repository`);
  const pr = await gh(env, `/repos/${repo}/pulls/${n}`);
  const headSha = String(pr.head?.sha ?? "");
  if (!/^[0-9a-f]{40}$/.test(headSha)) throw new Error("Pull request head commit unknown");
  const files: string[] = [];
  for (let page = 1; page <= 3; page++) {
    const batch = await gh(env, `/repos/${repo}/pulls/${n}/files?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error("GitHub did not return the pull request's files");
    files.push(...batch.map((f: any) => String(f.filename)));
    if (batch.length < 100) break;
  }
  const runs: any[] = (await gh(env, `/repos/${repo}/commits/${headSha}/check-runs?per_page=50`)).check_runs ?? [];
  const statuses = await commitStatuses(env, repo, headSha);
  const bad = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
  const failing = [
    ...runs.filter((r) => r.status === "completed" && bad.has(r.conclusion)).map((r) => String(r.name)),
    ...statuses.list.filter((s) => STATUS_BAD.has(s.state)).map((s) => s.context),
  ];
  const settled = runs.some(isRealCheck) && runs.every((r) => r.status === "completed") && statuses.list.every((s) => s.state !== "pending");
  return { open: pr.state === "open" && !pr.merged, headSha, files, checks: failing.length ? "failed" : settled ? "passed" : "pending", failing };
}

/**
 * ARN-211: Vercel (and other older integrations) report a build as a commit STATUS, not a check run, so check runs
 * alone can read "passed" while the preview build failed. The combined status gives the latest state per context.
 * Unreadable (the app lacks "Commit statuses: Read", or GitHub is down) is said out loud, never read as a pass.
 */
export async function commitStatuses(env: ToolEnv, repo: string, sha: string): Promise<{ list: { context: string; state: string; description: string }[]; note?: string }> {
  try {
    const j = await gh(env, `/repos/${repo}/commits/${sha}/status`);
    const raw: any[] = Array.isArray(j?.statuses) ? j.statuses : [];
    return { list: raw.map((s) => ({ context: String(s.context ?? "status"), state: String(s.state ?? ""), description: String(s.description ?? "").slice(0, 300) })) };
  } catch (e) {
    return { list: [], note: `Commit statuses (where Vercel reports its build) could not be read: ${(e as Error).message}` };
  }
}
const STATUS_BAD = new Set(["failure", "error"]);

const isRealCheck = (r: any) => r.status !== "completed" || (r.conclusion !== "skipped" && r.conclusion !== "neutral");
const FAIL_LINE = /not ok|error|fail|✖|assert/i;

/** The lines of a failed job's log that say what broke, plus its tail; logs are untrusted text like any tool output. */
export function failureExcerpt(log: string): string {
  const lines = log.replace(/\r/g, "").split("\n").map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, ""));
  const hits = lines.filter((l) => FAIL_LINE.test(l)).slice(0, 40);
  const tail = lines.slice(-25);
  return [...hits, "…", ...tail].join("\n").slice(0, 4_000);
}

async function jobLog(env: ToolEnv, repo: string, jobId: number): Promise<string> {
  const token = env.githubAuth ? await env.githubAuth() : env.githubToken;
  const res = await (env.f ?? fetch)(`https://api.github.com/repos/${repo}/actions/jobs/${jobId}/logs`, {
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`log unavailable (${res.status})`);
  return res.text();
}

const HANDLERS: Record<string, (input: Record<string, unknown>, env: ToolEnv) => Promise<string>> = {
  async "github.read_file"(input, env) {
    const repo = str(input, "repo");
    const path = readPath(input["path"]);
    const ref = input["ref"] === undefined ? "" : `?ref=${encodeURIComponent(gitRef(input["ref"], ""))}`;
    const range = lineRange(input);
    const j = await gh(env, `/repos/${repo}/contents/${encodePath(path)}${ref}`);
    if (Array.isArray(j)) return j.map((e: any) => `${e.type}\t${e.path}`).join("\n");
    const text = Buffer.from(j.content ?? "", "base64").toString("utf8");
    if (range) return sliceLines(text, range);
    // A long file would be cut at the output limit with no way to see the rest; say how to page through it.
    if (text.length > MAX_OUTPUT) {
      const n = text.split("\n").length;
      return `${text.slice(0, MAX_OUTPUT - 300)}\n…[file is ${text.length} characters, ${n} lines; read the rest with "from" and "to" line numbers, at most ${MAX_READ_LINES} lines per read]`;
    }
    return text;
  },
  async "github.read_files"(input, env) {
    const paths = input["paths"];
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_FILES_PER_READ || !paths.every((p) => typeof p === "string")) {
      throw new Error(`"paths" must list 1 to ${MAX_FILES_PER_READ} file paths`);
    }
    // Each file gets an even share of the output, so one big file can't hide the others; a cut file says how to page.
    const share = Math.floor(MAX_OUTPUT / paths.length) - 200;
    const parts: string[] = [];
    for (const path of paths as string[]) {
      let text: string;
      try {
        text = await HANDLERS["github.read_file"]!({ repo: input["repo"], path, ...(input["ref"] === undefined ? {} : { ref: input["ref"] }) }, env);
      } catch (e) {
        text = `ERROR: ${(e as Error).message}`;
      }
      if (text.length > share) {
        text = `${text.slice(0, share)}\n…[cut here; read the rest with github.read_file and "from"/"to" line numbers]`;
      }
      parts.push(`=== ${path} ===\n${text}`);
    }
    return parts.join("\n\n");
  },
  async "github.list_tree"(input, env) {
    const repo = str(input, "repo");
    const ref = gitRef(input["ref"], "HEAD");
    const j = await gh(env, `/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
    return (j.tree ?? []).filter((t: any) => t.type === "blob").map((t: any) => t.path).join("\n");
  },
  async "github.search_issues"(input, env) {
    const repo = str(input, "repo");
    const q = str(input, "query");
    const j = await gh(env, `/search/issues?q=${encodeURIComponent(`${q} repo:${repo}`)}&per_page=20`);
    return (j.items ?? []).map((i: any) => `#${i.number} [${i.state}] ${i.title} ${i.html_url}`).join("\n") || "No results";
  },
  async "github.open_pull_request"(input, env) {
    const repo = str(input, "repo");
    const title = prTitle(unlinkOthers(str(input, "title"), env.taskIdentifier), env.taskIdentifier);
    const body = unlinkOthers(typeof input["body"] === "string" ? input["body"] : "", env.taskIdentifier);
    if (title.length > MAX_TITLE_CHARS || /[\r\n]/.test(title)) throw new Error(`"title" must be one line of at most ${MAX_TITLE_CHARS} characters`);
    if (body.length > MAX_BODY_CHARS) throw new Error(`"body" may be at most ${MAX_BODY_CHARS} characters`);
    // Everything is validated before any GitHub call, dry run included (ARN-119).
    const branch = ownBranch(prBranch(input["branch"]), env.taskIdentifier);
    const parsed = prFiles(input["files"]);
    const edited = parsed.filter((f) => "edits" in f);
    // Reads only up to here. Edits are applied to the default branch's copy and checked before any write, so a dry
    // run proves they apply and a live run never leaves a half-written branch because one edit missed.
    let base: string | undefined;
    if (!env.dryRun || edited.length) {
      const repoInfo = await gh(env, `/repos/${repo}`);
      base = repoInfo.default_branch as string;
      if (typeof base !== "string" || !base || base === branch) throw new Error("Agents may not write to the default branch");
    }
    const files = await resolveFiles(env, repo, base!, parsed);
    if (env.dryRun) {
      env.openedBranches?.add(`${repo}#${branch}`);
      const checked = edited.length ? `; all ${edited.reduce((n, f) => n + ("edits" in f ? f.edits.length : 0), 0)} edit(s) apply cleanly` : "";
      return `DRY RUN: would open PR "${title}" on ${repo} from ${branch} touching ${files.length} file(s)${checked}`;
    }
    if (!base) throw new Error("Default branch unknown");
    const baseRef = await gh(env, `/repos/${repo}/git/ref/heads/${encodeURIComponent(base)}`);
    // Creating the ref fails if the branch already exists, so an agent can never write onto someone else's branch.
    await gh(env, `/repos/${repo}/git/refs`, { method: "POST", body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseRef.object.sha }) });
    await writeFiles(env, repo, branch, files, `${title}\n\nOpened by AI Command Post`);
    const pr = await gh(env, `/repos/${repo}/pulls`, { method: "POST", body: JSON.stringify({ title, head: branch, base, body, draft: true }) });
    env.openedBranches?.add(`${repo}#${branch}`);
    env.openedPullRequests?.push(String(pr.html_url ?? `${repo}#${pr.number}`));
    return `Opened draft PR #${pr.number}: ${pr.html_url}\nNext: call github.pr_checks with {"repo":"${repo}","pr":${pr.number}} and fix any failure with github.update_pull_request before reporting done.`;
  },
  async "github.update_pull_request"(input, env) {
    const repo = str(input, "repo");
    const branch = prBranch(input["branch"]);
    const message = unlinkOthers(str(input, "message"), env.taskIdentifier);
    if (message.length > MAX_TITLE_CHARS || /[\r\n]/.test(message)) throw new Error(`"message" must be one line of at most ${MAX_TITLE_CHARS} characters`);
    const parsed = prFiles(input["files"]);
    if (!env.openedBranches?.has(`${repo}#${branch}`)) {
      throw new Error(`You may only update a pull request this task opened in this run; ${branch} is not one of them`);
    }
    if (env.dryRun) return `DRY RUN: would push ${parsed.length} file(s) to ${branch} on ${repo}`;
    // Edits apply to the branch as it stands now, so a fix builds on the PR's earlier commits.
    const files = await resolveFiles(env, repo, branch, parsed);
    await writeFiles(env, repo, branch, files, `${message}\n\nUpdated by AI Command Post`);
    return `Pushed ${files.length} file(s) to ${branch}. Call github.pr_checks again to see the new results.`;
  },
  // ARN-196: what a pull request changed, so a reviewer reads the diff instead of guessing which files to open.
  // Read-only. Every call lists all changed files; patches follow from file "from" until the output budget is used,
  // and the reply says where to continue.
  async "github.pr_diff"(input, env) {
    const repo = str(input, "repo");
    const n = Number(input["pr"]);
    if (!Number.isInteger(n) || n < 1) throw new Error('"pr" must be a pull request number');
    const from = input["from"] === undefined ? 1 : Number(input["from"]);
    if (!Number.isInteger(from) || from < 1) throw new Error('"from" must be a file number, 1 or more');
    const since = input["since"] === undefined ? null : String(input["since"]);
    if (since !== null && !/^[0-9a-f]{40}$/.test(since)) throw new Error('"since" must be a full 40-character commit SHA');
    const pr = await gh(env, `/repos/${repo}/pulls/${n}`);
    const headSha = String(pr.head?.sha ?? "");
    // ARN-205: a re-review reads only the commits after the head the last round read. That is safe only when the
    // branch simply moved forward: a rebase, a force-push or a merged-in base would hide or mix in other changes, so
    // any of those falls back to the full pull request, and the reply says so.
    let files: any[] = [];
    let scope = "";
    if (since !== null) {
      // A commit GitHub no longer has (force-pushed away) can't be compared: that is a full review too.
      const cmp = await gh(env, `/repos/${repo}/compare/${since}...${headSha}`).catch(() => ({ status: "unknown" }));
      const merges = (cmp.commits ?? []).some((c: any) => (c.parents ?? []).length > 1);
      if (cmp.status === "ahead" && !merges && Array.isArray(cmp.files) && cmp.files.length < 300) {
        files = cmp.files;
        scope = ` · only the ${cmp.ahead_by} commit(s) since ${since.slice(0, 7)}`;
      } else scope = ` · FULL REVIEW NEEDED: the branch was ${cmp.status === "identical" ? "not changed" : merges ? "merged with another branch" : "rebased or force-pushed"} since ${since.slice(0, 7)}, so this is the whole pull request`;
    }
    if (!scope || scope.includes("FULL REVIEW")) {
      files = [];
      for (let page = 1; page <= 3; page++) {
        const batch = await gh(env, `/repos/${repo}/pulls/${n}/files?per_page=100&page=${page}`);
        if (!Array.isArray(batch)) throw new Error("GitHub did not return the pull request's files");
        files.push(...batch);
        if (batch.length < 100) break;
      }
    }
    const head = `PR #${n} "${String(pr.title ?? "").slice(0, 200)}" · branch ${String(pr.head?.ref ?? "?")} at ${headSha.slice(0, 7)} · ${files.length} file(s) changed${scope}`;
    const list = files.map((f, i) => `${i + 1}. ${f.filename} (${f.status}, +${f.additions} -${f.deletions})`).join("\n");
    let out = `${head}\n${list}\n`;
    const budget = MAX_OUTPUT - 400;
    let next = 0;
    for (let i = from - 1; i < files.length; i++) {
      const f = files[i];
      const patch = typeof f.patch === "string" ? f.patch : "(no text diff: binary or too large; read the file with github.read_file)";
      const block = `\n--- ${i + 1}. ${f.filename}\n${patch.length > 6_000 ? `${patch.slice(0, 6_000)}\n…[patch cut; read the file with github.read_file]` : patch}\n`;
      if (out.length + block.length > budget && i > from - 1) { next = i + 1; break; }
      out += block.slice(0, budget - out.length);
    }
    return next ? `${out}\n[More: call github.pr_diff with "from": ${next}${since && !scope.includes("FULL REVIEW") ? ` and the same "since"` : ""} for files ${next}-${files.length}.]` : out;
  },
  async "github.pr_checks"(input, env) {
    const repo = str(input, "repo");
    const n = Number(input["pr"]);
    if (!Number.isInteger(n) || n < 1) throw new Error('"pr" must be a pull request number');
    const sleep = env.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const pr = await gh(env, `/repos/${repo}/pulls/${n}`);
    const sha = String(pr.head?.sha ?? "");
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("Pull request head commit unknown");
    // Waiting costs no model tokens: the tool polls until the checks have settled or the wait runs out.
    // Checks register one by one, and an app check can finish as "skipped" before the test run even appears, so a
    // result counts only when at least one real (not skipped) check has finished, nothing is still running, and the
    // same checks were there on the poll before (nothing new turned up in between).
    let runs: any[] = [];
    let statuses: Awaited<ReturnType<typeof commitStatuses>> = { list: [] };
    let before = "";
    for (let waited = 0; ; waited += CHECK_POLL_MS) {
      runs = (await gh(env, `/repos/${repo}/commits/${sha}/check-runs?per_page=50`)).check_runs ?? [];
      statuses = await commitStatuses(env, repo, sha);
      const names = [...runs.map((r) => `${r.id}:${r.status}`), ...statuses.list.map((s) => `${s.context}:${s.state}`)].sort().join(",");
      const settled = runs.some(isRealCheck) && runs.every((r) => r.status === "completed") && statuses.list.every((s) => s.state !== "pending") && names === before;
      if (settled || waited >= CHECK_WAIT_MS) break;
      before = names;
      await sleep(CHECK_POLL_MS);
    }
    if (!runs.length) return `PR #${n} (${sha.slice(0, 7)}): no checks have started yet. Call github.pr_checks again; do not report done or blocked on this.`;
    if (!runs.some(isRealCheck)) {
      return `PR #${n} (${sha.slice(0, 7)}): no real checks have run yet (only skipped: ${runs.map((r) => r.name).join(", ")}). Call github.pr_checks again; do not report done or blocked on this.`;
    }
    const bad = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
    const out: string[] = [];
    for (const r of runs) {
      const state = r.status === "completed" ? r.conclusion : r.status;
      out.push(`- ${r.name}: ${state}`);
      if (r.status === "completed" && bad.has(r.conclusion)) {
        if (r.output?.title || r.output?.summary) out.push(`  ${String(r.output?.title ?? "")} ${String(r.output?.summary ?? "").slice(0, 800)}`.trimEnd());
        if (r.app?.slug === "github-actions") {
          try {
            out.push(failureExcerpt(await jobLog(env, repo, r.id)));
          } catch (e) {
            out.push(`  (${(e as Error).message})`);
          }
        }
      }
    }
    for (const s of statuses.list) {
      out.push(`- ${s.context}: ${s.state}`);
      if (STATUS_BAD.has(s.state) && s.description) out.push(`  ${s.description}`);
    }
    if (statuses.note) out.push(`(${statuses.note}. Only check runs are counted above.)`);
    const done = runs.every((r) => r.status === "completed") && statuses.list.every((s) => s.state !== "pending");
    const green = done && runs.every((r) => !bad.has(r.conclusion)) && statuses.list.every((s) => !STATUS_BAD.has(s.state));
    const verdict = !done ? "STILL RUNNING after the wait" : green ? "ALL PASSED" : "FAILED";
    return `PR #${n} at ${sha.slice(0, 7)}: ${verdict}\n${out.join("\n")}`;
  },
  async "firecrawl.search"(input, env) {
    const query = str(input, "query");
    // Firecrawl calls spend account credits, so a dry run never makes one.
    if (env.dryRun) return `DRY RUN: would search the web for "${query}"`;
    if (env.searchesLeft !== undefined) {
      if (env.searchesLeft <= 0) throw new Error("This task has used all its web searches; work from the results you have, or report blocked");
      env.searchesLeft--;
    }
    const j = await firecrawl(env, "/v2/search", { query, limit: Math.min(Number(input["limit"] ?? 5), 10) });
    const web = j.data?.web ?? j.data ?? [];
    return (Array.isArray(web) ? web : []).map((r: any) => `- ${r.title ?? ""} ${r.url}\n  ${oneLineSnippet(r.description)}`).join("\n") || "No results";
  },
  async "firecrawl.scrape"(input, env) {
    const url = str(input, "url");
    if (!/^https:\/\//.test(url)) throw new Error("Only https URLs may be scraped");
    if (env.allowedUrls && !env.allowedUrls.has(url)) {
      throw new Error("Only links that appeared in the task or in an earlier search or page may be fetched; this one did not");
    }
    if (env.dryRun) return `DRY RUN: would fetch ${url}`;
    const j = await firecrawl(env, "/v2/scrape", { url, formats: ["markdown"], onlyMainContent: true });
    const markdown = typeof j.data?.markdown === "string" ? j.data.markdown : "";
    if (markdown && env.researchReceipts) {
      const code = j.data?.metadata?.statusCode;
      env.researchReceipts.push({
        url,
        readAt: new Date().toISOString(),
        bytes: Buffer.byteLength(markdown, "utf8"),
        sha256: createHash("sha256").update(markdown, "utf8").digest("hex"),
        status: Number.isSafeInteger(code) && code >= 100 && code <= 599 ? code : null,
      });
    }
    return markdown;
  },
  async "document.create"(input, env) {
    if (!env.document || env.dryRun) throw new Error("Private document capability unavailable");
    env.documentReceipt = undefined;
    const r = await env.document.create(input);
    if (!await env.document.verify(r)) throw new Error("Private document bytes not independently confirmed by storage readback");
    env.documentReceipt = r;
    return JSON.stringify({artifactId:r.artifactId,filename:r.filename,mime:r.mime,bytes:r.bytes,sha256:r.sha256,...(r.url?{url:r.url}:{})});
  },
  async "linear.comment"(input, env) {
    const body = str(input, "body");
    await env.comment(body);
    return env.dryRun ? "DRY RUN: comment logged" : "Comment posted";
  },
};

async function vercel(env: ToolEnv, path: string): Promise<any> {
  if (!env.vercelToken) throw new Error("VERCEL_API_KEY is not set");
  const res = await (env.f ?? fetch)(`https://api.vercel.com${path}`, {
    headers: { authorization: `Bearer ${env.vercelToken}` },
    signal: AbortSignal.timeout(30_000),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Vercel ${res.status}: ${JSON.stringify(j.error ?? j).slice(0, 300)}`);
  return j;
}

HANDLERS["vercel.list_deployments"] = async (input, env) => {
  const q = new URLSearchParams({ limit: String(Math.min(Number(input["limit"] ?? 10), 20)) });
  if (typeof input["project"] === "string") q.set("projectId", input["project"]);
  if (typeof input["teamId"] === "string") q.set("teamId", input["teamId"]);
  const j = await vercel(env, `/v6/deployments?${q}`);
  return (j.deployments ?? []).map((d: any) => `- ${d.uid} ${d.name} ${d.state ?? d.readyState} ${d.target ?? "preview"} https://${d.url} ${new Date(d.created).toISOString()}`).join("\n") || "No deployments";
};
HANDLERS["vercel.deployment_status"] = async (input, env) => {
  const id = str(input, "id");
  const q = typeof input["teamId"] === "string" ? `?teamId=${encodeURIComponent(input["teamId"])}` : "";
  const d = await vercel(env, `/v13/deployments/${encodeURIComponent(id)}${q}`);
  return `${d.name} ${d.readyState} ${d.target ?? "preview"} https://${d.url}${d.errorMessage ? `\nError: ${d.errorMessage}` : ""}`;
};

export const TOOL_DOCS: Record<string, string> = {
  "github.read_file": '{"repo":"owner/name","path":"src/x.ts","ref?":"branch","from?":1,"to?":400} — read a file (or lines from-to of a long one, up to 400 per read) or list a directory',
  "github.list_tree": '{"repo":"owner/name","ref?":"branch"} — list every file path',
  "github.read_files": '{"repo":"owner/name","paths":["a.ts","b.html"],"ref?":"branch"} — read up to 5 files in one call (each shares the output limit; page long ones with github.read_file)',
  "github.search_issues": '{"repo":"owner/name","query":"text"} — search issues and PRs',
  "github.open_pull_request":
    '{"repo":"owner/name","branch":"acp/short-name","title":"...","body":"...","files":[{"path":"new/or/small.ts","content":"full file content"},{"path":"existing/big.ts","edits":[{"find":"exact existing text, unique in the file","replace":"new text"}]}]} — open a DRAFT pull request; never merges. Prefer edits for existing files: each find must match the current file exactly once',
  "github.pr_diff": '{"repo":"owner/name","pr":123,"from?":1,"since?":"<commit sha>"} — list every file a pull request changes and show their diffs (starting at file "from"); with "since", only what changed after that commit; read-only. Start a review here',
  "github.pr_checks": '{"repo":"owner/name","pr":123} — wait (up to 4 minutes) for a pull request\'s checks and report each result, with failing log lines',
  "github.update_pull_request":
    '{"repo":"owner/name","branch":"acp/short-name","message":"one-line commit message","files":[same shape as open_pull_request]} — push a fix to a PR you opened in this task; edits apply to the branch as it is now',
  "firecrawl.search": `{"query":"text","limit?":5} — web search; returns titles, links and snippets (open a result with firecrawl.scrape). At most ${SEARCHES_PER_TASK} searches per task`,
  "firecrawl.scrape": '{"url":"https://..."} — fetch one page as markdown',
  "linear.comment": '{"body":"markdown"} — post a progress note on your task',
  "document.create": '{"filename":"report.docx","title":"Report","sections":[{"heading":"Summary","paragraphs":["Text"]}]} — create one private document (filename ending .docx for Word or .pdf for PDF, as the task asks) and return its verified receipt. For an Excel spreadsheet send instead {"filename":"costs.xlsx","sheets":[{"name":"Costs","rows":[["Item","USD"],["Hosting",0],["Total",{"formula":"SUM(B2:B2)"}]]}]} (row 1 is the bold header; cells are text, numbers, true/false, null or a formula using SUM, AVERAGE, MIN, MAX, COUNT, COUNTA, ROUND, ABS, IF, AND, OR). For a PowerPoint presentation send {"filename":"deck.pptx","title":"Deck title","slides":[{"title":"Slide title","bullets":["Point"]}]} (1-20 slides, up to 8 bullets each). Only when explicitly available',
  "vercel.list_deployments": '{"project?":"name or id","teamId?":"team_...","limit?":10} — list recent Vercel deployments (read-only)',
  "vercel.deployment_status": '{"id":"dpl_... or url","teamId?":"team_..."} — state and error of one deployment (read-only)',
};

/**
 * ARN-283: the engine's own account of a task's sources, appended to its result comment. Built only from receipts, so a
 * report cannot claim a page was read when it was not. Web links the report cites with no receipt, that the task itself
 * did not supply, are labelled as such; repository and issue links (GitHub, Linear) are artifacts, not sources.
 */
export function sourcesSection(receipts: readonly ResearchReceipt[], report: string, taskText: string): string {
  const read = new Set(receipts.map((r) => r.url));
  const given = new Set(urlsIn(taskText));
  const artifact = (u: string) => /^https:\/\/(?:[a-z0-9-]+\.)*(?:github\.com|linear\.app)(?:[/:?#]|$)/i.test(u);
  const unread = [...new Set(urlsIn(report))].filter((u) => !read.has(u) && !given.has(u) && !artifact(u));
  const list = (items: string[]) => items.slice(0, MAX_LISTED_SOURCES).join("\n") + (items.length > MAX_LISTED_SOURCES ? `\n- …and ${items.length - MAX_LISTED_SOURCES} more` : "");
  let out = "";
  if (receipts.length) {
    out += `\n\nSources read (engine receipts):\n${list(receipts.map((r) => `- ${r.url} — read ${r.readAt}; ${r.bytes} bytes; SHA-256 ${r.sha256}${r.status === null ? "" : `; HTTP ${r.status}`}`))}`;
  }
  if (unread.length) {
    out += `\n\nCited without an engine receipt (not opened by this task):\n${list(unread.map((u) => `- ${u}`))}`;
  }
  return out;
}

export function currentDocumentReceipt(env: ToolEnv): DocumentReceipt | undefined { return env.documentReceipt; }

export async function runTool(call: ToolCall, allowed: string[], env: ToolEnv): Promise<ToolResult> {
  if (!allowed.includes(call.tool)) return { ok: false, output: `Tool ${call.tool} is not available to this agent` };
  const handler = Object.hasOwn(HANDLERS, call.tool) ? HANDLERS[call.tool] : undefined;
  if (!handler) return { ok: false, output: `Unknown tool ${call.tool}` };
  const d = decide(call.tool, call.input ?? {}, env.policy);
  if (!d.allow) {
    if (d.tier === "red") await env.requestApproval(d.reason, call);
    return { ok: false, output: `BLOCKED: ${d.reason}` };
  }
  try {
    return { ok: true, output: clip(await handler(call.input ?? {}, env)) };
  } catch (e) {
    return { ok: false, output: `ERROR: ${(e as Error).message}` };
  }
}
