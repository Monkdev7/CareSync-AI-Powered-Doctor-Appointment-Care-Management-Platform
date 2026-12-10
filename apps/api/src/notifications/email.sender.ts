import { parseSmtpConfig } from "../config/env.js";
import { NodemailerSender } from "./nodemailer.sender.js";
import { ResendSender } from "./resend.sender.js";
import { GmailSender } from "./gmail.sender.js";

/**
 * Email delivery abstraction.
 * Providers: Resend (HTTPS API), Nodemailer SMTP, or a mock (see resolveEmailSender).
 */
export interface EmailPayload {
  to: string;
  subject: string;
  body: string;
  /** Stable per-notification key; providers that support it use it to avoid duplicate sends on retry. */
  idempotencyKey?: string;
}

export interface EmailSender {
  send(payload: EmailPayload): Promise<void>;
}

/**
 * Mock email sender for development/testing.
 * Does not send real emails.
 */
export class MockEmailSender implements EmailSender {
  async send(_payload: EmailPayload): Promise<void> {
    // No-op in mock mode.
  }
}

/**
 * Placeholder used when real delivery is required but not possible (for
 * example production without SMTP_HOST). It never pretends to deliver:
 * send() always throws, so a notification can never be marked SENT through it.
 */
export class UnavailableEmailSender implements EmailSender {
  constructor(public readonly reason: string) {}

  async send(_payload: EmailPayload): Promise<void> {
    throw new Error(`Email delivery unavailable: ${this.reason}`);
  }
}

export type EmailSenderKind = "mock" | "smtp" | "resend" | "gmail" | "unavailable";

export const EMAIL_PROVIDERS = ["mock", "smtp", "resend", "gmail"] as const;
export type EmailProvider = (typeof EMAIL_PROVIDERS)[number];

interface Logger {
  warn(message: string): void;
  error(message: string): void;
}

/**
 * Choose the email sender for an environment (pure apart from logging).
 *
 * - NODE_ENV=test                         -> mock (tests inject fakes via setEmailSender)
 * - EMAIL_PROVIDER=resend                 -> Resend HTTPS API; needs RESEND_API_KEY and EMAIL_FROM
 * - EMAIL_PROVIDER=gmail                  -> Gmail API over HTTPS (one app-wide sender account);
 *                                            needs GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET,
 *                                            GMAIL_REFRESH_TOKEN and a valid EMAIL_FROM
 * - EMAIL_PROVIDER=smtp                   -> Nodemailer SMTP; needs a valid SMTP configuration
 * - EMAIL_PROVIDER=mock                   -> mock outside production; refused in production
 * - EMAIL_PROVIDER unset (legacy)         -> SMTP when SMTP_HOST is set; otherwise mock in
 *                                            development and unavailable in production
 * - unknown EMAIL_PROVIDER value          -> unavailable
 * A misconfigured provider is "unavailable" (send() always rejects, so nothing
 * is marked SENT and notifications stay pending): never a silent fallback to
 * another provider or to the mock.
 *
 * It never throws and never exits the process, so unrelated API functionality
 * keeps working when email is misconfigured.
 */
export function resolveEmailSender(
  env: Record<string, string | undefined> = process.env,
  log: Logger = console
): { sender: EmailSender; kind: EmailSenderKind } {
  const nodeEnv = env.NODE_ENV ?? "development";
  if (nodeEnv === "test") {
    return { sender: new MockEmailSender(), kind: "mock" };
  }
  const unavailable = (reason: string) => {
    log.error(`[email] ${reason}. Notifications will not be delivered (they stay pending) until it is fixed.`);
    return { sender: new UnavailableEmailSender(reason), kind: "unavailable" as const };
  };

  const provider = env.EMAIL_PROVIDER?.trim().toLowerCase();
  if (provider && !(EMAIL_PROVIDERS as readonly string[]).includes(provider)) {
    return unavailable(`unsupported EMAIL_PROVIDER "${provider}" (supported: ${EMAIL_PROVIDERS.join(", ")})`);
  }

  if (provider === "resend") {
    const apiKey = env.RESEND_API_KEY?.trim();
    const from = env.EMAIL_FROM?.trim();
    if (!apiKey) return unavailable("EMAIL_PROVIDER is resend but RESEND_API_KEY is not set");
    if (!from) return unavailable("EMAIL_PROVIDER is resend but EMAIL_FROM is not set");
    return { sender: new ResendSender({ apiKey, from }), kind: "resend" };
  }

  if (provider === "gmail") {
    const clientId = env.GMAIL_CLIENT_ID?.trim();
    const clientSecret = env.GMAIL_CLIENT_SECRET?.trim();
    const refreshToken = env.GMAIL_REFRESH_TOKEN?.trim();
    const from = env.EMAIL_FROM?.trim();
    const missing = [!clientId && "GMAIL_CLIENT_ID", !clientSecret && "GMAIL_CLIENT_SECRET", !refreshToken && "GMAIL_REFRESH_TOKEN", !from && "EMAIL_FROM"].filter(Boolean);
    if (missing.length) return unavailable(`EMAIL_PROVIDER is gmail but ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set`);
    try {
      return { sender: new GmailSender({ clientId: clientId!, clientSecret: clientSecret!, refreshToken: refreshToken!, from: from! }), kind: "gmail" };
    } catch (e) {
      return unavailable(`invalid Gmail sender configuration (${(e as Error).message})`);
    }
  }

  if (provider === "mock") {
    if (nodeEnv === "production") return unavailable("EMAIL_PROVIDER=mock is not allowed in production");
    return { sender: new MockEmailSender(), kind: "mock" };
  }

  const smtp = parseSmtpConfig(env);
  if (!smtp.ok) {
    return unavailable(`invalid SMTP configuration (${smtp.errors.join("; ")})`);
  }
  if (smtp.config) {
    return { sender: new NodemailerSender(smtp.config), kind: "smtp" };
  }
  if (provider === "smtp") {
    return unavailable("EMAIL_PROVIDER is smtp but SMTP_HOST is not configured");
  }
  if (nodeEnv === "production") {
    return unavailable("SMTP_HOST is not configured");
  }
  log.warn("[email] SMTP_HOST is not configured; using the mock email sender (no real emails are sent).");
  return { sender: new MockEmailSender(), kind: "mock" };
}
let sender: EmailSender | null = null;

export function getEmailSender(): EmailSender {
  if (!sender) {
    sender = resolveEmailSender().sender;
  }
  return sender;
}

/** Override the sender (tests). */
export function setEmailSender(s: EmailSender): void {
  sender = s;
}

/** Forget the current sender so the next getEmailSender() resolves again (tests). */
export function resetEmailSender(): void {
  sender = null;
}

/** False when real delivery is required but not possible (see UnavailableEmailSender). */
export function isEmailDeliveryAvailable(): boolean {
  return !(getEmailSender() instanceof UnavailableEmailSender);
}
