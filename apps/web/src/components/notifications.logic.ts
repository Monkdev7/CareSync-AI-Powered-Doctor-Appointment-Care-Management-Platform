/**
 * Notifications: parsing, paging, mark-as-read flow, unread count and labels
 * (no React, no browser globals, so it is tested directly).
 *
 * Backend contracts (unchanged, see apps/api/src/notifications):
 * - GET   /api/notifications?limit=&offset=      -> { data: Notification[] }, newest first, no total count
 * - PATCH /api/notifications/:id/read            -> { data: Notification } (idempotent; 404 for missing/other user's)
 * - GET   /api/notifications/unread-count        -> { data: { count } }
 *
 * Read state is `readAt` (null = unread). `status` is EMAIL DELIVERY state and is
 * never used as the read indicator. A medication reminder notification only means
 * a reminder was sent; it never says a dose was taken.
 */

export interface AppNotification {
  id: string;
  type: string;
  subject: string;
  body: string;
  /** Email delivery state (PENDING / SENT / FAILED); not the read state. */
  status: string;
  createdAt: string;
  /** null = unread. */
  readAt: string | null;
}

export interface ApiResult {
  data: any;
  error: { code?: string; message?: string } | null;
}

/** The subset of the shared API client (src/api.ts) used here. */
export interface NotificationsApi {
  get(url: string, token?: string | null): Promise<ApiResult>;
  patch(url: string, body: any, token?: string | null): Promise<ApiResult>;
}

export const PAGE_SIZE = 20;
export const listUrl = (offset: number) => `/api/notifications?limit=${PAGE_SIZE}&offset=${offset}`;
export const readUrl = (id: string) => `/api/notifications/${encodeURIComponent(id)}/read`;
export const UNREAD_COUNT_URL = "/api/notifications/unread-count";

const NETWORK_ERROR = "Could not reach the server. Please try again.";
const isIso = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));

/** Keep only the documented fields; anything else from the server is dropped. */
export function parseNotification(value: unknown): AppNotification | null {
  if (!value || typeof value !== "object") return null;
  const n = value as Record<string, unknown>;
  if (typeof n.id !== "string" || !n.id || !isIso(n.createdAt)) return null;
  return {
    id: n.id,
    type: typeof n.type === "string" ? n.type : "",
    subject: typeof n.subject === "string" ? n.subject : "",
    body: typeof n.body === "string" ? n.body : "",
    status: typeof n.status === "string" ? n.status : "",
    createdAt: n.createdAt,
    readAt: isIso(n.readAt) ? n.readAt : null,
  };
}

export const isUnread = (n: AppNotification) => n.readAt === null;

/** Append a page, skipping ids already shown (new notifications can shift offsets between pages). */
export function mergePage(existing: AppNotification[], page: AppNotification[]): AppNotification[] {
  const seen = new Set(existing.map((n) => n.id));
  const added = page.filter((n) => !seen.has(n.id) && (seen.add(n.id), true));
  return [...existing, ...added];
}

export type PageResult =
  | { ok: true; items: AppNotification[]; /** rows the server returned (for the next offset) */ received: number; hasMore: boolean }
  | { ok: false; message: string };

/** One page. "More" is assumed while a full page comes back (the API has no total count). */
export async function loadPage(api: NotificationsApi, token: string | null, offset: number): Promise<PageResult> {
  try {
    const res = await api.get(listUrl(offset), token);
    if (res.error) return { ok: false, message: messageOf(res, "Could not load notifications.") };
    if (!Array.isArray(res.data)) return { ok: false, message: "Could not load notifications." };
    const items = res.data.map(parseNotification).filter((n): n is AppNotification => n !== null);
    return { ok: true, items, received: res.data.length, hasMore: res.data.length >= PAGE_SIZE };
  } catch {
    return { ok: false, message: NETWORK_ERROR };
  }
}

function messageOf(res: ApiResult, fallback: string): string {
  const m = res.error?.message;
  return typeof m === "string" && m.trim() ? m : fallback;
}

export type MarkResult = { ok: true; notification: AppNotification } | { ok: false; code: string | null; message: string };

/**
 * Mark one notification as read. Success is only reported when the server
 * returns the notification with a read time; anything else leaves it unread.
 */
export async function markRead(api: NotificationsApi, token: string | null, id: string): Promise<MarkResult> {
  try {
    const res = await api.patch(readUrl(id), {}, token);
    if (res.error) {
      const code = res.error.code ?? null;
      if (code === "NOT_FOUND") return { ok: false, code, message: "This notification is no longer available." };
      return { ok: false, code, message: messageOf(res, "Could not mark the notification as read.") };
    }
    const n = parseNotification(res.data);
    if (!n || n.id !== id || n.readAt === null) return { ok: false, code: null, message: "Could not mark the notification as read." };
    return { ok: true, notification: n };
  } catch {
    return { ok: false, code: null, message: NETWORK_ERROR };
  }
}

/** Replace one item with its updated version. */
export const replaceItem = (items: AppNotification[], updated: AppNotification) => items.map((n) => (n.id === updated.id ? updated : n));

/**
 * Per-id guard against duplicate requests (synchronous, so it works before React
 * re-renders). `run` resolves to undefined when the id is already in flight.
 */
export function createKeyedGuard() {
  const inFlight = new Set<string>();
  return {
    has: (key: string) => inFlight.has(key),
    async run<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> {
      if (inFlight.has(key)) return undefined;
      inFlight.add(key);
      try {
        return await fn();
      } finally {
        inFlight.delete(key);
      }
    },
  };
}

