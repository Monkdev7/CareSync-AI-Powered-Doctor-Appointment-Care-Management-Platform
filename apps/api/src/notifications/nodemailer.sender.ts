import nodemailer from "nodemailer";
import type { EmailSender, EmailPayload } from "./email.sender.js";
import type { SmtpConfig } from "../config/env.js";

/** Explicit SMTP timeouts so a stalled server cannot hold the notification worker for minutes. */
export const SMTP_CONNECTION_TIMEOUT_MS = 10_000;
export const SMTP_GREETING_TIMEOUT_MS = 10_000;
export const SMTP_SOCKET_TIMEOUT_MS = 15_000;

/** The part of a Nodemailer transport the sender needs (injectable in tests). */
export interface MailTransport {
  sendMail(options: { from: string; to: string; subject: string; text: string }): Promise<{
    accepted?: unknown[];
    rejected?: unknown[];
  }>;
}

/**
 * Nodemailer transport options for a validated SMTP configuration.
 * Authentication is included only when both user and password are present.
 */
export function buildTransportOptions(config: SmtpConfig) {
  return {
    host: config.host,
    port: config.port,
    secure: config.secure,
    connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
    ...(config.user && config.password ? { auth: { user: config.user, pass: config.password } } : {}),
  };
}

/**
 * Real email sender using Nodemailer SMTP.
 *
 * Configured from the validated SmtpConfig (see config/env.ts), not from
 * process.env. Transport errors are propagated unchanged so the notification
 * worker's retry/backoff handles them. Credentials and message contents are
 * never logged.
 */
export class NodemailerSender implements EmailSender {
  private transport: MailTransport;
  private from: string;

  constructor(config: SmtpConfig, transport?: MailTransport) {
    this.from = config.from;
    this.transport =
      transport ?? (nodemailer.createTransport(buildTransportOptions(config)) as unknown as MailTransport);
  }

  async send(payload: EmailPayload): Promise<void> {
    const info = await this.transport.sendMail({
      from: this.from,
      to: payload.to,
      subject: payload.subject,
      text: payload.body,
    });

    // A resolved sendMail can still report a rejected recipient: treat that as a failure
    if (info?.rejected && info.rejected.length > 0) {
      throw new Error("SMTP server rejected the recipient");
    }
  }
}
