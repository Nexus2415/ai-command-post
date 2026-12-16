# Owner checklist

What only Darius does, and how things stand. Updated 2026-12-01 (ARN-127). The October version of this file told
the reader the engine was blocked at a $0 budget; that is no longer true, so it was replaced.

## How the engine stands (checked 2026-12-01)

The scheduled Engine run at 04:53 UTC on 2026-12-01 logged:
`ACTIVE · live writes · cap $50 · claims signed, atomic · stop switch connected`.

- The engine is on by the owner's decision. The monthly cap is **$50** (since 2026-11-30); each agent has its own
  share, set in code (`src/roster.ts`). Raising the cap, or any agent's share, needs the owner's say-so.
- Engine pull requests are always drafts. Merging is always the owner's click, and a merge to `main` deploys.
- Gemini stays suspended in code (`SUSPENDED_AGENTS`), whatever its key.
- These settings live under GitHub → `ai-command-post` → Settings → Secrets and variables → Actions → Variables.
  A later run's first log line is the current truth; this file is a snapshot.

## Only the owner does these

- Merge a pull request (GitHub: Ready for review, then Merge).
- Change a repo variable or secret, the budget, or any agent's cap.
- Apply a database change in the Supabase SQL Editor.
- Change Vercel settings, the firewall or the site password.
- Connect a payment, marketplace or email account, publish anything outside the business, or approve an email.

## To stop everything

Use **Stop everything** on the site's Settings page. It halts each run before any model call, tool call or new
step. If the site is unreachable, set repo variable `ACP_ACTIVE` to `false`; the next run does nothing.

## Only if the run log says the spend ledger is unreadable

The engine refuses paid calls when it can't trust its spend record. Fix: set repo variable `ACP_LEDGER_RESET` to
the current month (for example `2026-12`), then delete it after the next run. A reset restarts that month's
count at $0, so check the month's spend on the provider's billing page first.

## Tidy-ups

- Keep two-factor sign-in on for your GitHub account (github.com → Settings → Password and authentication). This
  account can merge to a live site.
- Keep the Vercel firewall rule `API rate limit` (30 requests per minute per visitor on `/api/`).

## Workspace

Setup for the Workspace page (projects, threads, chat, plugins, project memory) is in `docs/WORKSPACE.md`.
