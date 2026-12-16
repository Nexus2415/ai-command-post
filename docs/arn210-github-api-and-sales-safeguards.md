# ARN-210: GitHub API findings and sales-time safeguards

Research only, 2026-12-04. Nothing here is built. Owner's brief: "don't over-engineer safety or steps."

## Part 1: GitHub API, only what helps

Checked against the engine's code today (`src/tools.ts`, `src/review-check.ts`, `.github/workflows/engine.yml`) and
the live repositories.

### Worth acting on

| # | Endpoint | What it gives us | What it fixes or saves | Owner click? |
|---|---|---|---|---|
| 1 | `GET /repos/{repo}/commits/{sha}/status` (combined commit status) | The Vercel build result. Vercel reports it as a commit **status**, not a check run (verified on PR #183's head: status `Vercel: success`; check runs were only `validate`, `Vercel Preview Comments`, `Supabase Preview`). | `github.pr_checks` reads only `check-runs`, so a PR whose Vercel preview build fails can still read ALL PASSED. Read both and fail on either. | Yes, once: the arnexyia-Claude-bot app needs **Commit statuses: Read**; he accepts it on the installation page. |
| 2 | Repository rulesets (`POST /repos/{repo}/rulesets`, or Settings → Rules → Rulesets) | GitHub itself refuses any direct push to `main`; changes reach main only through a pull request. | Today `main` is **unprotected** on both repos (verified: `protected: false`, no rulesets). His merge click is enforced only by the engine's own code. The bot app holds Contents: write, so one bug could push to main and deploy. A ruleset makes the merge click a GitHub rule. | Yes, a few clicks on ai-command-post (free, the repo is public). On arnexyia-city (private) GitHub requires Pro, about $4/month; that is spending, so his call. |
| 3 | GraphQL `markPullRequestReadyForReview` (no REST equivalent) | The engine flips its own draft PR to Ready once the Inspector passes it and checks are green. | One of his two clicks per PR (Ready, then Merge). Merging stays his. | No. The app already has Pull requests: write. |

Ruleset settings for #2 (no approval count, because he cannot approve his own PR): target `main`; Restrict
deletions; Block force pushes; Require a pull request before merging, 0 approvals; Require status check
`validate`. No bypass list needed: he merges through the PR like today.

### Maybe later

- `GET /repos/{repo}/deployments` and `/deployments/{id}/statuses`: confirms a merge actually went live (Vercel
  records each Production deploy there). Useful when the engine should report "merged and deployed". Needs
  **Deployments: Read** on the app.

### Checked and not needed

- **Rate limits** (`GET /rate_limit`): 15,000 calls an hour for the app, 19 used at the time of checking. Not a
  constraint.
- **Actions minutes/billing**: ai-command-post is public, so Actions minutes are free. arnexyia-city has 18 runs
  in total against 2,000 free minutes a month.
- **workflow_dispatch**: already used for back-to-back runs. **repository_dispatch** would let a City merge wake
  the engine, but needs a cross-repo token; the 15-minute schedule already covers it.
- **Webhooks**: would need a receiving server (a new function on Vercel Hobby's 12-function limit). Polling is
  fine at our volume.
- **Auto-merge** and **merge** endpoints: never. Merging is his.
- **PR files / compare**: already used correctly (`/pulls/{n}/files`, `/compare/{base}...{head}` for round 2).

## Part 2: Safeguards before the first real sale

Scope: one low-overhead digital product on one marketplace. A short list of necessities, not a compliance
programme.

The single most useful choice: **sell on a marketplace that is the merchant of record** (it takes the payment,
collects sales tax/VAT, handles card data and fights chargebacks). That removes most of the safety work below.
Research should weigh it when qualifying the marketplace.

| # | Safeguard | Have? | What it means in practice |
|---|---|---|---|
| 1 | No AI can merge, deploy, spend or approve | **Have** | Red-tier refusals in `src/policy.ts`; no agent holds such a tool. Unchanged at sale time. |
| 2 | Each launch is his click | **Have (rule)** | Loop step 6 in City's charter. Agents prepare the listing; he publishes it. No agent gets marketplace write access. |
| 3 | Every outgoing message needs his approval | **Have** | Standing rule since 2026-11-29 and the approval gate (#102). Covers buyer replies too. |
| 4 | Money and buyer details never in the engine database | **Have (rule)** | Merged in the City office-layout spec (ARN-209). |
| 5 | Marketplace account is his, agents hold no login | **Missing** | Account in his name with two-factor on. If the engine ever reads sales, it gets a **read-only** key, nothing that can list, refund, message or pay. |
| 6 | Payouts go straight to his bank | **Missing** | Set in the marketplace's payout settings. No money passes through anything an AI controls. |
| 7 | Money records live in the marketplace | **Missing** | The marketplace is the system of record. City's money panel stores only order id, date, amount, fee, refund: no buyer name, email or address. Readable only behind the City password. |
| 8 | Refunds and chargebacks stop at him | **Missing** | A one-line refund policy on the listing (for a digital product, refund on request within a stated window is cheaper than a chargeback). He issues every refund in the marketplace; an agent may draft the reply and recommend. Chargebacks are handled by the marketplace if it is merchant of record. |
| 9 | First real customer data | **Missing (decision)** | Today: synthetic data only. Before the first sale he decides whether AI may read buyer messages to draft replies. If yes: OpenRouter data retention off, buyer data stays in the marketplace inbox, nothing copied into Linear, GitHub or Supabase. If no: he answers buyers himself. Follow the marketplace's own seller data rules. |
| 10 | Disclose AI | **Missing** | One line in the listing and shop profile that the product is made with AI tools, plus whatever label the marketplace requires (Etsy, for example, has AI disclosure rules and limits bulk auto-publishing; check the chosen marketplace's official policy at qualification). |
| 11 | Stop | **Have, plus one step** | Stop everything halts the engine. Add: he can deactivate the listing in the marketplace in one click. |

**Not needed for one product on a marketplace:** our own privacy policy or terms (the marketplace's apply), a
lawyer review, our own payment processing, fraud tooling. These come back only if City ever runs its own storefront.

Order of work when a marketplace is chosen: 5 and 6 (his setup), then 9 (his decision), then 8 and 10 go in
the listing draft, then 7 when the first sale lands.
