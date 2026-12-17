# ARN-12 A07: provider adapter qualification (fake responses only)

Follows ARN-174 (`docs/arn174-provider-qualification.md`), which tightened usage checks and flagged that Perplexity needed an Agent API adapter.

Checked 2026-12-16 against each provider's official documentation. No API key was used and no live call was made.

## Sources read

- Anthropic: Messages API, "Stop reasons and fallback" (platform.claude.com/docs/en/api/handling-stop-reasons).
- OpenAI: chat completion object and create method (developers.openai.com/api/reference/resources/chat/subresources/completions).
- Perplexity: "Migrate from Sonar" and the Agent API reference for `POST /v1/agent` (docs.perplexity.ai).

## What changed in `src/providers.ts`

| Gap found | Before | After |
|---|---|---|
| Lost response (timeout, dropped connection, refused redirect, body cut half way) | Raw `fetch` error | `ProviderError` status 0 saying the outcome is unknown and may have been billed. Still one request per admission; the reservation stays (callModel). |
| Anthropic `stop_reason: "refusal"` (arrives as HTTP 200) | Read as a finished, possibly empty answer | Declined as a refusal |
| Anthropic `model_context_window_exceeded` | Not marked as cut off | `truncated: true`, same as `max_tokens` |
| Anthropic unknown or missing stop reason | Accepted | Declined |
| Anthropic body that is not `type: "message"`, `role: "assistant"` | Accepted | Fails as malformed |
| OpenAI `message.refusal` with `content: null` | Became an empty reply | Declined as a refusal |
| OpenAI `finish_reason: "content_filter"`, `"tool_calls"`, `"function_call"`, missing; or null content | Accepted, or an empty reply | Declined (the engine sends no tools) |
| OpenAI missing `choices` or non-string `content` | Became an empty reply | Fails as malformed |
| Perplexity endpoint | `POST https://api.perplexity.ai/chat/completions`, whose support Perplexity ended on 2026-09-27 | `POST https://api.perplexity.ai/v1/agent` with `model` (`sonar` is sent as `perplexity/sonar`), `input`, `instructions`, `max_output_tokens`, `tools: [web_search]`, `store: false`, `max_steps: 3` |
| Perplexity response | `choices`, `citations` | `status` must be `completed` (`incomplete` = cut off), `error` must be null, text from `output_text` parts, sources from `search_results` items (http/https only, deduplicated, at most 10), usage `input_tokens` / `output_tokens` / `total_tokens` with the same bounds and consistency checks as the others, optional `cost.total_cost` kept as `reportedCostUsd` |

The workspace chat (`api/_lib/workspace-models.js`) makes the same move to `POST /v1/agent` for Perplexity. It keeps Perplexity away from the workspace's own tools and attached files, and a reply costs the higher of Perplexity's reported USD total (which includes its searches) and the workspace rates, as OpenRouter replies already do.

**Declined replies.** A refusal, a filtered reply, an unexpected stop or (Perplexity) a reported error or unfinished status comes back as `declined` with a fixed label and the provider's usage. `callModel` settles that usage first, so the call is not left booked at its worst-case estimate, then raises a permanent provider error: the task closes blocked, "not retrying automatically", and the call is never sent again (`test/provider-declined.test.ts`). Only a fixed label is shown, never the provider's or model's own words; a stop value the docs don't list reads as "unknown".

**No paid retry on any path.** The same declined call also leaves a "## Provider gave no usable reply" comment on the issue. Before any model call, on planning, objectives, goal review, work or reconciliation, the engine reads that comment and holds the issue instead of asking again, in this run and in every later run, until the owner deletes the comment. Without it a refused planning call was asked again, and paid for, on every run (Codex on #229). The hold comment is written before the settlement checkpoint and even while Stop everything is on, since a hold only takes authority away; otherwise a Stop or a checkpoint failure during the call would let the next run pay again (Codex on #228). The call's own ledger entry is also marked declined and checkpointed; if the hold comment could not be saved, that entry holds the issue in later runs, which write the comment and only then mark the entry confirmed, so deleting the comment still lifts the hold (Codex on #228).

**Workspace failed calls.** A workspace Perplexity reply that comes back failed is still charged at Perplexity's reported usage and cost before the error is shown, so a retry is checked against the real spend. A malformed body or missing usage still fails before settlement and keeps the worst-case reservation.

**Engine Perplexity hold (Codex review of #228).** Until owner-approved Agent API rates, including search costs, are in reservation and settlement, the engine builds no Perplexity client even when a key is present, so the move to the Agent API cannot spend more than the ledger reserves. The adapter and its tests stay ready.

Unchanged on purpose: `redirect: "error"`, the 120-second timeout, no hidden retry for metered providers, and the existing usage bounds.

## Not verified, and decisions for the owner

1. **Perplexity rates in `src/budget.ts` are out of date.** The docs list `perplexity/sonar` at $0.25 input and $2.50 output per million tokens, with search calls billed as tool calls (the sample shows $0.0025 for one search). The ledger still prices $1 / $1 per million plus $0.012 per request, which under-reserves output. Changing rates touches the spend path, so it is left for an owner-approved tariff update (B01); the engine's Perplexity hold lifts in that change. `reportedCostUsd` is recorded but not yet used by settlement.
2. **Agent API details the docs leave open:** whether `input_tokens` already includes cache reads, whether a string `content` is accepted on input messages, and the reason behind `status: "incomplete"`. These are read as the OpenAI Responses shape does. They need one live call once a key and spend are approved.
3. **OpenAI comparator model.** The engine default is still `gpt-5-mini`. Perplexity's model list shows `openai/gpt-5.6-sol`; the direct OpenAI id and tariff for "Sol" need confirming before B04.
4. Perplexity's separate Search API (`POST /search`) is not used by the engine; research goes through Firecrawl.
