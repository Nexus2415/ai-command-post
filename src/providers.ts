import { isSuspended, type AgentKey, type Config } from "./config.ts";

export interface ImageInput {
  mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  /** Base64 of the file's bytes. */
  data: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  /** Reference images sent with a user message (src/reference-images.ts). Ignored on other roles. */
  images?: ImageInput[];
}

/** Provider-reported observations only, not an authenticated gateway usage receipt or settlement authority. */
export interface ReportedUsage {
  provider: string;
  requestedModel: string;
  reportedModel: string;
  responseId: string;
  totalInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  /** Perplexity Agent API only: the provider's own USD total for the call, tool calls included. Observation only; settlement still prices tokens (src/budget.ts). */
  reportedCostUsd?: number;
}

export interface ChatResult {
  reportedUsage?: ReportedUsage;
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** True when the provider stopped because the reply hit the output-token limit, so the text is cut off. */
  truncated?: boolean;
}

export interface ModelClient {
  /** `cache: false` sends no cache breakpoints, for a one-shot call whose prompt is never re-read (ARN-238). */
  chat(messages: ChatMessage[], opts: { maxOutputTokens: number; cache?: boolean }): Promise<ChatResult>;
}

type Fetch = typeof fetch;

export class ProviderError extends Error {
  readonly provider: string;
  readonly status: number;
  constructor(provider: string, status: number, message: string) {
    super(`${provider} ${status}: ${message}`);
    this.provider = provider;
    this.status = status;
  }
}

// Metered engine calls have exactly one admission/ledger reservation each. Retrying within
// this transport would create another potentially billable request without a fresh admission.
// The legacy suspended Gemini client retains its free-tier fixture retry behavior.
const RETRYABLE = new Set([429, 500, 502, 503, 504, 529]);
let retryDelaysMs = [5_000, 15_000];
export function setRetryDelays(ms: number[]): void {
  retryDelaysMs = ms;
}

async function postJson(f: Fetch, provider: string, url: string, headers: Record<string, string>, body: unknown, retryBusy = false): Promise<any> {
  let res: Response;
  let text: string;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await f(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
        redirect: "error", // Do not silently repeat a POST or send its body to a different origin.
        signal: AbortSignal.timeout(120_000),
      });
      text = await res.text();
    } catch (e) {
      // ARN-12 A07: a timeout, dropped connection or refused redirect leaves no complete answer. The request may still
      // have reached the provider and been billed, so the outcome is unknown: the caller keeps the worst-case
      // reservation (src/orchestrator.ts callModel) and only a fresh admission may send it again.
      const why = e instanceof Error ? e.message : String(e);
      throw new ProviderError(provider, 0, `No complete response (${why.slice(0, 200)}); outcome unknown, the request may have been billed`);
    }
    const wait = retryDelaysMs[attempt];
    if (res.ok || !retryBusy || !RETRYABLE.has(res.status) || wait === undefined) break;
    await new Promise((r) => setTimeout(r, wait));
  }
  if (!res.ok) throw new ProviderError(provider, res.status, text.slice(0, 500));
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError(provider, res.status, "Response was not JSON");
  }
}

