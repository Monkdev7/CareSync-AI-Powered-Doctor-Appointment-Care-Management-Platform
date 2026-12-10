/**
 * Gmail API email provider (HTTPS only; Render Free blocks outbound SMTP).
 *
 * ONE application-wide sending identity: a dedicated Gmail account authorised
 * once, manually, with only the scope https://www.googleapis.com/auth/gmail.send
 * (no read/modify access). Its OAuth client and refresh token come from
 * GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN. This is entirely
 * separate from the per-user Google Calendar OAuth (its own client, scopes and
 * encrypted CalendarConnection storage), which it never reads or reuses.
 *
 * Setup (outside the app): a Google Cloud project dedicated to this sender,
 * Gmail API enabled, OAuth consent screen with the gmail.send scope (Personal
 * mode if available, owned by the same Google account that authorises), an
 * OAuth client, then one offline authorisation to obtain the refresh token.
 * EMAIL_FROM must be that Gmail address or one of its verified "Send mail as"
 * aliases.
 *
 * Delivery safety: Gmail has no idempotency key. Each message carries a stable
 * Message-ID and X-CareSync-Notification-ID derived from the notification id,
 * but if Gmail accepts a message and the response is lost before CareSync
 * records SENT, the worker's normal retry can send it again. Delivery is
 * at-least-once, not exactly-once.
 */
import type { EmailPayload, EmailSender } from "./email.sender.js";
import { formatFromAddress } from "./nodemailer.sender.js";

export const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GMAIL_SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
export const GMAIL_TIMEOUT_MS = 15_000;
/** Refresh the access token this long before it expires. */
export const TOKEN_REFRESH_MARGIN_MS = 60_000;

export type GmailFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface GmailSenderConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** EMAIL_FROM: the authorised Gmail address or a verified Send-As alias. */
  from: string;
  timeoutMs?: number;
  fetch?: GmailFetch;
  now?: () => number;
}

/** Safe error (status / Google error code only; never tokens, secrets or message content). */
export class GmailDeliveryError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = "GmailDeliveryError";
  }
}

const EMAIL_RE = /^[^\s@<>"(),;:\\[\]]+@[^\s@<>"(),;:\\[\]]+\.[^\s@<>"(),;:\\[\]]+$/;
const safeToken = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(v) ? v : "");

function assertNoLineBreak(value: string, field: string): void {
  if (/[\r\n\u0000]/.test(value)) throw new GmailDeliveryError(`Invalid email ${field}: line breaks are not allowed in headers`);
}

