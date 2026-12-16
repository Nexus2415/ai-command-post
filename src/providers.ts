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
}

export interface ChatResult {
  reportedUsage?: ReportedUsage;
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** True when the provider stopped because the reply hit the output-token limit, so the text is cut off. */
  truncated?: boolean;
  /**
   * ARN-282: the provider answered (and reported usage, which is still settled) but gave no usable reply: a refusal,
   * a content filter, or a stop the engine never asks for. A short fixed classification, never provider or model text.
   * The caller must not use `text` when this is set.
   */
  declined?: string;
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
    res = await f(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      redirect: "error", // Do not silently repeat a POST or send its body to a different origin.
      signal: AbortSignal.timeout(120_000),
    });
    text = await res.text();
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

// ARN-282: stop and finish reasons from the providers' own API references (checked 2026-12-16). The engine sends no
// tools, so a tool or server-tool stop is unexpected. An unknown or missing value fails closed instead of passing as text.
const ANTHROPIC_STOPS: Record<string, "ok" | "truncated"> = { end_turn: "ok", stop_sequence: "ok", max_tokens: "truncated", model_context_window_exceeded: "truncated" };
const CHAT_FINISHES: Record<string, "ok" | "truncated"> = { stop: "ok", length: "truncated" };
const reasonLabel = (value: unknown): string => typeof value === "string" && /^[a-z_]{1,40}$/.test(value) ? value : "missing";
function stopOutcome(table: Record<string, "ok" | "truncated">, value: unknown, declinedAs: Record<string, string>): { truncated: boolean; declined?: string } {
  const key = typeof value === "string" ? value : "";
  if (Object.hasOwn(declinedAs, key)) return { truncated: false, declined: declinedAs[key]! };
  if (!Object.hasOwn(table, key)) return { truncated: false, declined: `unexpected stop reason ${reasonLabel(value)}` };
  return { truncated: table[key] === "truncated" };
}

function splitSystem(messages: ChatMessage[]): { system: string; rest: ChatMessage[] } {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  return { system, rest: messages.filter((m) => m.role !== "system") };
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
      const reportedUsage = observedUsage("anthropic", model, j, maxOutputTokens);
      const text = (Array.isArray(j.content) ? j.content : []).filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("");
      const outcome = stopOutcome(ANTHROPIC_STOPS, j.stop_reason, { refusal: "refusal" });
      return { text, inputTokens: reportedUsage.totalInputTokens, outputTokens: reportedUsage.outputTokens, reportedUsage, truncated: outcome.truncated, ...(outcome.declined ? { declined: outcome.declined } : {}) };
    },
  };
}

/** OpenAI and Perplexity both speak the chat-completions shape. */
export function chatCompletionsClient(provider: string, baseUrl: string, apiKey: string, model: string, f: Fetch = fetch): ModelClient {
  return {
    async chat(messages, { maxOutputTokens }) {
      const body: Record<string, unknown> = { model, messages: messages.map(chatCompletionsMessage) };
      body[provider === "openai" ? "max_completion_tokens" : "max_tokens"] = maxOutputTokens;
      const j = await postJson(f, provider, `${baseUrl}/chat/completions`, { authorization: `Bearer ${apiKey}` }, body);
      const reportedUsage = observedUsage(provider, model, j, maxOutputTokens);
      const choice = j.choices?.[0];
      const content = choice?.message?.content;
      if (content != null && typeof content !== "string") throw new ProviderError(provider, 200, "Invalid response text");
      const refusal = choice?.message?.refusal;
      const outcome = typeof refusal === "string" && refusal.trim()
        ? { truncated: false, declined: "refusal" }
        : content == null
          ? { truncated: false, declined: "no text content" }
          : stopOutcome(CHAT_FINISHES, choice?.finish_reason, { content_filter: "content filter" });
      const text: string = content ?? "";
      const citations: string[] = Array.isArray(j.citations) ? j.citations : [];
      const withCites = citations.length ? `${text}\n\nSources:\n${citations.map((c) => `- ${c}`).join("\n")}` : text;
      return {
        text: withCites,
        inputTokens: reportedUsage.totalInputTokens,
        outputTokens: reportedUsage.outputTokens,
        reportedUsage,
        truncated: outcome.truncated,
        ...(outcome.declined ? { declined: outcome.declined } : {}),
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
  add("perplexity", cfg.keys.perplexity, (k) => chatCompletionsClient("perplexity", "https://api.perplexity.ai", k, cfg.models.perplexity, f));
  return out;
}