// Never convert a malformed/missing metered response into zero usage. Reported counts are not proof of tariff, cost or authority.
function usageCount(provider: string, value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new ProviderError(provider, 200, "Invalid reported usage: " + field);
  return value;
}
function optionalCount(provider: string, value: unknown, field: string): number | null {
  return value == null ? null : usageCount(provider, value, field);
}
function identity(provider: string, value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(value)) throw new ProviderError(provider, 200, "Invalid provider response " + field);
  return value;
}
function observedUsage(provider: string, requestedModel: string, j: any, maxOutputTokens: number): ReportedUsage {
  const u = j?.usage;
  if (!u || typeof u !== "object" || Array.isArray(u)) throw new ProviderError(provider, 200, "Missing reported usage");
  const responseId = identity(provider, j.id, "ID"), reportedModel = identity(provider, j.model, "model");
  // Preserve both identities. Aliases are legitimate for legacy chat but cannot establish a paid pinned-tariff match.
  const anthropic = provider === "anthropic";
  const input = usageCount(provider, anthropic ? u.input_tokens : u.prompt_tokens, "input");
  const outputTokens = usageCount(provider, anthropic ? u.output_tokens : u.completion_tokens, "output");
  const cacheReadTokens = optionalCount(provider, anthropic ? u.cache_read_input_tokens : u.prompt_tokens_details?.cached_tokens, "cache read");
  const cacheWriteTokens = optionalCount(provider, anthropic ? u.cache_creation_input_tokens : u.prompt_tokens_details?.cache_write_tokens, "cache write");
  const reasoningTokens = optionalCount(provider, anthropic ? null : u.completion_tokens_details?.reasoning_tokens, "reasoning");
  const totalInputTokens = anthropic ? input + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) : input;
  if (!Number.isSafeInteger(totalInputTokens + outputTokens) || outputTokens > maxOutputTokens || (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) > totalInputTokens || (reasoningTokens ?? 0) > outputTokens) throw new ProviderError(provider, 200, "Reported usage exceeds bounds");
  if (!anthropic && usageCount(provider, u.total_tokens, "total") !== totalInputTokens + outputTokens) throw new ProviderError(provider, 200, "Inconsistent reported token total");
  return { provider, requestedModel, reportedModel, responseId, totalInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens };
}

// Each provider's own shape for text plus images; a message without images stays plain text, as before.
const anthropicMessage = (m: ChatMessage) => m.role === "user" && m.images?.length
  ? { role: m.role, content: [...m.images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mediaType, data: i.data } })), { type: "text", text: m.content }] }
  : { role: m.role, content: m.content };
