# Handoff to Claude Code

Owner: Darius. Built 2026-10-07 in a Claude session that couldn't reach GitHub or the provider APIs, so everything below marked **unverified** has only been tested against fakes.

## Where it stands (2026-12-01)

- **The engine is on, with live writes and a $50 monthly cap** (Engine run 2026-12-01 04:53 UTC logged `ACTIVE · live writes · cap $50 · claims signed, atomic · stop switch connected`). Agents work as a squadron with per-agent caps (`src/roster.ts`); engine pull requests are always drafts and only the owner merges.
- **Refused in code:** Gemini (suspended by the owner, ARN-115) and Eve dispatch. The code defaults stay safe (`ACP_ACTIVE` off, dry run, $0 cap, PRs off); the live values are repo settings the owner chose.
- **Owner-only steps** are in `docs/OWNER-CHECKLIST.md`. The October notes below are a historical record, not instructions.
- **What changed recently, and who did it:** `docs/agent-coordination/AGENT-CHANGELOG.md`, newest first. Every agent (Claude, ChatGPT/Codex, Perplexity) reads it before starting work and adds an entry when a PR it owns opens, merges or closes.

## Owner decisions already made

- Separate repo (not inside Arnexyia / opsdesk-harmony).
- Lead AI is switchable per command; default Claude.
- Monthly AI spend cap: $0 at first; **$50 since 2026-11-30** by the owner's decision. Raising it needs his say-so.
- Dashboard first, engine second.

## State

| Piece | Status |
|---|---|
| Dashboard (claude.ai artifact "AI Command Post") | Published and live. Reads Linear through the viewer's connector; creates command issues. The lead choice is saved in the artifact's db (`settings/lead`). Source: `dashboard/index.html` |
| Engine: plan → work → reconcile | Built; 21 tests pass (`npm test`) with fake models and fake fetch |
| Typecheck | Passes with real `@types/node` and `typescript` (pinned in `package-lock.json`); CI runs `npm ci && npm run validate` |
| Linear GraphQL reads | **Verified live** 2026-10-07: `issues` filter (incl. `DateTimeOrDuration`), team/states lookup, comments; `npm run status` runs clean against team ARN |
| Linear GraphQL writes | **Unverified** live: `issueCreate`, `commentCreate`, `issueUpdate` (step 4) |
| Provider clients | **Unverified** live. Model ids in `.env.example` must be checked against current provider docs |
| Firecrawl `/v2/search` and `/v2/scrape` | Verified live 2026-10-07 |
| GitHub tools | **Unverified** live. `open_pull_request` writes files through the contents API, which is fine for small changes |
| Scheduler | `.github/workflows/engine.yml`; the job runs only when repo variable `ACP_ACTIVE` is `true` (see the flag note above) |

## First tasks, in order (historical, 2026-10-07)

These steps record what was done during the first build. Gemini has since been suspended (ARN-115) and the other AIs paused, so don't repeat any of them; flag, key and activation changes now follow `docs/OWNER-CHECKLIST.md`.

1. ~~**Create the repo**, push this tree, and confirm CI is green with real `@types/node`. Delete `types/` and `tsconfig.offline.json`.~~ Done.
2. ~~**Verify live reads, no writes:** with only `LINEAR_API_KEY` set, run `npm run status` and fix any GraphQL shape errors in `src/linear.ts`.~~ Done. Queries were valid; fixed canceled/duplicate sub-tasks blocking reconciliation.
3. ~~**Free-tier end-to-end in dry run:** add `GEMINI_API_KEY`, set `ACP_ACTIVE=true`, keep `ACP_DRY_RUN=true`. Create a test command from the dashboard with **Gemini** as lead, run `npm run tick`, and read the dry-run log.~~ Done 2026-10-07: Gemini (`gemini-2.5-flash`, free tier, $0) planned test command ARN-13 into 1 sub-task; dry run logged the create, plan comment and state move with no writes. Workers can't be exercised in dry run because sub-tasks aren't really created; that's step 4.
4. ~~**Turn on writes** (`ACP_DRY_RUN=false`) for one synthetic command. Confirm sub-issues, the claim comment, `## Result` comments and the `## Command summary` all appear in Linear and on the dashboard.~~ Done 2026-10-07 on ARN-13/ARN-14 with Gemini only, $0. Fixed: workers were offered Firecrawl/GitHub tools without keys and blocked. Blocked tasks are now closed as Canceled (move back to Todo to retry) so the command still gets its summary.
5. ~~Verify Firecrawl and the GitHub read tools on a public repo, then on an allow-listed private repo.~~ Done 2026-10-07: `/v2/search` and `/v2/scrape` work live; `github.read_file` and `github.list_tree` work on Nexus2415/ai-command-post. `github.search_issues` (`/search/issues`) couldn't be reached from a Claude cloud session (proxy blocks search endpoints); first check it in Actions.
6. ~~Enable the scheduled workflow only after steps 2–5 pass.~~ Done 2026-10-07: repo secrets set, `ACP_ACTIVE=true`, `ACP_DEFAULT_LEAD=gemini`; first Actions run green. Gemini-only for now (owner decision); a command naming an AI with no key is led by the default lead instead.

