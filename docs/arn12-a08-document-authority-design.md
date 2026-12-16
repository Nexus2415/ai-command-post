# ARN-12 A08, slice 2: document authority on the live path (design for review)

Status: reviewed by Codex on #233 (two findings, both accepted below). No code yet. A08 asks to wire private document goals "to real existing durable grant/claim/broker
after reviewed design" and to test atomic stop, revoke, expiry and fence. This note is that design, for one
independent review before any code. Visual goal authority is out of scope (A04, merged in #152).

## What runs today

- **Live path** (`src/document-linear.ts`, wired in `src/cli.ts`): a task whose title or label asks for a Word, PDF,
  Excel or PowerPoint file gets `document.create`. The file is rendered deterministically, uploaded privately to
  Linear, attached to that task and verified by reading it back (same SHA-256, still attached to this task). Stop
  everything is checked before the upload and before each read-back.
- **Atomic claims** (`src/claims.ts`): when `ACP_WORKSPACE_DB_URL` is set, one engine run holds a task through a
  primary-key row with its own run id; a later run takes over only after the 30-minute lease, longer than the
  25-minute job limit.
- **Candidate SQL storage** (`db/document-artifacts.sql`, `src/document-storage.ts`): grant with principal, run,
  project/thread scope and expiry; revoke on scope change; owner read. Not applied or wired, and it needs a schema
  rollout and role grant the owner has not approved.
- **Broker** (`src/broker-adapter.ts`): disabled, fail-closed adapter for paid admissions. Not wired.

## Gaps on the live path

1. **Fence.** `document.create` does not check that this run still holds the task's claim. Today the job limit (25
   min) is shorter than the lease (30 min), so a stale run should be killed first, but the write itself relies on
   that timing, not on a check.
2. **Revoke.** If the owner cancels or completes the task while a worker is mid-run, the next upload still goes
   through; only Stop everything blocks it.
3. **Expiry.** The capability has no end time of its own. It lives as long as the worker loop.
4. **Owner retrieval and integrity** already hold: the file is private to the Linear workspace, attached to the task,
   and done needs a matching read-back. Not changed here.

## Proposal (source only, no schema)

Give the live capability a small grant, checked in code at three boundaries, right before the upload, right before
attaching the uploaded file, and right before each read-back, in this order, and fail closed on any read error:

1. Stop everything is clear (exists).
2. **Fence:** this run's row still holds the task (a read of `acp_claims` by issue id and run id; new read-only
   `holds(issueId)` on `ClaimStore`). With no claim store, document writes are refused: the live CLI already requires
   the same database pair for the Stop switch, so this turns off no supported configuration (review answer).
3. **Revoke:** the task, re-read from Linear, is still open (not completed or canceled) and still asks for the same
   file format.
4. **Expiry:** the grant ends at the run's start plus the job limit (25 minutes); after that, refuse.

**Lost authority is its own outcome** (review finding): it is not a missing document. The capability records why it
refused, and the worker's finalization in `src/orchestrator.ts` then ends without a result comment and without
changing the task's state, so it can never overwrite the owner's completed task or touch a task another run now holds.
A refused read-back means no completion. No new tables, roles, settings or spend; the SQL storage and broker stay
unwired until the owner approves their rollout (B02).

## Tests (fake Linear, fake claim store)

- Upload, attach and read-back each refused when: Stop turns on; the claim moved to another run; the claim store
  can't be read; the task was canceled or completed mid-run; its format label changed; the grant expired. Revocation
  and expiry are also tested while the upload is in flight: nothing is attached afterwards.
- On lost authority the task keeps the owner's state and gets no result comment.
- Nothing is uploaded on any refusal; a refusal never counts as done; a retry with identical content still reuses the
  existing attachment.
- Without a claim store, today's tests keep passing unchanged.

## Files it would touch

`src/document-linear.ts` (grant checks), `src/claims.ts` (read-only `holds`), `src/cli.ts` (pass the claim store,
run start and a task re-read), the worker's finalization in `src/orchestrator.ts`, and new tests. The orchestrator
change sits in `work()`, which open PRs #227 and #230 also change, so it is built after those land to avoid
conflicting edits.

## Review answers (Codex on #233)

1. A fresh task read is justified; budget one at each of the three boundaries (upload, attach, read-back).
2. Refuse document writes without a claim store.
