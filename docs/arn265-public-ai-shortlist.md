# ARN-265: Public AI work worth borrowing (December 2026)

Owner ask, 2026-12-07: "Has there been any AI data made public that can enhance this build or Arnexyia, make things
faster? Look online, include GitHub." Research only: nothing installed, nothing spent, no setting changed. Written
2026-12-07 by Claude. Builds on ARN-213 (2026-12-04, `docs/arn213-technical-improvements.md` on PR #188) and does
not repeat its ten items, except where a fact behind one has changed.

Labels: **Fact** = read on the primary page or in our code today. **Claimed** = the publisher's own number, not
independently checked. **Estimate** = arithmetic from facts. **Assumption** = believed, not checked.

Code read at `main` 5f99f05 (ai-command-post). What the engine does today, relevant below (Fact):
- One model for every agent: `claude-sonnet-5-5` (`src/config.ts:136`); roster entries all `runsOn: "claude"`.
- Calls `POST /v1/messages` with `anthropic-version: 2023-06-01`, no `output_config` (`src/providers.ts:149`), so no
  effort level and no structured output are set.
- Agents reply in free-text JSON that the engine parses; prompt caching is on (#182/#205).
- `src/budget.ts` cache-read rate for Sonnet 5.5 ($0.10/M, 0.05x) matches Anthropic's page today. Correct.

## The shortlist, ranked

Ranked by money or failures saved per hour of work, cheapest first.

### 1. Use the API credits a Claude Max / Ultra / Team plan already includes — HIS CALL, no code

- **What**: Claude Max includes **$100/month** of Claude API credit, Ultra $200, Team up to $500 pooled. Covers the
  Claude API (what the engine calls). Does not cover Claude Code. Credits expire each billing cycle, no rollover.
  New subscribers wait 7 days. Free, Pro and Enterprise plans are not eligible.
- **Source**: [Anthropic docs, "API credits for Max, Ultra, and Team plans"](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers)
  (Fact, read today). Announced about 2026-10-07 per [mixed-news](https://mixed-news.com/en/?p=35956) (secondary; no
  primary date found).
- **Benefit (Estimate)**: the engine's $50/month cap would be paid from credit he already pays for, so engine cash
  cost goes to about $0 while the cap stays $50. Only if his plan is Max, Ultra or Team (**Assumption**: not known).
- **What it takes**: on claude.ai, Settings, Billing, **API credits**, link the Console organization that owns the
  engine's key (`ANTHROPIC_API_KE`). One link per plan, and it can't be changed without support, so link the org the
  engine uses. Nothing in code changes; the engine's own cap still binds.
- **Gate**: no new vendor, key, permission or code. Lock-in: none new. Upkeep: none. Risk: if credits run out and the
  org has no purchased balance, calls stop until next cycle; the engine already fails closed on provider errors.

### 2. Set the effort level per agent (cheap default: `medium`) — RECOMMEND, one small engine PR

- **What**: Sonnet 5.5 runs at `high` effort when none is set. Anthropic's own guidance for Sonnet 5.5: "For agentic
  coding and multistep tool use, start with `medium` for well-specified tasks and move to `high` for harder or longer
  ones." Lower effort means fewer output tokens and fewer, terser tool calls.
- **Source**: [Anthropic docs, Effort](https://platform.claude.com/docs/en/build-with-claude/effort) (Fact, stable,
  read today). No published percentage saving (none found).
- **Benefit (Estimate)**: output tokens are 5x the price of input on Sonnet 5.5 ($10 vs $2 per M), so any cut in
  output is the larger lever. Size unknown until measured; the ledger already records real cost per task.
- **What it takes**: one `effort` field on roster entries (default `medium`; Engineer and Inspector `high`), sent as
  `output_config.effort`. Keep it constant within a task, because changing it mid-conversation can break the prompt
  cache. Check the request is accepted with our `anthropic-version` header (docs' examples use `2026-10-21`;
  **Assumption** that the older header accepts it; a test call settles it). Shows as a setting with its cost note, per
  his cost-first rule.
- **Measure**: settled cost and done/blocked rate per agent for 10 tasks before and after.
- **Gate**: same provider, no new key, $0 to build. Reversible by one variable.

### 3. Haiku 5.5 for simple roles — price now confirmed on Anthropic's page; RECOMMEND (was ARN-213 I1)

- **New since ARN-213**: the price is now **confirmed on Anthropic's own page**: Haiku 5.5 $0.10 input / $0.50 output
  per million tokens for prompts up to 100,000 tokens, $0.50 / $2.50 above; Sonnet 5.5 $2 / $10
  ([pricing](https://platform.claude.com/docs/en/about-claude/pricing), Fact). 20x cheaper per token under 100K.
- **Also new**: the **advisor tool** (public beta, header `advisor-tool-2026-03-01`) lets a Haiku 5.5 agent consult
  Sonnet 5.5 mid-task, billed at Sonnet rates only for the advice, capped by `max_uses` per turn
  ([advisor docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/advisor-tool), Fact). Anthropic
  reports about +7 points task pass rate for a Haiku executor with an advisor nudge (Claimed, internal evals, undated).
  Caution: 5.x advisors return the advice **encrypted**, so it can't be read in our audit trail. Recommend Haiku alone
  first; advisor later, as an off-by-default toggle.
- **Benchmarks**: Haiku 5.5's figures come from one third-party summary of the system card
  ([apidog](https://apidog.com/blog/claude-haiku-5-5-benchmarks/)): 64.8 SWE-Bench Pro vs 81.3 for Sonnet 5.5.
  Anthropic still says Sonnet/Opus for complex agentic coding. So: Quartermaster, Commander's planning, Writer and the
  Researcher's first pass on Haiku; Engineer and the Inspector's verdict stay on Sonnet.
- **What it takes**: a `model` field per roster entry plus Haiku's rate row in `src/budget.ts` (including the
  100K step-up, so the ledger reserves the right amount). Keep Haiku prompts under 100K.
- **Measure**: same as item 2, plus Inspector findings per Haiku-made PR.

### 4. Structured outputs for the agents' JSON replies — RECOMMEND, after 2 and 3

- **What**: Anthropic's structured outputs are now **stable (GA)**. A JSON schema in `output_config.format` makes the
  model's reply always parse and match the schema (constrained decoding). Works on Sonnet 5.5 and Haiku 5.5.
- **Source**: [Anthropic docs, Structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs)
  (Fact). Limits: no `oneOf` (use `anyOf`), no recursive schemas, first call with a new schema adds compile latency
  (grammar cached 24h).
- **Why it matters here (Fact, our records)**: ARN-226 lost its final report after 6 of 20 replies came back as XML
  tool syntax instead of JSON; #196 now repairs that after the fact. A schema stops the whole failure class at the
  source, and stops paying for replies that get thrown away.
- **What it takes**: one schema covering `{"tool","input"}`, `{"final","status"}`; Anthropic client only (OpenAI and
  Gemini paths unchanged). Keep #196's repair as a fallback. Truncation at `max_tokens` can still cut JSON, which the
  engine already handles as truncated.
- **Gate**: same provider, $0, no new permission. Benefit: Estimate (fewer wasted steps), measured by blocked-for-
  malformed-reply count, already logged.

### 5. Borrow two ideas from Microsoft's TokenEconomizer (patterns only, no install) — LATER

- **What**: [microsoft/TokenEconomizer](https://github.com/microsoft/TokenEconomizer), MIT, created 2026-10-13,
  ~8.4k stars, paper arXiv 2610.22732. It cuts a coding agent's cost by (a) spotting a stuck loop and sending one
  redirect note, (b) dropping tools the agent never uses from its prompt, (c) injecting repo facts only after three
  sessions confirm them.
- **Claimed**: 18.4 to 30.9% lower mean cost on SWE-Bench across five agent/model pairs, pass rate up in 4 of 5;
  16 to 21% on Web-Bench. Authors' own numbers; not independently checked. (arxiv.org was unreachable from this
  session, so the paper was not read.)
- **Fit**: it is a Python plugin for Claude Code and similar tools, not for our engine, so we copy the idea: a plain
  code check that two identical tool calls in a row add a short "you already did this; change approach or report
  blocked" note. Our roster already limits tools per agent, so (b) is mostly done; our memory (#162) is close to (c).
- **Gate**: no dependency, $0. Benefit unproven for us; do it if the ledger shows tasks ending at the step limit.

## Looked at and rejected (or parked)

| Candidate | Date / link | Why not |
|---|---|---|
| Vercel **eve 1.0** (durable TS agent framework, Apache-2.0) | GA 2026-11-15 per [firecrawl blog](https://www.firecrawl.dev/blog/best-open-source-agent-frameworks) | Already the "Eve" runtime in opsdesk-harmony. Adopting it in Command Post would be a third coordination system and a rewrite. |
| Microsoft Agent Framework 1.26, **AG2** 1.3.3 | Nov 2026, per [awesome-ai-agents-2026](https://github.com/Zijian-Ni/awesome-ai-agents-2026) | Python/.NET frameworks; rewrite of a tested engine for no new capability. |
| GitHub **Agentic Workflows** (gh-aw) | Technical preview 2026-02-13, v0.87.x Aug 2026 ([about](https://github.github.com/gh-aw/about/)) | A second orchestrator in Actions; its engines are Copilot/Claude Code with their own billing. A release range was pulled for a billing bug. Duplicates our engine. |
| **Claude Managed Agents** (Anthropic-hosted agents; Bedrock beta 2026-12-01) | [pricing](https://platform.claude.com/docs/en/about-claude/pricing) | Adds $0.08 per session-hour, no batch discount, moves our caps and stop switch onto a hosted service. Lock-in. |
| **StackOne Defender** (prompt-injection filter, Apache-2.0, npm) | measured 2026-11-05, [repo](https://github.com/StackOneHQ/defender) | 140 stars, no releases; 70% recall, 3.8% false positives on one public dataset. Our protection is role separation (web-reading agents can't open PRs) plus the merge click; a filter that misses 30% adds little. Revisit if web text ever feeds code. |
| Firecrawl Alexandria **etsy-com** provider | read 2026-12-07 | Reads Etsy's internal ajax endpoints, not the official API. Platform-rules risk for a future seller account. Don't use. |
| **Etsy Open API v3** (official) | [terms](https://www.etsy.com/legal/api) | Free, but needs an approved app and key (his call) and its terms are app-focused. Revisit only if research picks Etsy. |
| New "agent skills" repos (janestreet/agent_skills, replica-skill, founder-skill, tstack) | Oct–Nov 2026 | janestreet's holds one tutoring skill. "Clone any app" skills raise IP risk. Nothing for our engine. |
| Business-task agent benchmarks (OfficePrism, CRM-Agent-Bench) | arXiv 2611.22262, 2610.32004 | No code release confirmed; our evals use synthetic tasks we control. |
| Fast mode, Terraform provider, inference-hook file checks | Dec 2026 | Raise cost or serve enterprise setups we don't have. |

## Hype to ignore

- Star counts on brand-new skill repos (one gained ~30k stars in ten days) with no evaluation behind them.
- "Best" or "#1" claims in prompt-injection vendor lists; the only measured numbers found are item-level above.
- Haiku 5.5 benchmark tables repeated across many blogs all trace back to one third-party summary; as of 2026-10-08
  no independent lab had published results.

## Side finding (not public AI work, but a necessity)

Linear shows **264 non-archived ARN issues** today (Fact, Linear API). Several 2026 sources say Linear's Free plan caps
at 250 issues ([withorb capture of Linear's page, 2026-11-02](https://www.withorb.com/pricing-atlas/linear)).
Issues are still being created, so either the workspace is on a paid plan or the cap counts differently
(Unverified). If it is Free, the engine could one day fail to create goal steps. Cheap fix: archive Done issues
older than 30 days. Worth one look at Linear, Settings, Billing.

## Not reachable from this session

arxiv.org, releasebot.io and etsy.com did not resolve here (etsy.com was read through Firecrawl instead). Nothing
above depends on them except the TokenEconomizer paper itself.
