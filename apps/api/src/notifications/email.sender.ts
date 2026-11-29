import { parseSmtpConfig } from "../config/env.js";
import { NodemailerSender } from "./nodemailer.sender.js";

/**
 * Email delivery abstraction.
 * Real SMTP delivery (Nodemailer) is used when SMTP_HOST is configured.
 */
export interface EmailPayload {
  to: string;
  subject: string;
  body: string;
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

export type EmailSenderKind = "mock" | "smtp" | "unavailable";

interface Logger {
  warn(message: string): void;
  error(message: string): void;
}

/**
 * Choose the email sender for an environment (pure apart from logging).
 *
 * - NODE_ENV=test                      -> mock (tests inject fakes via setEmailSender)
 * - invalid SMTP configuration         -> unavailable
 * - SMTP_HOST configured               -> Nodemailer SMTP
 * - no SMTP_HOST, production           -> unavailable (never a silent mock)
 * - no SMTP_HOST, development/other    -> mock, with a warning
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

  const smtp = parseSmtpConfig(env);
  if (!smtp.ok) {
    const reason = `invalid SMTP configuration (${smtp.errors.join("; ")})`;
    log.error(`[email] ${reason}. Notifications will not be delivered until it is fixed.`);
    return { sender: new UnavailableEmailSender(reason), kind: "unavailable" };
  }

  if (smtp.config) {
    return { sender: new NodemailerSender(smtp.config), kind: "smtp" };
  }

  if (nodeEnv === "production") {
    const reason = "SMTP_HOST is not configured";
    log.error(`[email] ${reason}. Notifications will not be delivered (they stay pending) until SMTP is configured.`);
    return { sender: new UnavailableEmailSender(reason), kind: "unavailable" };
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
