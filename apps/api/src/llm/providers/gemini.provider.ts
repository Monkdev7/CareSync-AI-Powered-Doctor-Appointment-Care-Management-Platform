import { LLMProviderError, type LLMOptions, type LLMProvider, type LLMResponse, type LLMTask } from "../llm.provider.js";
import { PostVisitSummarySchema, PreVisitSummarySchema } from "../summary-schemas.js";
import type { FetchLike } from "./openai.provider.js";

export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
export const DEFAULT_GEMINI_MODEL = "gemini-3.1-flash-lite";

/** generateContent endpoint for a model (the key goes in a header, never in the URL). */
export const geminiGenerateUrl = (model: string) => `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;

export interface GeminiProviderOptions {
  apiKey: string;
  model: string;
  /** Per-attempt timeout in milliseconds (LLM_TIMEOUT_MS). */
  timeoutMs: number;
  /** Retries after the first attempt, for transient failures only (LLM_MAX_RETRIES). */
  maxRetries: number;
  /** GEMINI_SYNTHETIC_DATA_ONLY: must be true or every request is refused. */
  syntheticDataOnly: boolean;
  /** GEMINI_ALLOWED_PATIENT_IDS: the only patients whose (synthetic) data may be sent. */
  allowedPatientIds: readonly string[];
  /** Injected for tests; defaults to global fetch. */
  fetch?: FetchLike;
  /** Injected for tests; defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Base backoff in ms (doubles per retry). */
  backoffMs?: number;
}

const MAX_BACKOFF_MS = 10_000;
/**
 * Floor for maxOutputTokens. Gemini counts any internal "thinking" tokens against
 * this limit, so the small per-task budgets used for OpenAI could truncate the JSON.
 */
const MIN_OUTPUT_TOKENS = 2048;
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** finishReason values that mean the output was withheld by a safety / policy filter. */
const BLOCKED_FINISH_REASONS = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"]);

/** Only short enum-like tokens from Google's responses are ever copied into messages. */
const safeToken = (v: unknown): string | null => (typeof v === "string" && /^[A-Z0-9_]{1,64}$/i.test(v) ? v : null);

/**
 * JSON Schemas sent as generationConfig.responseJsonSchema. They mirror the Zod
 * schemas in summary-schemas.ts (which remain the authority: the output is
 * validated against them after parsing). Length limits are left to Zod.
 */
export const GEMINI_RESPONSE_SCHEMAS: Record<LLMTask, Record<string, unknown>> = {
  pre_visit: {
    type: "object",
    properties: {
      urgencyLevel: { type: "string", enum: ["LOW", "MEDIUM", "HIGH"] },
      chiefComplaint: { type: "string", description: "One or two sentences, 5 to 500 characters" },
      suggestedQuestions: {
        type: "array",
        items: { type: "string", description: "A specific clarifying question, 5 to 300 characters" },
        minItems: 3,
        maxItems: 3,
      },
    },
    required: ["urgencyLevel", "chiefComplaint", "suggestedQuestions"],
    additionalProperties: false,
  },
  post_visit: {
    type: "object",
    properties: {
      patientExplanation: { type: "string", description: "10 to 1000 characters" },
      medicationSchedule: { type: "string", description: "5 to 500 characters" },
      followUpSteps: { type: "string", description: "5 to 500 characters" },
    },
    required: ["patientExplanation", "medicationSchedule", "followUpSteps"],
    additionalProperties: false,
  },
};

const OUTPUT_SCHEMAS = { pre_visit: PreVisitSummarySchema, post_visit: PostVisitSummarySchema } as const;

/** Parse Google's RetryInfo delay ("12s", "1.5s") from an error body. */
function retryDelayMs(body: any): number | undefined {
  const details = Array.isArray(body?.error?.details) ? body.error.details : [];
  for (const d of details) {
    const m = typeof d?.retryDelay === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(d.retryDelay) : null;
    if (m) return Math.round(Number(m[1]) * 1000);
  }
  return undefined;
}

/**
 * Google Gemini (Generative Language API, generateContent) provider.
 *
 * Synthetic-data-only: the Gemini free tier may use submitted content to improve
 * Google's products, so real patient data must never be sent. Before anything is
 * built or transmitted, every request must (1) run with syntheticDataOnly=true and
 * (2) name a patient (options.patientId) on the explicit allowlist. Otherwise it is
 * refused with a non-retryable "privacy_blocked" error; there is no fallback to
 * another provider.
 *
 * - Structured output: responseMimeType application/json plus a JSON Schema; the
 *   text is parsed and validated with the shared Zod schema before it is returned.
 * - Empty, malformed, truncated (MAX_TOKENS) and safety-blocked responses are
 *   rejected as bad_response (not retried).
 * - Each attempt has its own timeout. HTTP 429, 5xx, timeouts and network errors
 *   are retried up to maxRetries times with capped exponential backoff (Retry-After
 *   or Google's RetryInfo honoured). 400/401/403 and other 4xx are permanent.
 * - Error messages carry only status codes and Google's enum codes: never the API
 *   key, the prompt, the patient id or any model output. Nothing is logged here.
 */
export class GeminiProvider implements LLMProvider {
  name = "gemini";
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly allowed: ReadonlySet<string>;

  constructor(private readonly opts: GeminiProviderOptions) {
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.sleep = opts.sleep ?? defaultSleep;
    this.allowed = new Set(opts.allowedPatientIds.map((id) => id.trim().toLowerCase()).filter(Boolean));
  }

  get model(): string {
    return this.opts.model;
  }

  /** The synthetic-data guard. Runs before any request is constructed. */
  private assertSyntheticPatient(patientId: string | null | undefined): void {
    if (this.opts.syntheticDataOnly !== true) {
      throw new LLMProviderError("privacy_blocked", "Gemini request blocked: GEMINI_SYNTHETIC_DATA_ONLY is not enabled");
    }
    if (this.allowed.size === 0) {
      throw new LLMProviderError("privacy_blocked", "Gemini request blocked: GEMINI_ALLOWED_PATIENT_IDS is empty");
    }
    const id = typeof patientId === "string" ? patientId.trim().toLowerCase() : "";
    if (!id || !this.allowed.has(id)) {
      throw new LLMProviderError(
        "privacy_blocked",
        "Gemini request blocked: the patient is not on the synthetic-data allowlist (GEMINI_ALLOWED_PATIENT_IDS)"
      );
    }
  }

  async generate(prompt: string, options?: LLMOptions): Promise<LLMResponse> {
    // 1. Privacy guard first: nothing below runs for a non-allowlisted patient.
    this.assertSyntheticPatient(options?.patientId);

    const task = options?.task;
    if (task !== "pre_visit" && task !== "post_visit") {
      throw new LLMProviderError("client", "Gemini request rejected locally: a summary task (pre_visit or post_visit) is required");
    }

    const maxAttempts = 1 + Math.max(0, Math.floor(this.opts.maxRetries));
    let last: LLMProviderError | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const content = await this.attempt(prompt, task, options);
        return { content, provider: "gemini", model: this.opts.model };
      } catch (e) {
        const err = e instanceof LLMProviderError ? e : new LLMProviderError("network", "Gemini request failed");
        last = new LLMProviderError(err.kind, err.message, err.status, attempt);
        if (!err.retryable || attempt === maxAttempts) break;
        const retryAfter = (e as { retryAfterMs?: number }).retryAfterMs;
        const backoff = Math.min(MAX_BACKOFF_MS, retryAfter ?? (this.opts.backoffMs ?? 500) * 2 ** (attempt - 1));
        await this.sleep(backoff);
      }
    }
    throw last!;
  }

  private async attempt(prompt: string, task: LLMTask, options?: LLMOptions): Promise<string> {
    const body = {
      ...(options?.system ? { systemInstruction: { parts: [{ text: options.system }] } } : {}),
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: options?.temperature ?? 0.3,
        maxOutputTokens: Math.max(options?.maxTokens ?? 1000, MIN_OUTPUT_TOKENS),
        responseMimeType: "application/json",
        responseJsonSchema: GEMINI_RESPONSE_SCHEMAS[task],
      },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await this.fetchImpl(geminiGenerateUrl(this.opts.model), {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": this.opts.apiKey },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (e: any) {
      if (controller.signal.aborted || e?.name === "AbortError") {
        throw new LLMProviderError("timeout", `Gemini request timed out after ${this.opts.timeoutMs} ms`);
      }
      throw new LLMProviderError("network", "Gemini request failed (network error)");
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const status = response.status;
      let errBody: any = null;
      try {
        errBody = await response.json();
      } catch {
        // body is not JSON: status alone is enough
      }
      const code = safeToken(errBody?.error?.status);
      const suffix = code ? ` (${code})` : "";
      if (status === 401 || status === 403) {
        throw new LLMProviderError("auth", `Gemini authentication failed: HTTP ${status}${suffix}. Check GEMINI_API_KEY.`, status);
      }
      if (status === 429) {
        const err = new LLMProviderError("rate_limit", `Gemini rate limit: HTTP 429${suffix}`, status);
        const raw = response.headers.get("retry-after");
        const seconds = raw === null || raw.trim() === "" ? NaN : Number(raw);
        const ms = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : retryDelayMs(errBody);
        if (ms !== undefined) (err as any).retryAfterMs = ms;
        throw err;
      }
      if (status >= 500) throw new LLMProviderError("server", `Gemini server error: HTTP ${status}${suffix}`, status);
      throw new LLMProviderError("client", `Gemini request rejected: HTTP ${status}${suffix}`, status);
    }

    let data: any;
    try {
      data = await response.json();
    } catch {
      throw new LLMProviderError("bad_response", "Gemini returned a non-JSON response");
    }

    const blockReason = safeToken(data?.promptFeedback?.blockReason);
    if (data?.promptFeedback?.blockReason !== undefined) {
      throw new LLMProviderError("bad_response", `Gemini blocked the request${blockReason ? ` (${blockReason})` : ""}`);
    }
    const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : undefined;
    if (!candidate) throw new LLMProviderError("bad_response", "Gemini response had no candidates");

    const finish = safeToken(candidate.finishReason);
    if (finish === "MAX_TOKENS") throw new LLMProviderError("bad_response", "Gemini response was truncated (max output tokens reached)");
    if (finish && BLOCKED_FINISH_REASONS.has(finish)) throw new LLMProviderError("bad_response", `Gemini response was blocked (${finish})`);
    if (finish !== "STOP") throw new LLMProviderError("bad_response", `Gemini response did not complete (${finish ?? "no finish reason"})`);

    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const text = parts
      .filter((p: any) => p && p.thought !== true && typeof p.text === "string")
      .map((p: any) => p.text as string)
      .join("");
    if (text.trim() === "") throw new LLMProviderError("bad_response", "Gemini response had no text content");

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new LLMProviderError("bad_response", "Gemini output is not valid JSON");
    }
    const parsed = OUTPUT_SCHEMAS[task].safeParse(json);
    if (!parsed.success) {
      // Field paths only: Zod messages can echo the (clinical) output values.
      const fields = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "(root)"))].slice(0, 5).join(", ");
      throw new LLMProviderError("bad_response", `Gemini output failed schema validation (${fields})`);
    }
    return text;
  }
}