## Running in a Claude Code cloud session

The session's proxy injects the Linear key, so `LINEAR_API_KEY` isn't in the environment. Node's built-in `fetch` also ignores `HTTPS_PROXY` by default. Run with:

```
NODE_USE_ENV_PROXY=1 LINEAR_API_KEY=proxy-injected npm run status
```

The placeholder value only satisfies the startup check; the proxy replaces the header. GitHub Actions needs neither: it uses the real `LINEAR_API_KEY` secret.

## Known gaps (prioritized)

1. ~~**Dashboard spend panel is static.**~~ Done: after each active run the engine rewrites the Linear project document "AI Command Post: engine status" (`api/_lib/engine-status.js`), and the website console's Engine & budget panel reads it through `/api/console`. The document is display data only; anyone with Linear access can edit it.
2. ~~**Ledger on Actions**~~ Done: the ledger is kept in the Actions cache and in the Linear document "AI Command Post: spend ledger", merged each run; a lost, unreadable or future-dated copy refuses paid calls until the owner sets `ACP_LEDGER_RESET=<YYYY-MM>` (ARN-83 F5).
3. **Native tool calling.** Workers use a JSON-reply protocol so all four providers behave the same. Native function calling per provider would be more reliable; keep `runTool` and the policy check as the single gate.
4. ~~**Paid-agent rates**~~ Updated 2026-10-20 to list prices for the default models (`src/budget.ts`), including Perplexity's per-request search fee. Re-check before raising the cap. Third-party sources say Perplexity's Sonar Chat Completions endpoint (used by `src/providers.ts`) was only supported until 2026-09-27; verify before keying Perplexity.
5. **Gemini free tier:** Google may use free-tier prompts to improve its products. Don't route client or personal data through the free tier. This matters for Arnexyia work; its AGENTS.md forbids raw client data in shared tools.
6. Approval flow is one-way: the engine posts "Owner approval needed" and stops. A reply-to-approve handshake isn't built and shouldn't be until the owner asks for it.
7. **Workspace approval gate (2026-11-25).** In the workspace, an AI can only PROPOSE an outward action (`propose_linear_issue`, `propose_linear_comment`); the owner approves the exact payload on the workspace page and it runs once (`api/_lib/workspace-actions.js`, table `ws_actions`). Fails closed on the stop switch, unknown type, expiry (24 h), changed payload, harm rules and the red-tier words (`RED_PATTERNS`, kept identical to `src/policy.ts`). Email drafts exist as an action type since ARN-285 (`propose_email_draft`): approving sends nothing and hands the owner the exact approved text as a mail link to send from his own mail app; automated delivery is a separate owner decision. An existing workspace database needs `db/email-drafts.sql` applied (owner step) before email drafts can be saved; until then they are refused and nothing is saved. Not built yet: draft PRs as an action type, and standing per-project permissions. This is separate from the engine, which stays off. A read-only "Needs you" inbox (ARN-287, `api/_lib/workspace-inbox.js`, action `inbox`) lists across all projects what waits on the owner: proposals waiting for approval, approved actions that failed in the last 7 days, scheduled agents whose last run didn't finish or that missed their run, the daily timer missing, and Stop everything being on. It is rebuilt from existing rows on every request (no table, nothing stored) and sends nothing outside the site.

## Rules for whoever works on this

- Never weaken: the kill switch, dry-run default, the $0 default cap, red-tier refusals, the allow-listed repos, or draft-only PRs.
- Don't commit secrets. `.env` is ignored.
- Keep the ownership rule identical in `src/agents.ts` and `dashboard/index.html`.
- One concern per PR; `npm run validate` must pass.
