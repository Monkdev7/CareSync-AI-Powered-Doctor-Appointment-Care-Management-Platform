/**
 * Abstract LLM provider interface.
 * Concrete implementations: OpenAI, Gemini and Mock (see llm.service.ts for selection).
 */
export type LLMTask = "pre_visit" | "post_visit";

export interface LLMOptions {
  temperature?: number;
  maxTokens?: number;
  /** System instruction (role and rules). The prompt argument carries the user message. */
  system?: string;
  /** Which workflow is calling (used by the mock provider; informational otherwise). */
  task?: LLMTask;
  /**
   * Patient whose data the prompt contains. Providers that may only receive
   * synthetic data (Gemini) refuse the request unless this id is allowlisted.
   */
  patientId?: string | null;
}
export interface LLMResponse {
  content: string;
  provider: string;
  model: string;
}
export interface LLMProvider {
  name: string;
  generate(prompt: string, options?: LLMOptions): Promise<LLMResponse>;
}

/**
 * Provider failure with a safe, non-sensitive message (status code / error type
 * only: never the API key, the prompt or patient content).
 */
export type LLMErrorKind =
  | "auth"
  | "rate_limit"
  | "server"
  | "timeout"
  | "network"
  | "bad_response"
  | "client"
  /** Refused locally before any request (synthetic-data-only guard). Never retried. */
  | "privacy_blocked";
export class LLMProviderError extends Error {
  constructor(
    public readonly kind: LLMErrorKind,
    message: string,
    public readonly status?: number,
    /** Attempts made before giving up (1 = no retry). */
    public readonly attempts = 1
  ) {
    super(message);
    this.name = "LLMProviderError";
  }
  get retryable(): boolean {
    return this.kind === "rate_limit" || this.kind === "server" || this.kind === "timeout" || this.kind === "network";
  }
}

/** Invalid LLM configuration (unsupported provider, missing key, ...). */
export class LLMConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LLMConfigError";
  }
}