export type CountResult = { ok: true; count: number } | { ok: false };

export async function loadUnreadCount(api: Pick<NotificationsApi, "get">, token: string | null): Promise<CountResult> {
  try {
    const res = await api.get(UNREAD_COUNT_URL, token);
    const count = res.data?.count;
    if (res.error || typeof count !== "number" || !Number.isFinite(count) || count < 0) return { ok: false };
    return { ok: true, count: Math.floor(count) };
  } catch {
    return { ok: false };
  }
}

/** Badge text: hidden (null) at 0, exact for 1-99, "99+" above. */
export function badgeLabel(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return count > 99 ? "99+" : String(Math.floor(count));
}

/**
 * Tiny shared signal: the panel and dashboards call emit() when the unread count
 * may have changed, and the header badge re-fetches. No polling, no globals.
 */
export function createUnreadEvents() {
  const subscribers = new Set<() => void>();
  return {
    subscribe(fn: () => void): () => void {
      subscribers.add(fn);
      return () => { subscribers.delete(fn); };
    },
    emit() {
      for (const fn of [...subscribers]) {
        try { fn(); } catch { /* one subscriber must not break the others */ }
      }
    },
    size: () => subscribers.size,
  };
}

export const unreadEvents = createUnreadEvents();

export const TYPE_LABELS: Record<string, string> = {
  BOOKING_CONFIRMATION: "Booking confirmed",
  APPOINTMENT_REMINDER: "Appointment reminder",
  CANCELLATION: "Appointment cancelled",
  APPOINTMENT_RESCHEDULED: "Appointment rescheduled",
  DOCTOR_LEAVE: "Doctor unavailable",
  MEDICATION_REMINDER: "Medication reminder",
};

/** Friendly type label; unknown types become words instead of raw enum text. */
export function typeLabel(type: string): string {
  if (TYPE_LABELS[type]) return TYPE_LABELS[type];
  const words = type.toLowerCase().split("_").filter(Boolean);
  return words.length ? words.map((w, i) => (i === 0 ? w[0].toUpperCase() + w.slice(1) : w)).join(" ") : "Notification";
}

/** "2 Dec 2026, 08:00" in the given (or the browser's) time zone; "" when invalid. */
export function formatDate(iso: string, timeZone?: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(timeZone ? { timeZone } : {}) }).format(new Date(t));
}

/** Neutral note about email delivery, only when it failed. Never shown as read state. */
export const deliveryNote = (n: AppNotification): string | null => (n.status === "FAILED" ? "Email not delivered" : null);

// ─── In-app presentation of email-style bodies ──────────────────────────────
// Notification bodies are the plain-text emails from the API templates
// (greeting, intro, "Label: value" lines, a "Reference: <id>" line, an app
// link and an automated signature after "--"). The notification centre shows
// the meaningful part only. Nothing is rewritten or invented: lines are either
// kept as written or left out.

export type NotificationTone = "success" | "info" | "warning" | "danger" | "neutral";

const TYPE_TONES: Record<string, NotificationTone> = {
  BOOKING_CONFIRMATION: "success",
  APPOINTMENT_REMINDER: "info",
  CANCELLATION: "danger",
  APPOINTMENT_RESCHEDULED: "warning",
  DOCTOR_LEAVE: "danger",
  MEDICATION_REMINDER: "info",
};
export const typeTone = (type: string): NotificationTone => TYPE_TONES[type] ?? "neutral";

/** A detail line such as "Doctor: Dr. Sarah Smith", or a group heading such as "New appointment:". */
export type BodyBlock =
  | { kind: "text"; text: string }
  | { kind: "field"; label: string; value: string }
  | { kind: "heading"; text: string };

export interface NotificationContent {
  /** First meaningful sentence(s), for the collapsed preview. */
  summary: string;
  /** Everything meaningful, in order, for the expanded view. */
  blocks: BodyBlock[];
}

const GREETING = /^(hello|hi|dear)\b[^.!?]*,\s*$/i;
const URL = /\bhttps?:\/\/\S+/i;
const REFERENCE = /^reference\s*:/i;
const SIGNATURE = /^--\s*$/;
const FIELD = /^([A-Z][A-Za-z ]{1,40}):\s+(.+)$/;
const HEADING = /^([A-Z][A-Za-z ]{1,40}):$/;

/** Parses a notification body into a preview sentence and structured details. */
export function notificationContent(body: string): NotificationContent {
  const blocks: BodyBlock[] = [];
  for (const raw of String(body ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (SIGNATURE.test(line)) break; // automated signature and everything after it
    if (!line || GREETING.test(line) || REFERENCE.test(line) || URL.test(line)) continue;
    const field = FIELD.exec(line);
    const heading = HEADING.exec(line);
    if (heading) blocks.push({ kind: "heading", text: heading[1] });
    else if (field) blocks.push({ kind: "field", label: field[1], value: field[2] });
    else blocks.push({ kind: "text", text: line });
  }
  const firstText = blocks.find((b) => b.kind === "text") as { text: string } | undefined;
  const firstField = blocks.find((b) => b.kind === "field") as { label: string; value: string } | undefined;
  const summary = firstText?.text ?? (firstField ? `${firstField.label}: ${firstField.value}` : "");
  return { summary, blocks };
}

/** Subject without the "CareSync — " product prefix used in email subjects. */
export const displayTitle = (subject: string): string => subject.replace(/^CareSync\s*[—–-]\s*/u, "").trim() || subject;
