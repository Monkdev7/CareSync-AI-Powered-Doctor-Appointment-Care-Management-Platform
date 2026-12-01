import type { CalendarProvider, CalendarEventData } from "./calendar.provider.js";
import { resolveClinicTimeZone } from "../notifications/notification.templates.js";
import type { FetchLike } from "./google-oauth.client.js";

const API_BASE = "https://www.googleapis.com/calendar/v3/calendars";
export const GOOGLE_CALENDAR_TIMEOUT_MS = 10_000;

export type GoogleCalendarErrorKind =
  | "unauthorized" // 401 (after one refresh-and-retry)
  | "forbidden" // 403
  | "not_found" // 404
  | "conflict" // 409
  | "gone" // 410
  | "rate_limited" // 429
  | "server_error" // 5xx
  | "bad_request" // other 4xx
  | "invalid_response" // 2xx but unusable body
  | "network_error"
  | "timeout";

/** A failed Google Calendar call. Carries only a kind and status: never response bodies or tokens. */
export class GoogleCalendarApiError extends Error {
  constructor(public readonly kind: GoogleCalendarErrorKind, public readonly status?: number) {
    super(`Google Calendar request failed (${kind}${status ? ` ${status}` : ""})`);
    this.name = "GoogleCalendarApiError";
  }
}

function kindForStatus(status: number): GoogleCalendarErrorKind {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 410) return "gone";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  return "bad_request";
}

export interface GoogleProviderOptions {
  /** Defaults to the clinic time zone (CLINIC_TIME_ZONE, then Asia/Kolkata). */
  timeZone?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  /**
   * Called ONCE when Google answers 401: returns a freshly refreshed access
   * token, with which the request is retried a single time. Never looped.
   */
  refreshAccessToken?: () => Promise<string>;
}

/**
 * Google Calendar API provider for ONE user's access token (primary calendar by
 * default). Creation uses a caller-supplied deterministic event id, so a repeated
 * insert is idempotent (HTTP 409 = already created). Local appointment wall-clock
 * times are sent with the clinic's IANA time zone, never labelled UTC.
 */
export class GoogleCalendarProvider implements CalendarProvider {
  private accessToken: string;
  private calendarId: string;
  private timeZone: string;
  private fetchImpl: FetchLike;
  private timeoutMs: number;
  private refreshAccessToken?: () => Promise<string>;

  constructor(accessToken: string, calendarId = "primary", options: GoogleProviderOptions = {}) {
    this.accessToken = accessToken;
    this.calendarId = calendarId;
    this.timeZone = options.timeZone ?? resolveClinicTimeZone();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? GOOGLE_CALENDAR_TIMEOUT_MS;
    this.refreshAccessToken = options.refreshAccessToken;
  }

  private eventsUrl(eventId?: string): string {
    const base = `${API_BASE}/${encodeURIComponent(this.calendarId)}/events`;
    return eventId ? `${base}/${encodeURIComponent(eventId)}` : base;
  }

  private body(data: CalendarEventData, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({
      ...extra,
      summary: data.summary,
      description: data.description,
      start: { dateTime: data.startDateTime, timeZone: this.timeZone },
      end: { dateTime: data.endDateTime, timeZone: this.timeZone },
    });
  }

  private async send(method: string, url: string, token: string, body?: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body } : {}),
        signal: controller.signal,
      });
    } catch {
      throw new GoogleCalendarApiError(controller.signal.aborted ? "timeout" : "network_error");
    } finally {
      clearTimeout(timer);
    }
  }

  /** One request; on 401 refresh the token once and retry once. Never loops. */
  private async call(method: string, url: string, body?: string): Promise<Response> {
    const first = await this.send(method, url, this.accessToken, body);
    if (first.status !== 401 || !this.refreshAccessToken) return first;
    this.accessToken = await this.refreshAccessToken();
    return this.send(method, url, this.accessToken, body);
  }

  private fail(response: Response): never {
    throw new GoogleCalendarApiError(kindForStatus(response.status), response.status);
  }

  async createEvent(data: CalendarEventData): Promise<string> {
    const response = await this.call("POST", this.eventsUrl(), this.body(data, data.eventId ? { id: data.eventId } : {}));

    // 409 for our own deterministic id: the event was already created (a retried create)
    if (response.status === 409 && data.eventId) return data.eventId;
    if (!response.ok) this.fail(response);

    let created: unknown = null;
    try { created = await response.json(); } catch { created = null; }
    const id = typeof created === "object" && created !== null ? (created as { id?: unknown }).id : undefined;
    if (typeof id !== "string" || id.length === 0) throw new GoogleCalendarApiError("invalid_response");
    return id;
  }

  async updateEvent(googleEventId: string, data: CalendarEventData): Promise<string | void> {
    // events.patch: only the supplied fields are changed
    const response = await this.call("PATCH", this.eventsUrl(googleEventId), this.body(data));
    if (response.ok) return;
    if (response.status !== 404 && response.status !== 410) this.fail(response);

    // The remote event no longer exists: recreate it under the deterministic id
    const recreateId = data.eventId ?? googleEventId;
    const created = await this.call("POST", this.eventsUrl(), this.body(data, { id: recreateId }));
    if (created.ok) return recreateId;
    if (created.status !== 409) this.fail(created);

    // The id exists as a deleted ("cancelled") event or was just recreated elsewhere: restore it
    const restored = await this.call("PATCH", this.eventsUrl(recreateId), this.body(data, { status: "confirmed" }));
    if (!restored.ok) this.fail(restored);
    return recreateId;
  }

  async deleteEvent(googleEventId: string): Promise<void> {
    const response = await this.call("DELETE", this.eventsUrl(googleEventId));
    // 404 (not found) and 410 (already deleted) mean the event is gone: success
    if (!response.ok && response.status !== 404 && response.status !== 410) this.fail(response);
  }
}
