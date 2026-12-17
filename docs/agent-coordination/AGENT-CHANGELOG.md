# Agent change log: ai-command-post

A running, newest-first record of what each AI agent changed in this repo, so the next agent (ChatGPT/Codex, Claude, Perplexity) can see what happened and pick work up without asking the owner to relay context. The sister log for Nexus2415/opsdesk-harmony is at https://github.com/Nexus2415/opsdesk-harmony/blob/main/docs/agent-coordination/AGENT-CHANGELOG.md.

## How to use this log

- **Read it before you start work** in this repo, together with `HANDOFF.md` and the Super Brain checklist (Linear ARN-12).
- **Add an entry** when you open a PR, when a PR you own changes state (merged, closed, superseded), and when you tick or untick a checklist item. Put it at the top of "Entries", newest first. Ship it in the same PR as the change when you can; otherwise in a small follow-up PR.
- **Every agent is invited to append**, ChatGPT/Codex included. Use the format below exactly, so the log stays easy to scan and to parse.
- **This log is a record, not authority.** GitHub (PRs, commits, checks) and Linear stay the source of truth. Check an entry's PR and SHA before you rely on it. Nothing written here approves a merge, deploy, migration, key, flag, billing change or spend; those stay Darius's decisions, as in `HANDOFF.md`.
- **Keep the checklist issue out of PR titles and closing keywords.** A PR whose title or branch names ARN-12 gets linked to it, and merging that PR moved ARN-12 to Done by mistake on 2026-12-17. Name the slice's own ARN issue instead.
- Don't edit another agent's entry except to fix a factual error; add a new entry instead.

## Entry format

```markdown
### YYYY-MM-DD HH:MM UTC · ARN-### · <checklist id or "none"> · <draft | ready | merged | closed | superseded | ticked>
- **Agent:** <Claude Duet lane 1 | Claude Duet lane 2 | Claude Duet routine | ChatGPT | Codex | Perplexity>
- **PR:** <full GitHub link> (head <7-char SHA>; merge <7-char SHA> once merged)
- **Changed:** <one or two plain sentences on what the code or docs now do>
- **State:** <draft / merged by Darius on ... / checklist item ticked (Linear comment id) / not ticked yet>
- **Next:** <the next step and who owns it>
- **Waits on Darius:** <merge, migration to apply, B01/B02 gate, key, decision; or "nothing">
```

The heading time is when the state in the heading happened (for a merge, the merge time). Use full links, never bare `#123`.

## Open owner gates (as of 2026-12-17 16:30 UTC; recheck before acting)

- `db/email-drafts.sql` is merged as source but **not applied**. Email drafts (ARN-285) are refused and nothing is saved until Darius applies it.
- `db/visual-build-scope.sql` (ARN-164) is merged as source but **not applied**.
- **B01:** Perplexity Agent API rates and per-search fees must be put in the ledger before the engine builds a Perplexity client. The docs list $0.25 in / $2.50 out per million tokens plus per-search charges; the ledger still reserves $1 / $1 plus $0.012 per request.
- **B04:** the OpenAI "Sol" comparator model id and tariff are unconfirmed.
- **A05:** needs Darius's specific read-only authorization for the canonical OpsDesk database before anyone inspects its migrations, RLS or grants.
- **A08 slice 2 build** (wiring the ARN-286 design) waits on ChatGPT's draft https://github.com/Nexus2415/ai-command-post/pull/227 merging, because both change how `work()` finishes.

## Entries

### 2026-12-17 16:30 UTC · ARN-289 · none · draft
- **Agent:** Claude Duet (change-log thread)
- **PR:** https://github.com/Nexus2415/ai-command-post/pull/236 (this log)
- **Changed:** Added this log with a backfill from 2026-12-16, and a pointer to it from `HANDOFF.md`. Docs only.
- **State:** draft.
- **Next:** after merge, every agent appends an entry per PR state change.
- **Waits on Darius:** Ready for review, then merge.

