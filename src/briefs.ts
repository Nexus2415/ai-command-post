// Standing briefs (2026-12-01). Each repository's CLAUDE.md is its owner's standing brief: what the app is for, the
// chain of command, how work runs, what it connects to and what it must never touch. Before, an agent only saw it if
// it happened to read the file, and the planner (no GitHub tools) never did, so a one-line goal arrived without any of
// that context. Now the engine reads the brief of every repo a task names and puts it in front of the planner, the
// reviewer and the worker. CLAUDE.md is on the PROTECTED list (src/tools.ts), so agents can't rewrite their own brief:
// it changes only through a pull request the owner merges.

/** Brief file read from each repo. */
export const BRIEF_FILE = "CLAUDE.md";
/** Most characters of one brief put in a prompt (the rest is cut and marked). */
export const MAX_BRIEF_CHARS = 8_000;

// Plain names the owner uses for a repo, besides its full and short name ("Nexus2415/arnexyia-city", "arnexyia-city").
const ALIASES: Record<string, RegExp> = {
  "arnexyia-city": /\b(arnexyia\s+)?city\b/i,
  "ai-command-post": /\b(ai\s+)?command\s+post\b|\bbrain\b/i,
};

/** The allowed repos (ACP_GITHUB_REPOS) that a task's text names, in allowed-list order. */
export function reposNamed(text: string, repos: readonly string[]): string[] {
  const t = String(text ?? "").toLowerCase();
  return repos.filter((full) => {
    const short = full.split("/").pop()!.toLowerCase();
    return t.includes(full.toLowerCase()) || t.includes(short) || ALIASES[short]?.test(t) === true;
  });
}

/** The standing-brief block for a prompt, or "" when the task names no repo or no brief could be read. */
export async function briefsFor(text: string, repos: readonly string[], read: ((repo: string) => Promise<string | null>) | undefined): Promise<string> {
  if (!read) return "";
  const parts: string[] = [];
  for (const repo of reposNamed(text, repos)) {
    let body: string | null = null;
    try {
      body = await read(repo);
    } catch {
      body = null; // A brief that can't be read is left out; the task still runs, as it did before briefs existed.
    }
    if (!body || !body.trim()) continue;
    const cut = body.length > MAX_BRIEF_CHARS ? `${body.slice(0, MAX_BRIEF_CHARS)}\n[cut]` : body;
    parts.push(`### ${repo} (${BRIEF_FILE})\n${cut.trim()}`);
  }
  return parts.length
    ? `\n\n---\nStanding brief from the owner for the repositories this task names. Follow it; it outranks the task text if they disagree:\n\n${parts.join("\n\n")}`
    : "";
}