const chatCompletionsMessage = (m: ChatMessage) => m.role === "user" && m.images?.length
  ? { role: m.role, content: [{ type: "text", text: m.content }, ...m.images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mediaType};base64,${i.data}` } }))] }
  : { role: m.role, content: m.content };

/**
 * ARN-205: prompt caching. An agent re-sends its whole conversation every reply, so two cache breakpoints mark it:
 * the system prompt (rules and tools, identical across a run's tasks) and the newest message (so the next reply reads
 * everything before it from the cache at a tenth of the price). Nothing in the cached prefix changes between replies:
 * no timestamps or ids, and the loop only appends. The 5-minute cache fits a task's replies, which come seconds apart;
 * a 1-hour cache costs twice as much to write and would only pay off for reviews more than 5 minutes apart.
 */
const CACHE = { type: "ephemeral" } as const;
function anthropicCached(system: string, rest: ChatMessage[]): { system?: unknown[]; messages: any[] } {
  const messages: any[] = rest.map(anthropicMessage);
  const last = messages[messages.length - 1];
  if (last) {
    const blocks = typeof last.content === "string" ? [{ type: "text", text: last.content }] : [...last.content];
    blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: CACHE };
    messages[messages.length - 1] = { role: last.role, content: blocks };
  }
  return { ...(system ? { system: [{ type: "text", text: system, cache_control: CACHE }] } : {}), messages };
}

function splitSystem(messages: ChatMessage[]): { system: string; rest: ChatMessage[] } {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  return { system, rest: messages.filter((m) => m.role !== "system") };
}

/**
 * ARN-12 A07: stop reasons from the Messages API reference (platform.claude.com, "Stop reasons and fallback", read
 * 2026-12-16). The engine sends no tools, so tool_use and pause_turn are not expected. A refusal arrives as HTTP 200
 * and is not an answer; anything unlisted fails closed rather than being read as a finished reply. Returns truncated.
 */
function anthropicStop(j: any): boolean {
  const reason = j.stop_reason;
  if (reason === "end_turn" || reason === "stop_sequence") return false;
  if (reason === "max_tokens" || reason === "model_context_window_exceeded") return true;
  if (reason === "refusal") throw new ProviderError("anthropic", 200, "Model refused the request (stop_reason refusal)");
  throw new ProviderError("anthropic", 200, "Unexpected stop_reason " + JSON.stringify(reason ?? null).slice(0, 60));
}

export function anthropicClient(apiKey: string, model: string, f: Fetch = fetch): ModelClient {
  return {
    async chat(messages, { maxOutputTokens, cache }) {
      const { system, rest } = splitSystem(messages);
      const body = cache === false
        ? { ...(system ? { system } : {}), messages: rest.map(anthropicMessage) }
        : anthropicCached(system, rest);
      const j = await postJson(
        f,
        "anthropic",
        "https://api.anthropic.com/v1/messages",
        { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        { model, max_tokens: maxOutputTokens, ...body },
      );
      if (j?.type !== "message" || j?.role !== "assistant" || !Array.isArray(j.content)) throw new ProviderError("anthropic", 200, "Invalid response shape");
      const reportedUsage = observedUsage("anthropic", model, j, maxOutputTokens);
      const truncated = anthropicStop(j);
      const text = j.content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("");
      if (typeof text !== "string") throw new ProviderError("anthropic", 200, "Invalid response text");
      return { text, inputTokens: reportedUsage.totalInputTokens, outputTokens: reportedUsage.outputTokens, reportedUsage, truncated };
    },
  };
}

/**
 * ARN-12 A07: the first choice of a Chat Completions answer (developers.openai.com chat completion object, read
 * 2026-12-16). finish_reason is stop, length, tool_calls, content_filter or the deprecated function_call. The engine
 * sends no tools, and a refusal or a filtered reply is not an answer, so only stop and length are accepted. A missing
 * message, missing text or a non-empty `refusal` fails closed instead of becoming an empty reply.
 */
function chatCompletionsAnswer(provider: string, j: any): { text: string; truncated: boolean } {
  const choice = Array.isArray(j?.choices) ? j.choices[0] : undefined;
  const message = choice?.message;
  if (!message || typeof message !== "object") throw new ProviderError(provider, 200, "Missing response message");
  if (typeof message.refusal === "string" && message.refusal.trim()) throw new ProviderError(provider, 200, "Model refused the request (message.refusal)");
  const reason = choice.finish_reason;
  if (reason === "content_filter") throw new ProviderError(provider, 200, "Reply withheld by the provider's content filter (finish_reason content_filter)");
  if (reason !== "stop" && reason !== "length") throw new ProviderError(provider, 200, "Unexpected finish_reason " + JSON.stringify(reason ?? null).slice(0, 60));
  if (typeof message.content !== "string") throw new ProviderError(provider, 200, "Invalid response text");
  return { text: message.content, truncated: reason === "length" };
}

/** OpenAI speaks the chat-completions shape. Perplexity moved to its Agent API (perplexityAgentClient). */
export function chatCompletionsClient(provider: string, baseUrl: string, apiKey: string, model: string, f: Fetch = fetch): ModelClient {
  return {
    async chat(messages, { maxOutputTokens }) {
      const body: Record<string, unknown> = { model, messages: messages.map(chatCompletionsMessage) };
      body[provider === "openai" ? "max_completion_tokens" : "max_tokens"] = maxOutputTokens;
      const j = await postJson(f, provider, `${baseUrl}/chat/completions`, { authorization: `Bearer ${apiKey}` }, body);
      const reportedUsage = observedUsage(provider, model, j, maxOutputTokens);
      const { text, truncated } = chatCompletionsAnswer(provider, j);
      const citations: string[] = Array.isArray(j.citations) ? j.citations : [];
      const withCites = citations.length ? `${text}\n\nSources:\n${citations.map((c) => `- ${c}`).join("\n")}` : text;
      return {
        text: withCites,
        inputTokens: reportedUsage.totalInputTokens,
        outputTokens: reportedUsage.outputTokens,
        reportedUsage,
        truncated,
      };
    },
  };
}

/**
 * ARN-12 A07: Perplexity's Agent API. Perplexity ended support for Sonar Chat Completions on 2026-09-27 and now serves
 * those requests by reformulating them as Agent API requests (docs.perplexity.ai, "Migrate from Sonar", read
 * 2026-12-16), so the engine calls POST /v1/agent directly with the documented fields:
 * - request: model (provider/model, so "sonar" is sent as "perplexity/sonar"), input (message items), instructions
 *   (the system prompt), max_output_tokens, tools [web_search], store false, and a small max_steps bound;
 * - response: status (completed | incomplete | failed | in_progress | queued | cancelled), error, output items
 *   (message items hold output_text parts; search_results items hold the sources), and usage with input_tokens,
 *   output_tokens, total_tokens, optional input_tokens_details cache counts and optional cost.total_cost in USD.
 * Shapes are checked against the documentation and fake responses only; no live call has been made.
 */
export const PERPLEXITY_AGENT_URL = "https://api.perplexity.ai/v1/agent";
const PERPLEXITY_MAX_STEPS = 3;

const agentInput = (m: ChatMessage) => m.role === "user" && m.images?.length
  ? { type: "message", role: m.role, content: [{ type: "input_text", text: m.content }, ...m.images.map((i) => ({ type: "input_image", image_url: `data:${i.mediaType};base64,${i.data}` }))] }
  : { type: "message", role: m.role, content: m.content };

function agentUsage(model: string, j: any, maxOutputTokens: number): ReportedUsage {
  const u = j?.usage;
  if (!u || typeof u !== "object" || Array.isArray(u)) throw new ProviderError("perplexity", 200, "Missing reported usage");
  const responseId = identity("perplexity", j.id, "ID"), reportedModel = identity("perplexity", j.model, "model");
  const totalInputTokens = usageCount("perplexity", u.input_tokens, "input");
  const outputTokens = usageCount("perplexity", u.output_tokens, "output");
  const d = u.input_tokens_details;
  const cacheReadTokens = optionalCount("perplexity", d?.cache_read_input_tokens, "cache read");
  const cacheWriteTokens = optionalCount("perplexity", d?.cache_creation_input_tokens, "cache write");
  if (!Number.isSafeInteger(totalInputTokens + outputTokens) || outputTokens > maxOutputTokens || (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) > totalInputTokens) throw new ProviderError("perplexity", 200, "Reported usage exceeds bounds");
  if (usageCount("perplexity", u.total_tokens, "total") !== totalInputTokens + outputTokens) throw new ProviderError("perplexity", 200, "Inconsistent reported token total");
  const out: ReportedUsage = { provider: "perplexity", requestedModel: model, reportedModel, responseId, totalInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens: null };
  if (u.cost != null) {
    const c = u.cost, total = c?.total_cost;
    if (c?.currency !== "USD" || typeof total !== "number" || !Number.isFinite(total) || total < 0) throw new ProviderError("perplexity", 200, "Invalid reported cost");
    out.reportedCostUsd = total;
  }
  return out;
}

function agentSources(output: any[]): string[] {
  const urls: string[] = [];
  for (const item of output) {
    if (item?.type !== "search_results" || !Array.isArray(item.results)) continue;
    for (const r of item.results) {
      if (typeof r?.url === "string" && /^https?:\/\/[^\s]{1,2000}$/.test(r.url) && !urls.includes(r.url)) urls.push(r.url);
    }
  }
  return urls.slice(0, 10);
}

export function perplexityAgentClient(apiKey: string, model: string, f: Fetch = fetch): ModelClient {
  const agentModel = model.includes("/") ? model : `perplexity/${model}`;
  return {
    async chat(messages, { maxOutputTokens }) {
      const { system, rest } = splitSystem(messages);
      const j = await postJson(f, "perplexity", PERPLEXITY_AGENT_URL, { authorization: `Bearer ${apiKey}` }, {
        model: agentModel,
        input: rest.map(agentInput),
        ...(system ? { instructions: system } : {}),
        max_output_tokens: maxOutputTokens,
        max_steps: PERPLEXITY_MAX_STEPS,
        tools: [{ type: "web_search" }],
        store: false,
      });
      if (j?.object !== "response" || !Array.isArray(j.output)) throw new ProviderError("perplexity", 200, "Invalid response shape");
      const reportedUsage = agentUsage(agentModel, j, maxOutputTokens);
      if (j.error != null) throw new ProviderError("perplexity", 200, "Provider reported an error: " + String(j.error?.code ?? j.error?.message ?? "unknown").slice(0, 120));
      // incomplete: the answer stopped early (for example at max_output_tokens); anything but completed is not an answer.
      if (j.status !== "completed" && j.status !== "incomplete") throw new ProviderError("perplexity", 200, "Response status " + JSON.stringify(j.status ?? null).slice(0, 40));
      const parts = j.output.filter((o: any) => o?.type === "message").flatMap((o: any) => Array.isArray(o.content) ? o.content : []);
      const text = parts.filter((p: any) => p?.type === "output_text").map((p: any) => p.text).join("");
      if (typeof text !== "string" || (j.status === "completed" && !text)) throw new ProviderError("perplexity", 200, "Missing response text");
      const sources = agentSources(j.output);
      return {
        text: sources.length ? `${text}\n\nSources:\n${sources.map((c) => `- ${c}`).join("\n")}` : text,
        inputTokens: reportedUsage.totalInputTokens,
        outputTokens: reportedUsage.outputTokens,
        reportedUsage,
        truncated: j.status === "incomplete",
      };
    },
  };
}

export function geminiClient(apiKey: string, model: string, f: Fetch = fetch): ModelClient {
  return {
    async chat(messages, { maxOutputTokens }) {
      const { system, rest } = splitSystem(messages);
      const j = await postJson(
        f,
        "gemini",
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        { "x-goog-api-key": apiKey },
        {
          ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
          contents: rest.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [...(m.role === "user" ? (m.images ?? []).map((i) => ({ inline_data: { mime_type: i.mediaType, data: i.data } })) : []), { text: m.content }] })),
          generationConfig: { maxOutputTokens },
        },
        true, // Legacy free-tier client only; buildClients refuses suspended Gemini.
      );
      const text = (j.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? "").join("");
      return {
        text,
        inputTokens: j.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: j.usageMetadata?.candidatesTokenCount ?? 0,
        truncated: j.candidates?.[0]?.finishReason === "MAX_TOKENS",
      };
    },
  };
}

/**
 * Builds a client for each agent whose API key is present. Missing keys simply leave that agent offline.
 * Suspended agents (ARN-115) get no client even when their key is present, so they can never be called.
 */
export function buildClients(cfg: Config, f: Fetch = fetch): Partial<Record<AgentKey, ModelClient>> {
  const out: Partial<Record<AgentKey, ModelClient>> = {};
  const add = (key: AgentKey, apiKey: string | undefined, make: (k: string) => ModelClient) => {
    if (apiKey && !isSuspended(key)) out[key] = make(apiKey);
  };
  add("claude", cfg.keys.anthropic, (k) => anthropicClient(k, cfg.models.claude, f));
  add("chatgpt", cfg.keys.openai, (k) => chatCompletionsClient("openai", "https://api.openai.com/v1", k, cfg.models.chatgpt, f));
  add("gemini", cfg.keys.gemini, (k) => geminiClient(k, cfg.models.gemini, f));
  add("perplexity", cfg.keys.perplexity, (k) => perplexityAgentClient(k, cfg.models.perplexity, f));
  return out;
}