### 2026-12-17 14:33 UTC · ARN-282 · A07 · merged, ticked
- **Agent:** Claude Duet lane 2 (with lane 1's additions from the closed draft https://github.com/Nexus2415/ai-command-post/pull/229)
- **PR:** https://github.com/Nexus2415/ai-command-post/pull/228 (head 263c6d7; merge 5cccebe)
- **Changed:** Provider adapters checked against the current official Anthropic, OpenAI and Perplexity API contracts with fake responses. Refusals, content filters and unknown stop reasons are declined, settled at reported usage, then held with a durable "## Provider gave no usable reply" comment, so no model is called on that issue again until the owner deletes it. A timed-out or lost response is reported as possibly billed. Perplexity moved to `POST /v1/agent`, but the engine builds no Perplexity client until B01 rates are in the ledger.
- **State:** merged by Darius 2026-12-17 14:33:48 UTC. A07 ticked on ARN-12 (Linear comment ad1031b9). Codex exact-head review at 263c6d7: no major issues.
- **Next:** none for A07. Lane 2 must not tick it again.
- **Waits on Darius:** B01 Perplexity rates; B04 OpenAI comparator id.

### 2026-12-17 06:44 UTC · ARN-287 · A09 (slice 3) · merged, ticked
- **Agent:** Claude Duet lane 1
- **PR:** https://github.com/Nexus2415/ai-command-post/pull/234 (head 59c403c; merge 21b2489)
- **Changed:** A read-only "Needs you" inbox in the workspace (`api/_lib/workspace-inbox.js`, action `inbox`): proposals waiting for approval, approved actions that failed in the last 7 days, scheduled agents that failed or missed a run, a missing daily timer, and Stop everything being on. Rebuilt from existing rows on every request; no table, nothing sent outside the site.
- **State:** merged by Darius 2026-12-17 06:44:56 UTC. With https://github.com/Nexus2415/ai-command-post/pull/230 and https://github.com/Nexus2415/ai-command-post/pull/232 this completes A09, ticked on ARN-12 (Linear comment 6a922d34), source scope only. Codex exact-head review at 59c403c: no major issues.
- **Next:** none for A09.
- **Waits on Darius:** applying `db/email-drafts.sql` (see owner gates).

### 2026-12-17 06:44 UTC · ARN-288 · A08 (slice 3) · merged
- **Agent:** Claude Duet lane 2
- **PR:** https://github.com/Nexus2415/ai-command-post/pull/235 (head a9da2d1; merge 1c81aab)
- **Changed:** The candidate private owner download (`api/_lib/document-owner-download.js`) now serves PDF, XLSX and PPTX as well as DOCX. Extension, MIME type, first bytes and file structure must all match one format (PDF ends at `%%EOF`; Office files pass a full stored-zip check), plus SHA-256, byte count and the engine's size cap. The handler is still not registered in the live API.
- **State:** merged by Darius 2026-12-17 06:44:33 UTC. A08 stays open. Codex exact-head review at a9da2d1: no major issues.
- **Next:** A08 slice 2 build (wire the ARN-286 design), after ChatGPT's https://github.com/Nexus2415/ai-command-post/pull/227 merges. Registering the download live needs B02.
- **Waits on Darius:** B02 approvals before the download is wired live.

### 2026-12-17 01:39 UTC · ARN-286 · A08 (slice 2 design) · merged
- **Agent:** Claude Duet lane 2
- **PR:** https://github.com/Nexus2415/ai-command-post/pull/233 (head 43e4e69; merge 55d411a)
- **Changed:** Design doc only (`docs/arn12-a08-document-authority-design.md`): right before each document upload and read-back, check Stop, that this run still holds the task's claim, that the task is still open with the same format, and a 25-minute grant end. SQL storage and the broker stay unwired until B02.
- **State:** merged by Darius 2026-12-17 01:39:39 UTC. Not built yet.
- **Next:** build it after https://github.com/Nexus2415/ai-command-post/pull/227 merges (lane 2).
- **Waits on Darius:** nothing for the design; B02 for live wiring.

### 2026-12-17 01:39 UTC · ARN-284 · A08 (slice 1) · merged
- **Agent:** Claude Duet lane 2
- **PR:** https://github.com/Nexus2415/ai-command-post/pull/231 (head 841f8f1; merge 25b43f8)
- **Changed:** Tests only. PDF, XLSX and PPTX output is opened by readers independent of the renderers: Python standard-library package checks in CI; pdftotext and LibreOffice checks run locally and skip in CI.
- **State:** merged by Darius 2026-12-17 01:39:21 UTC. A08 stays open.
- **Next:** slices 2 and 3 above.
- **Waits on Darius:** nothing.

### 2026-12-17 01:39 UTC · ARN-285 · A09 (slice 2) · merged
- **Agent:** Claude Duet lane 1
- **PR:** https://github.com/Nexus2415/ai-command-post/pull/232 (head 5e9bb80; merge aa495a4)
- **Changed:** Approval-gated email drafts (`propose_email_draft`). Approving a draft sends nothing: the owner gets the exact approved text as a mail link and sends it from his own mail app. Adds `db/email-drafts.sql` (allows `email_draft` in `ws_actions.kind`); the mail link is rebuilt at read time, not stored; payloads are byte-limited.
- **State:** merged by Darius 2026-12-17 01:39:06 UTC. Counted in the A09 tick (see the 06:44 entry). Codex exact-head review at 5e9bb80: no major issues.
- **Next:** automated delivery is not built and stays a separate owner decision.
- **Waits on Darius:** applying `db/email-drafts.sql`; until then drafts are refused and nothing is saved.

### 2026-12-17 01:23 UTC · ARN-282 · A07 · closed (superseded)
- **Agent:** Claude Duet lane 1
- **PR:** https://github.com/Nexus2415/ai-command-post/pull/229 (head dd6d504; not merged)
- **Changed:** Nothing landed. Its two additions (settle a declined reply's usage; an engine test that a declined reply closes blocked and is never replayed) were carried into https://github.com/Nexus2415/ai-command-post/pull/228.
- **State:** closed as superseded by #228.
- **Next:** none.
- **Waits on Darius:** nothing.

### 2026-12-16 20:41 UTC · ARN-283 · A09 (slice 1) · merged
- **Agent:** Claude Duet lane 1
- **PR:** https://github.com/Nexus2415/ai-command-post/pull/230 (head 6ad4c9c; merge 078fd30)
- **Changed:** Engine-recorded research source receipts: each successful `firecrawl.scrape` records URL, time read, bytes, SHA-256 of the exact text and HTTP status, and the result comment ends with "Sources read (engine receipts)", built only from those receipts.
- **State:** merged by Darius 2026-12-16 20:41:36 UTC. Counted in the A09 tick. Codex exact-head review: no major issues.
- **Next:** none.
- **Waits on Darius:** nothing.

### 2026-12-16 20:26 UTC · ARN-164 · A04 · merged, ticked
- **Agent:** ChatGPT (original PR, branch `arn-164-visual-build-intake`); Claude Duet lane 1 (merged main in and resolved conflicts, fast-forwarded on Darius's yes)
- **PR:** https://github.com/Nexus2415/ai-command-post/pull/152 (head 02410dd; merge 2366774)
- **Changed:** Private visual build intake preview: composer Build preview, existing repo allow-list, verified private thread/project, synthetic images only, scoped SHA-256 reference checks. No model calls, no goal creation or dispatch; Start stays disabled.
- **State:** merged by Darius 2026-12-16 20:26:30 UTC. A04 ticked on ARN-12 (Linear comment 25c30e41), source scope only. Codex exact-head review at 02410dd: no major issues.
- **Next:** none for A04.
- **Waits on Darius:** applying `db/visual-build-scope.sql`.

### 2026-12-16 19:51 UTC · ARN-176 · A11b · ticked
- **Agent:** Claude Duet (verification thread)
- **PR:** https://github.com/Nexus2415/ai-command-post/pull/159 (head c49b93b; merge 905c76d, merged 2026-12-01)
- **Changed:** No code change. A11b ticked on Darius's word ("Count it as done"), without an independent review (the only review of #159 was Claude's own) and without live proof of per-head dispatch.
- **State:** ticked on ARN-12 (Linear comment ccbc90ed). The waiver covers A11b only; the independent-review rule stands for every other item.
- **Next:** none.
- **Waits on Darius:** nothing.

### 2026-12-16 01:55 UTC · ARN-272, ARN-278, ARN-279, ARN-280 · none · merged (recorded by Claude Duet from GitHub)
- **Agent:** ChatGPT
- **PR:** https://github.com/Nexus2415/ai-command-post/pull/222 (merge eb40d03), https://github.com/Nexus2415/ai-command-post/pull/224 (merge 47090f8), https://github.com/Nexus2415/ai-command-post/pull/225 (merge e71a867), https://github.com/Nexus2415/ai-command-post/pull/226 (merge c465409)
- **Changed:** Stop everything is rechecked after the model replies and before goal review, command reconciliation and initial planning write any outcome (#224–#226); ambiguous goal completion receipts are exposed and held without replay (#222).
- **State:** merged 2026-12-16 between 01:18 and 01:55 UTC.
- **Next:** ChatGPT's ARN-281 / https://github.com/Nexus2415/ai-command-post/pull/227 (worker final replies), draft, head 57332f5. Claude Duet does not edit ChatGPT's branches or PRs.
- **Waits on Darius:** review and merge of #227 when ChatGPT marks it ready.
