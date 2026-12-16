# Cheaper reviews, same quality (ARN-205)

Approved by the owner 2026-12-02 after the Inspector spent its cap on about five reviews.

## What the engine does before a review calls a model

`precheck` in `src/review-loop.ts` reads GitHub's facts (`reviewFacts` in `src/tools.ts`) and decides these without a model:

| Fact | Result |
| --- | --- |
| Pull request closed or merged | owner note, no verdict |
| Fix pushed no new commits | CHANGES_REQUIRED |
| Checks failed on the head | CHANGES_REQUIRED, naming the checks |
| Checks passed and only `docs/` or `*.md` changed | PASS |

Rule files (CLAUDE.md, AGENTS.md, HANDOFF.md, SKILL.md, `.claude/`, `.github/`) and lockfiles are never skipped. If GitHub can't be read, the model reviews as before.

## Incremental re-review

A review that reached the model records the head it read and the model that read it in the signed link (`after <sha> by <model>`). Round 2 calls `github.pr_diff` with `since` and reads only the new commits, with round 1's findings in its brief. It falls back to the whole pull request when the branch was rebased, force-pushed or merged, when the old commit is gone, or when the model changed. A precheck verdict records no head, so the next round is full.

## Prompt caching

`anthropicClient` marks the system prompt and the newest message with a 5-minute cache breakpoint. An agent's replies come seconds apart and the loop only appends, so each reply reads everything before it at $0.10 per million tokens (Sonnet 5.5). A 1-hour cache costs twice as much to write and only pays off for gaps over 5 minutes.

Every call logs `[usage] ARN-n member: in N (cache read R, write W), out O; estimated $E, real $X`.

## Counting real cost

Spend counts the estimate until the owner sets the Actions variable `ACP_SETTLE_ACTUAL_USAGE=true`. Without it, caching lowers the bill but not the counted spend. The budget stays $50.
