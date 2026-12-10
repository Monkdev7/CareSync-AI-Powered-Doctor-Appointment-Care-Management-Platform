import type { EmailPayload, EmailSender } from "./email.sender.js";
import { formatFromAddress } from "./nodemailer.sender.js";

export const RESEND_EMAILS_URL = "https://api.resend.com/emails";
/** Per-request timeout so a stalled API cannot hold the notification worker. */
export const RESEND_TIMEOUT_MS = 15_000;

export type ResendFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface ResendSenderConfig {
  apiKey: string;
  /** EMAIL_FROM: a verified sender address on the Resend account. */
  from: string;
  timeoutMs?: number;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: ResendFetch;
}

/**
 * Error with a safe message for the notification worker (stored as the
 * notification's errorMessage): HTTP status and Resend error name only, never
 * the API key, recipient or message contents.
 */
export class ResendDeliveryError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = "ResendDeliveryError";
  }
}

/** The plain-text template as minimal HTML (escaped, line breaks kept). */
export function textToHtml(text: string): string {
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2937">${escaped.replace(/\r?\n/g, "<br>\n")}</div>`;
}

/** Resend's error "name" (e.g. "validation_error") when it is a safe token. */
async function errorName(res: { json(): Promise<unknown> }): Promise<string> {
  try {
    const body = (await res.json()) as any;
    const name = body?.name;
    return typeof name === "string" && /^[a-z0-9_]{1,64}$/i.test(name) ? ` (${name})` : "";
  } catch {
    return "";
  }
}

/**
 * Transactional email over the Resend REST API (POST /emails) with native
 * fetch. Resolves only when Resend accepts the email (2xx with an id); every
 * other outcome throws a sanitised ResendDeliveryError, which the existing
 * notification worker records as a FAILED attempt and retries with its normal
 * backoff. The sender itself makes exactly one request per call.
 *
 * Idempotency: when the payload carries an idempotencyKey (the worker derives
 * it from the notification id), it is sent as the Idempotency-Key header, so a
 * retry of the same notification within Resend's 24-hour key retention does not
 * send a second email. This is not a permanent deduplication guarantee.
 */
export class ResendSender implements EmailSender {
  private readonly fetchImpl: ResendFetch;
  private readonly from: string;
  private readonly timeoutMs: number;

  constructor(private readonly config: ResendSenderConfig) {
    if (!config.apiKey?.trim()) throw new Error("RESEND_API_KEY is required for the Resend email provider");
    if (!config.from?.trim()) throw new Error("EMAIL_FROM is required for the Resend email provider");
    const from = formatFromAddress(config.from);
    this.from = typeof from === "string" ? from : `${from.name} <${from.address}>`;
    this.timeoutMs = config.timeoutMs ?? RESEND_TIMEOUT_MS;
    this.fetchImpl = config.fetch ?? (globalThis.fetch as unknown as ResendFetch);
  }

  async send(payload: EmailPayload): Promise<void> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.apiKey}`,
      "Content-Type": "application/json",
    };
    if (payload.idempotencyKey) headers["Idempotency-Key"] = payload.idempotencyKey;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Awaited<ReturnType<ResendFetch>>;
    try {
      res = await this.fetchImpl(RESEND_EMAILS_URL, {
        method: "POST",
        headers,
        body: JSON.stringify({
          from: this.from,
          to: [payload.to],
          subject: payload.subject,
          html: textToHtml(payload.body),
          text: payload.body,
        }),
        signal: controller.signal,
      });
    } catch (e: any) {
      if (controller.signal.aborted || e?.name === "AbortError") {
        throw new ResendDeliveryError(`Resend request timed out after ${this.timeoutMs} ms`);
      }
      throw new ResendDeliveryError("Resend request failed (network error)");
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const name = await errorName(res);
      const s = res.status;
      if (s === 401 || s === 403) throw new ResendDeliveryError(`Resend authentication failed: HTTP ${s}${name}. Check RESEND_API_KEY.`, s);
      if (s === 429) throw new ResendDeliveryError(`Resend rate limit: HTTP 429${name}`, s);
      if (s >= 500) throw new ResendDeliveryError(`Resend server error: HTTP ${s}${name}`, s);
      throw new ResendDeliveryError(`Resend rejected the email: HTTP ${s}${name}`, s);
    }

    let data: any;
    try {
      data = await res.json();
    } catch {
      throw new ResendDeliveryError("Resend returned an unreadable response");
    }
    if (typeof data?.id !== "string" || !data.id) {
      throw new ResendDeliveryError("Resend response did not include an email id");
    }
  }
}
