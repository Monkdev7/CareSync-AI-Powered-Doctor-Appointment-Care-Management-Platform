import { LLMConfigError, type LLMProvider } from "./llm.provider.js";
import { MockLLMProvider } from "./providers/mock.provider.js";
import { OpenAIProvider, type FetchLike } from "./providers/openai.provider.js";
import { DEFAULT_GEMINI_MODEL, GeminiProvider } from "./providers/gemini.provider.js";

export const SUPPORTED_LLM_PROVIDERS = ["mock", "openai", "gemini"] as const;
export type LLMProviderName = (typeof SUPPORTED_LLM_PROVIDERS)[number];

export interface LLMConfig {
  provider: LLMProviderName;
  model: string;
  apiKey: string;
  timeoutMs: number;
  maxRetries: number;
  /** Gemini only: GEMINI_SYNTHETIC_DATA_ONLY (must be true). */
  syntheticDataOnly?: boolean;
  /** Gemini only: GEMINI_ALLOWED_PATIENT_IDS (validated UUIDs, lower-cased). */
  allowedPatientIds?: string[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GEMINI_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Gemini settings (synthetic test data only). Messages name variables only:
 * never the key and never the patient ids.
 */
function resolveGeminiConfig(raw: Record<string, string | undefined>) {
  const apiKey = raw.GEMINI_API_KEY?.trim() ?? "";
  if (!apiKey) throw new LLMConfigError('LLM_PROVIDER is "gemini" but GEMINI_API_KEY is not set');
  const model = raw.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
  if (!GEMINI_MODEL_RE.test(model)) throw new LLMConfigError("GEMINI_MODEL is not a valid model name");
  if (raw.GEMINI_SYNTHETIC_DATA_ONLY?.trim().toLowerCase() !== "true") {
    throw new LLMConfigError(
      'LLM_PROVIDER is "gemini" but GEMINI_SYNTHETIC_DATA_ONLY is not "true". Gemini may only receive synthetic test data; opt in explicitly.'
    );
  }
  const entries = (raw.GEMINI_ALLOWED_PATIENT_IDS ?? "").split(/[\s,]+/).filter(Boolean);
  if (entries.length === 0) {
    throw new LLMConfigError('LLM_PROVIDER is "gemini" but GEMINI_ALLOWED_PATIENT_IDS is empty: list the synthetic test patient UUIDs');
  }
  const invalid = entries.findIndex((id) => !UUID_RE.test(id));
  if (invalid !== -1) {
    throw new LLMConfigError(`GEMINI_ALLOWED_PATIENT_IDS entry ${invalid + 1} is not a valid UUID`);
  }
  return { apiKey, model, allowedPatientIds: [...new Set(entries.map((id) => id.toLowerCase()))] };
}

const positiveInt = (raw: string | undefined, fallback: number, name: string, min: number, max: number): number => {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new LLMConfigError(`${name} must be an integer between ${min} and ${max} (got "${raw}")`);
  }
  return n;
};

/**
 * Validates the LLM settings. Never returns a silent fallback:
 * - LLM_PROVIDER must be "mock", "openai" or "gemini"; anything else (e.g. "anthropic") is an error.
 * - "openai" requires LLM_API_KEY.
 * - "gemini" requires GEMINI_API_KEY, GEMINI_SYNTHETIC_DATA_ONLY=true and a non-empty
 *   GEMINI_ALLOWED_PATIENT_IDS of valid UUIDs (synthetic test patients only).
 * - In production LLM_PROVIDER must be set explicitly, so a deployment can never
 *   run mock summaries just because the variable was forgotten.
 * Development keeps defaulting to the mock provider.
 */
export function resolveLLMConfig(raw: Record<string, string | undefined> = process.env): LLMConfig {
  const configured = raw.LLM_PROVIDER?.trim().toLowerCase();
  if (!configured && raw.NODE_ENV === "production") {
    throw new LLMConfigError('LLM_PROVIDER must be set in production ("openai" or "gemini" for real summaries, or "mock" explicitly)');
  }
  const provider = (configured || "mock") as string;
  if (!(SUPPORTED_LLM_PROVIDERS as readonly string[]).includes(provider)) {
    throw new LLMConfigError(`Unsupported LLM_PROVIDER "${provider}". Supported providers: ${SUPPORTED_LLM_PROVIDERS.join(", ")}`);
  }
  const apiKey = raw.LLM_API_KEY?.trim() ?? "";
  if (provider === "openai" && !apiKey) {
    throw new LLMConfigError('LLM_PROVIDER is "openai" but LLM_API_KEY is not set');
  }
  if (provider === "gemini") {
    const gemini = resolveGeminiConfig(raw);
    return {
      provider: "gemini",
      model: gemini.model,
      apiKey: gemini.apiKey,
      timeoutMs: positiveInt(raw.LLM_TIMEOUT_MS, 30_000, "LLM_TIMEOUT_MS", 1_000, 120_000),
      maxRetries: positiveInt(raw.LLM_MAX_RETRIES, 2, "LLM_MAX_RETRIES", 0, 5),
      syntheticDataOnly: true,
      allowedPatientIds: gemini.allowedPatientIds,
    };
  }
  return {
    provider: provider as LLMProviderName,
    model: raw.LLM_MODEL?.trim() || "gpt-4o-mini",
    apiKey,
    timeoutMs: positiveInt(raw.LLM_TIMEOUT_MS, 30_000, "LLM_TIMEOUT_MS", 1_000, 120_000),
    maxRetries: positiveInt(raw.LLM_MAX_RETRIES, 2, "LLM_MAX_RETRIES", 0, 5),
  };
}

let provider: LLMProvider | null = null;
let warnedMockInProduction = false;

/** Builds a provider from a validated configuration (tests may inject fetch/sleep). */
export function createLLMProvider(config: LLMConfig, deps: { fetch?: FetchLike; sleep?: (ms: number) => Promise<void> } = {}): LLMProvider {
  if (config.provider === "openai") {
    return new OpenAIProvider({ apiKey: config.apiKey, model: config.model, timeoutMs: config.timeoutMs, maxRetries: config.maxRetries, ...deps });
  }
  if (config.provider === "gemini") {
    // Never falls back: the provider refuses non-allowlisted patients itself.
    return new GeminiProvider({
      apiKey: config.apiKey,
      model: config.model,
      timeoutMs: config.timeoutMs,
      maxRetries: config.maxRetries,
      syntheticDataOnly: config.syntheticDataOnly === true,
      allowedPatientIds: config.allowedPatientIds ?? [],
      ...deps,
    });
  }
  return new MockLLMProvider();
}

/**
 * Get the configured LLM provider (singleton). Throws LLMConfigError on an
 * invalid configuration instead of silently using the mock.
 */
export function getLLMProvider(): LLMProvider {
  if (provider) return provider;
  const config = resolveLLMConfig();
  if (config.provider === "mock" && process.env.NODE_ENV === "production" && !warnedMockInProduction) {
    warnedMockInProduction = true;
    console.warn("[llm] LLM_PROVIDER=mock in production: AI summaries are mock output, not real model output");
  }
  provider = createLLMProvider(config);
  return provider;
}

/** Reset provider (for testing) */
export function resetLLMProvider(): void {
  provider = null;
}