/** RFC 2047 encoded-word for non-ASCII header text (UTF-8, base64). */
export function encodeHeaderText(value: string): string {
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

export const base64url = (data: string | Buffer) => Buffer.from(data).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Parse EMAIL_FROM into a display name and address ("CareSync" when none is given). */
export function parseFrom(emailFrom: string): { name: string; address: string } {
  const f = formatFromAddress(emailFrom);
  if (typeof f !== "string") return f;
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(f);
  if (!m) throw new GmailDeliveryError("Invalid EMAIL_FROM address");
  return { name: m[1].trim(), address: m[2].trim() };
}

/**
 * RFC 2822 / MIME message (CRLF line endings): plain UTF-8 text body, base64
 * transfer encoding. Header values are validated (no CR/LF injection) and
 * non-ASCII text is RFC 2047 encoded. The text template is used unchanged
 * apart from normalising line endings to CRLF.
 */
export function buildMimeMessage(input: { from: { name: string; address: string }; to: string; subject: string; body: string; notificationKey?: string; date?: Date }): string {
  const { from, to, subject, body } = input;
  for (const [v, f] of [[from.name, "sender name"], [from.address, "sender address"], [to, "recipient"], [subject, "subject"]] as const) assertNoLineBreak(v, f);
  if (!EMAIL_RE.test(from.address)) throw new GmailDeliveryError("Invalid email sender address");
  if (!EMAIL_RE.test(to)) throw new GmailDeliveryError("Invalid email recipient address");
  const displayName = from.name ? (/^[\x20-\x7e]*$/.test(from.name) ? `"${from.name.replace(/["\\]/g, "\\$&")}"` : encodeHeaderText(from.name)) : "";
  const headers = [
    `From: ${displayName ? `${displayName} <${from.address}>` : from.address}`,
    `To: ${to}`,
    `Subject: ${encodeHeaderText(subject)}`,
    `Date: ${(input.date ?? new Date()).toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  const key = input.notificationKey?.replace(/[^A-Za-z0-9._-]/g, "");
  if (key) {
    const domain = from.address.split("@")[1];
    headers.push(`Message-ID: <${key}@${domain}>`, `X-CareSync-Notification-ID: ${key}`);
  }
  const normalised = body.replace(/\r\n|\r|\n/g, "\r\n");
  const encodedBody = (Buffer.from(normalised, "utf8").toString("base64").match(/.{1,76}/g) ?? [""]).join("\r\n");
  return `${headers.join("\r\n")}\r\n\r\n${encodedBody}\r\n`;
}

export class GmailSender implements EmailSender {
  private readonly fetchImpl: GmailFetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly from: { name: string; address: string };
  private token: { value: string; expiresAt: number } | null = null;
  private refreshing: Promise<string> | null = null;

  constructor(private readonly config: GmailSenderConfig) {
    if (!config.clientId?.trim()) throw new Error("GMAIL_CLIENT_ID is required for the Gmail email provider");
    if (!config.clientSecret?.trim()) throw new Error("GMAIL_CLIENT_SECRET is required for the Gmail email provider");
    if (!config.refreshToken?.trim()) throw new Error("GMAIL_REFRESH_TOKEN is required for the Gmail email provider");
    if (!config.from?.trim()) throw new Error("EMAIL_FROM is required for the Gmail email provider");
    this.from = parseFrom(config.from);
    if (!EMAIL_RE.test(this.from.address)) throw new Error("EMAIL_FROM must be a valid email address for the Gmail email provider");
    this.fetchImpl = config.fetch ?? (globalThis.fetch as unknown as GmailFetch);
    this.now = config.now ?? (() => Date.now());
    this.timeoutMs = config.timeoutMs ?? GMAIL_TIMEOUT_MS;
  }

  private async request(url: string, init: { headers: Record<string, string>; body: string }, label: string) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, { method: "POST", ...init, signal: controller.signal });
    } catch (e: any) {
      if (controller.signal.aborted || e?.name === "AbortError") throw new GmailDeliveryError(`${label} request timed out after ${this.timeoutMs} ms`);
      throw new GmailDeliveryError(`${label} request failed (network error)`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A valid access token: cached until shortly before expiry; concurrent callers share one refresh. */
  private accessToken(): Promise<string> {
    if (this.token && this.now() < this.token.expiresAt - TOKEN_REFRESH_MARGIN_MS) return Promise.resolve(this.token.value);
    if (!this.refreshing) {
      this.refreshing = this.refresh().finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  private async refresh(): Promise<string> {
    const res = await this.request(
      GOOGLE_OAUTH_TOKEN_URL,
      {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
          refresh_token: this.config.refreshToken,
        }).toString(),
      },
      "Gmail OAuth token"
    );
    let data: any = null;
    try { data = await res.json(); } catch { /* handled below */ }
    if (!res.ok) {
      const code = safeToken(data?.error);
      if (code === "invalid_grant") {
        throw new GmailDeliveryError("Gmail OAuth refresh failed: invalid_grant (refresh token expired or revoked; re-authorise the sender account and update GMAIL_REFRESH_TOKEN)", res.status);
      }
      if (code === "invalid_client" || code === "unauthorized_client") {
        throw new GmailDeliveryError(`Gmail OAuth refresh failed: ${code} (check GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET)`, res.status);
      }
      const kind = res.status >= 500 ? "server error" : "rejected";
      throw new GmailDeliveryError(`Gmail OAuth refresh ${kind}: HTTP ${res.status}${code ? ` (${code})` : ""}`, res.status);
    }
    const value = data?.access_token;
    const expiresIn = Number(data?.expires_in);
    if (typeof value !== "string" || !value) throw new GmailDeliveryError("Gmail OAuth response did not include an access token");
    this.token = { value, expiresAt: this.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000 };
    return value;
  }

  async send(payload: EmailPayload): Promise<void> {
    const raw = base64url(buildMimeMessage({ from: this.from, to: payload.to, subject: payload.subject, body: payload.body, notificationKey: payload.idempotencyKey }));
    const body = JSON.stringify({ raw });
    let res = await this.post(await this.accessToken(), body);
    if (res.status === 401) {
      // The cached token was rejected (revoked or expired early): refresh once and retry.
      // Gmail did not accept the message, so this cannot create a duplicate.
      this.token = null;
      res = await this.post(await this.accessToken(), body);
    }
    let data: any = null;
    try { data = await res.json(); } catch { /* handled below */ }
    if (!res.ok) {
      const s = res.status;
      const status = safeToken(data?.error?.status);
      const reason = safeToken(data?.error?.errors?.[0]?.reason);
      const detail = status || reason ? ` (${[status, reason].filter(Boolean).join(", ")})` : "";
      if (s === 401) throw new GmailDeliveryError(`Gmail API authentication failed: HTTP 401${detail}`, s);
      if (s === 403) throw new GmailDeliveryError(`Gmail API permission denied: HTTP 403${detail}. Check the gmail.send scope and that EMAIL_FROM is the account or a verified Send-As alias.`, s);
      if (s === 429) throw new GmailDeliveryError(`Gmail API rate limit: HTTP 429${detail}`, s);
      if (s >= 500) throw new GmailDeliveryError(`Gmail API server error: HTTP ${s}${detail}`, s);
      throw new GmailDeliveryError(`Gmail API rejected the email: HTTP ${s}${detail}`, s);
    }
    if (typeof data?.id !== "string" || !data.id) {
      throw new GmailDeliveryError("Gmail API response did not include a message id");
    }
  }

  private post(accessToken: string, body: string) {
    return this.request(GMAIL_SEND_URL, { headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }, body }, "Gmail API send");
  }
}
