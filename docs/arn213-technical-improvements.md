# ARN-213: Ten technical improvements and the real architectural weaknesses

Owner directive of 2026-12-04, section 15, items 3, 4 and 5. Research only: nothing was installed, nothing was
spent, no setting was changed. Written 2026-12-04 by Claude.

How to read the labels:
- **Verified**: checked tonight against the code at `main` 9bf05bf (ai-command-post) and 1834c83 (arnexyia-city), or
  against GitHub's own API.
- **Source**: a fact from a public page, linked, with its date where the page gives one.
- **Estimate**: arithmetic from the figures shown. **Assumption**: believed, not checked.

## Part 1. Architectural weaknesses, ranked

Ranked by how much harm each can do before anyone notices, then by how cheap it is to fix.

| # | Weakness | Status | Harm | Smallest correction |
|---|---|---|---|---|
| W1 | **main has no protection on either repo.** `GET branches/main/protection` returns 404 "Branch not protected" on ai-command-post (public) and 403 "Upgrade to GitHub Pro" on arnexyia-city (private). Rulesets: `[]` on ai-command-post, 403 on City. | Verified (GitHub API) | Only our own code stops a direct push to main, and a merge to main is a live deploy. The engine's tokens can't push to main today, but nothing on GitHub enforces that. | ai-command-post: one ruleset (free on a public repo): PR required, 0 approvals, `validate` must pass, no force push, no deletion. City: needs GitHub Pro (about $4/month, his spend call) or stays as is. Already proposed in ARN-210 (PR #186); **the owner chose to leave branch protection alone (2026-12-04)**, so this stays his open decision, not a task. |
| W2 | **Every run is recorded as the model, not the squadron agent.** `src/orchestrator.ts:606` writes the claim as `acp:${agent}` and `:625`, `:632` write telemetry as `acp:${agent}`, where `agent` is the model key (`claude`). The roster member (`profile`) is known at that point but not recorded. The spend ledger does record `member` (`src/budget.ts`, `LedgerEntry.member`). | Verified (code) | City and the Team map can't say which agent did what, so the office layout (ARN-209) can't light the right desk, and accountability per agent rests on the ledger alone. | Add the roster id to the activity row and claim marker (`acp:claude/engineer`), keep the old form readable. One small engine PR plus one nullable column. A job for the Engineer agent. |
| W3 | **The engine can't tell who wrote a Linear task.** No check of the issue's creator anywhere in `src/linear.ts` or `src/orchestrator.ts`; a `[Goal]` or `[Engineer]` title in Todo is enough. Everyone posts under the owner's account, so the creator would not help either. | Verified (code); impact inferred | Text from another AI, a Linear integration, or pasted web content that lands in a Todo issue becomes work. Bounded by draft-only PRs, caps and the merge click, but it spends budget. | Accept goals only with a marker the Goal box writes (a signed hidden line, as the engine already signs its own comments), and leave unmarked issues for the owner. |
| W4 | **Workflow actions are pinned to moving tags.** All 12 `uses:` lines are tags (`actions/checkout@v4`, `actions/cache/*@v4`, `actions/setup-node@v4`, `anthropics/claude-code-action@v1`). No Dependabot config. | Verified (repo) | A hijacked tag runs inside the engine job, which holds the Anthropic, Linear, database and GitHub App secrets. This is how tj-actions/changed-files leaked secrets in March 2025 ([Semgrep, 2025-03](https://semgrep.dev/blog/2025/popular-github-action-tj-actionschanged-files-is-compromised)). | Pin each action to a full commit SHA with the tag as a comment, and add a Dependabot file for `github-actions` so pins get update PRs. Free. |
| W5 | **Vercel build results were invisible to agents.** Vercel reports a commit *status*; `github.pr_checks` read only check runs, so a failed preview could read ALL PASSED. | Code fixed in PR #187 (merged, ARN-211). **Permission not verified**: the bot app still needs "Commit statuses: Read" accepted. | Until accepted, a broken City build can pass an agent's own check. | Owner accepts the permission; then one engine run on a PR with a failing preview proves it. |
| W6 | **Researcher can't search.** The Researcher holds `firecrawl.scrape` only, and scrape accepts only links already in the task (`src/tools.ts:632`). `firecrawl.search` exists but no squadron agent holds it. | Verified (roster + tools) | Step 1 of the revenue loop ("discover opportunities") can't run without a person pasting links. | Give the Researcher `firecrawl.search` with a per-task limit, or the free data tools in improvement I5. Scrape's link fence stays. |
| W7 | **Every agent runs on the same mid-price model.** `runsOn` names a model *key* (`claude`), and the key maps to one model (`claude-sonnet-5-5`, `src/config.ts:128`). There is no per-agent model. | Verified (code) | Simple agents (Quartermaster, Commander's planning, Inspector's first pass) pay Sonnet prices. | Improvement I1. |
| W8 | **City has no browser check for "phones first".** City's rule says 360px, no sideways scroll, 44px buttons; its tests are node-only (`test/*.test.js`), no page is ever rendered. | Verified (repo) | An agent's City PR can break the phone layout and still pass. | Improvement I3. |
| W9 | **First full goal run has never happened (A10).** | From project records (2026-12-01), not re-checked | Every capability above is unproven end to end. | Not technical: his go on the ~$5–8 first goal. |

Checked and cleared (not weaknesses):
- **Spend ledger survival.** It looked like the ledger lived only in the Actions cache (evicted after 7 days idle). It
  doesn't: `src/cli.ts:49` merges a durable copy kept in a Linear document, and an unreadable copy blocks paid calls.
  Fails closed. Verified.
- **Web text reaching code-writing agents.** Only Researcher and Writer can read web pages; neither can open a pull
  request. The Engineer can't read the web. Good separation. Verified (roster).
- **The `@claude` workflow.** Gated on `github.actor == 'Nexus2415'`, a repository match and a variable that is off.
  Verified.
- **Secret scanning and push protection** are on for ai-command-post. Verified. City's settings can't be read on the
  free plan.

Not checked: Supabase security advisors for the workspace database (the read was refused by this session's
permission guard; worth running from his side, it's free: Supabase dashboard, project ai-command-post, Advisors,
Security Advisor).

## Part 2. Ten candidate improvements

Each goes through his adoption gate. "Cost" is money per month unless stated. "Benefit" says how it would be measured;
nothing here has been measured yet.

### I1. Cheaper model per agent (Claude Haiku 5.5 for simple roles) — RECOMMEND
- **What**: let a roster entry name its own model, and run Quartermaster, Commander's planning step and an Inspector
  first pass on Haiku 5.5. Engineer and the Inspector's final verdict stay on Sonnet.
- **Price (source, third-party)**: Haiku 5.5 $0.10 input / $0.50 output per million tokens up to 100K-token prompts,
  5x above that ([Apidog](https://apidog.com/blog/claude-haiku-5-5-pricing/),
  [mixed-news](https://mixed-news.com/en/?p=35958); launched 2026-10-15 per
  [usagepricing](https://www.usagepricing.com/blueprint/activity/anthropic-2026-10-15-haiku-5-5-launch)). The official
  page ([platform.claude.com pricing](https://platform.claude.com/docs/en/about-claude/pricing)) did not load here:
  **confirm there before building**. Sonnet 5.5 is $2 / $10 (`src/budget.ts`).
- **Benefit (estimate)**: about 20x cheaper per token on the moved calls. The 100K-token step-up matters: a long
  review prompt can cost 5x, so keep Haiku prompts short or the saving shrinks.
- **Security**: same provider, same key, no new vendor. **Compatibility**: small change to `RosterAgent` and
  `DEFAULT_RATES`. **Lock-in**: none new. **Upkeep**: one more rate row to keep current.
- **Measure**: real settled cost per task before and after (ledger already records real cost), plus Inspector
  findings agreement on the same PRs.

### I2. Protect main and pin the workflow actions — RECOMMEND
- **What**: W1 and W4 together. A ruleset on ai-command-post, SHA pins plus a Dependabot file on both repos.
- **Cost**: $0 on ai-command-post. City's ruleset needs GitHub Pro (his call). Pins and Dependabot are free.
- **Security**: removes two real paths to an unreviewed change running with production secrets.
- **Install/permissions**: no software. The ruleset is a setting he clicks (agents can't change settings).
- **Upkeep**: Dependabot opens a PR when an action updates; merging stays his click.
- **Measure**: a direct push to main is refused (one test push from a throwaway branch name by him, or GitHub's
  ruleset "evaluate" mode first).

### I3. Phone layout check for City using the browser already in CI — RECOMMEND
- **What**: one City test that opens each page at 360px in headless Chromium and fails on sideways scroll or a button
  under 44px. Reuse the pattern ai-command-post already has (`test/console-browser.test.ts`, ARN-77): it drives the
  system Chromium with no npm package, which keeps City's "no npm dependencies" rule. Ubuntu GitHub runners ship
  Chrome (assumption: true for `ubuntu-latest` today; the test skips itself when no browser is found, as ARN-77's does).
- **Playwright itself** ([microsoft/playwright](https://github.com/microsoft/playwright), Apache-2.0, Microsoft):
  credible and right for larger suites, but it adds a dependency and a browser download City doesn't need for five
  pages. Revisit when City has real interactive flows.
- **Cost**: $0 (City's Actions minutes are on the free private allowance; assumption, small).
- **Measure**: the test fails on a deliberately wide element, passes on current pages.

### I4. Record the squadron agent on every run (fix W2) — RECOMMEND
- Already described under W2. It's in this list because it unblocks City's live status, the one visible feature
  City is waiting on. No external technology; $0; one nullable column (SQL goes in the PR for him to paste).

### I5. Free public data tools for the Researcher — RECOMMEND, after I4
- **What**: read-only tools for official data the directive names, so qualification uses numbers, not guesses:
  SEC EDGAR full-text and company facts, BLS series, Census, FRED.
- **Sources and limits**: EDGAR is free, max 10 requests/second, and requires a declared User-Agent with a contact
  ([SEC, Accessing EDGAR Data](https://www.sec.gov/os/accessing-edgar-data)). That contact is his decision (a business
  address, never a personal one). BLS, Census and FRED limits: **not verified tonight**; FRED needs a free key (a new
  key is his call).
- **Security**: read-only, government hosts, no customer data. Results enter prompts as untrusted data, like scrape.
- **Alternative already paid for**: Firecrawl (key live) also lists data providers; per-call credits. Free official
  APIs first.
- **Measure**: share of qualification claims in a research task that carry a dated official source.

### I6. Half-price batch route for non-urgent reviews — LATER
- **What**: send Inspector reviews that nobody is waiting on through the Message Batches API: 50% off input and
  output ([Anthropic pricing docs](https://platform.claude.com/docs/en/about-claude/pricing), via the same third-party
  summaries above). Results can take up to 24 hours (assumption from Anthropic's docs; check before building).
- **Why later**: reviews cost ~$1 real each since #182 and volume is low; a day's delay on every PR is a real cost to
  him. Worth it once review volume is high. Already on the deferred list from 2026-12-02.

### I7. A City design standard file (DESIGN.md), drawn from three resources — RECOMMEND, text only
- **What**: one `DESIGN.md` in City with colors, type, spacing, motion limits and the "no fake activity" rule,
  written for agents to follow. Draw on:
  - [Leonxlnx/taste-skill](https://github.com/Leonxlnx/taste-skill): MIT, copyright 2026 Leonxlnx (README); about
    31.7k stars per [claude-codex.fr](https://claude-codex.fr/en/skills/taste-skill). Anti-generic-UI rules.
  - [VoltAgent/awesome-design-md](https://github.com/VoltAgent/awesome-design-md): MIT per a
    [skills.sh listing](https://skills.sh/rexleimo/rex-cli/awesome-design-md). Examples of DESIGN.md files.
  - [vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills) `web-design-guidelines`: **license not
    found tonight**; it also fetches its rules live from a second repo at run time. Read for ideas only; don't
    install it, don't copy text until the license is confirmed.
- **Adoption gate**: nothing installed, no scripts run. We copy principles, not code, and credit the MIT sources.
- **Cost**: $0. **Measure**: Inspector reviews of City PRs cite the file; fewer layout corrections per PR.

### I8. Durable workflow engine (Temporal, Inngest, Trigger.dev) — REJECT
- The engine already has atomic claims, crash recovery, bounded chains and a stop switch, all tested. A workflow
  engine adds a hosted service or server, a new vendor and a rewrite, to solve problems we've already solved.
  "Do not create duplicate ... infrastructure."

### I9. Agent observability platform (Langfuse, LangSmith, Helicone) — REJECT for now
- The ledger already records real cost per call and per agent, and acp_activity records lifecycle. Sending prompts to
  a third party adds a data-sharing question for no new decision. Fixing W2 gives the missing "who did what". Revisit
  if we ever run more than one provider.

### I10. Running MCP servers inside the engine — REJECT for now
- [MCP](https://modelcontextprotocol.io/) is the right standard for tools, and we use it in these chat sessions. Inside
  the engine, each MCP server is a process with its own permissions that our policy layer (`src/policy.ts`) can't see
  into, and community servers are unreviewed code. The engine's direct, tested tool functions are safer. Revisit for a
  single official server (for example a marketplace's) when the first marketplace is chosen.

Also considered and dropped: npm audit / OSV scanning (ai-command-post has two dev dependencies, City none; nothing to
scan), Lovable rebuild (refused 2026-11-30, reasons unchanged).

## Part 3. What's worth doing, in order

1. **I2: pin the workflow actions to SHAs** (the free part; branch protection he has already declined for now). Buys:
   a hijacked action tag can't run with the engine's secrets. Costs: one small PR per repo, $0.
2. **I4: record the agent on every run.** Buys: City's live status and per-agent accountability. Costs: one small
   engine PR by the Engineer, one SQL paste, $0.
3. **I1: Haiku for simple roles.** Buys (estimate): the same $50 budget covers several times more routine work.
   Costs: one engine PR, about $1–2 of test runs; price to be confirmed on Anthropic's page first.
4. **I3: City phone check.** Buys: agents can't break the phone layout unseen. Costs: one City PR, $0.

I5 follows I4. I6 waits for review volume. I7 is a one-file City PR whenever design work resumes.

Who builds: per the Super Brain directive, items 2–4 should go to the squadron as goals rather than be hand-built.
Item 1 is his clicks.
