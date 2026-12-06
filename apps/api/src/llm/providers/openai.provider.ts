import { LLMProviderError, type LLMOptions, type LLMProvider, type LLMResponse } from "../llm.provider.js";

export const OPENAI_CHAT_URL = "https://api.openai.com/v1/chat/completions";

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export interface OpenAIProviderOptions {
  apiKey: string;
  model: string;
  /** Per-attempt timeout in milliseconds. */
  timeoutMs: number;
  /** Retries after the first attempt, for transient failures only (LLM_MAX_RETRIES). */
  maxRetries: number;
  /** Injected for tests; defaults to global fetch. */
  fetch?: FetchLike;
  /** Injected for tests; defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Base backoff in ms (doubles per retry). */
  backoffMs?: number;
}

const MAX_BACKOFF_MS = 10_000;
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * OpenAI Chat Completions provider.
 *
 * - Each attempt has its own timeout (AbortController).
 * - Transient failures are retried up to `maxRetries` times with exponential
 *   backoff (Retry-After honoured, capped): HTTP 429, 5xx, timeouts and network
 *   errors. Authentication (401/403) and other 4xx errors are permanent.
 * - A response without usable message content is a bad_response (not retried).
 * - Error messages carry only the status / error type, never the key or prompt.
 */
export class OpenAIProvider implements LLMProvider {
  name = "openai";
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: OpenAIProviderOptions) {
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.sleep = opts.sleep ?? defaultSleep;
  }

  get model(): string {
    return this.opts.model;
  }

  async generate(prompt: string, options?: LLMOptions): Promise<LLMResponse> {
    const maxAttempts = 1 + Math.max(0, Math.floor(this.opts.maxRetries));
    let last: LLMProviderError | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const content = await this.attempt(prompt, options);
        return { content, provider: "openai", model: this.opts.model };
      } catch (e) {
        const err = e instanceof LLMProviderError ? e : new LLMProviderError("network", "OpenAI request failed");
        last = new LLMProviderError(err.kind, err.message, err.status, attempt);
        if (!err.retryable || attempt === maxAttempts) break;
        const retryAfter = (e as { retryAfterMs?: number }).retryAfterMs;
        const backoff = Math.min(MAX_BACKOFF_MS, retryAfter ?? (this.opts.backoffMs ?? 500) * 2 ** (attempt - 1));
        await this.sleep(backoff);
      }
    }
    throw last!;
  }

  private async attempt(prompt: string, options?: LLMOptions): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
    const messages = [
      ...(options?.system ? [{ role: "system", content: options.system }] : []),
      { role: "user", content: prompt },
    ];
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await this.fetchImpl(OPENAI_CHAT_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.opts.apiKey}` },
        body: JSON.stringify({
          model: this.opts.model,
          messages,
          temperature: options?.temperature ?? 0.3,
          max_tokens: options?.maxTokens ?? 1000,
          response_format: { type: "json_object" },
        }),
        signal: controller.signal,
      });
    } catch (e: any) {
      if (controller.signal.aborted || e?.name === "AbortError") {
        throw new LLMProviderError("timeout", `OpenAI request timed out after ${this.opts.timeoutMs} ms`);
      }
      throw new LLMProviderError("network", "OpenAI request failed (network error)");
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const status = response.status;
      let type = "";
      try {
        const body = (await response.json()) as any;
        const t = body?.error?.type ?? body?.error?.code;
        if (typeof t === "string" && /^[a-z0-9_.-]{1,64}$/i.test(t)) type = ` (${t})`;
      } catch {
        // body is not JSON: status alone is enough
      }
      if (status === 401 || status === 403) throw new LLMProviderError("auth", `OpenAI authentication failed: HTTP ${status}${type}. Check LLM_API_KEY.`, status);
      if (status === 429) {
        const err = new LLMProviderError("rate_limit", `OpenAI rate limit: HTTP 429${type}`, status);
        const ra = Number(response.headers.get("retry-after"));
        if (Number.isFinite(ra) && ra >= 0) (err as any).retryAfterMs = ra * 1000;
        throw err;
      }
      if (status >= 500) throw new LLMProviderError("server", `OpenAI server error: HTTP ${status}${type}`, status);
      throw new LLMProviderError("client", `OpenAI request rejected: HTTP ${status}${type}`, status);
    }

    let data: any;
    try {
      data = await response.json();
    } catch {
      throw new LLMProviderError("bad_response", "OpenAI returned a non-JSON response");
    }
    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== "string" || content.trim() === "") {
      throw new LLMProviderError("bad_response", "OpenAI response had no message content");
    }
    if (choice?.finish_reason === "length") {
      throw new LLMProviderError("bad_response", "OpenAI response was truncated (max tokens reached)");
    }
    return content;
  }
}
