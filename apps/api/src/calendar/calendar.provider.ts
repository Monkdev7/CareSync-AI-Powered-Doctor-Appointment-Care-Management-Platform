import { createHash } from "node:crypto";

/**
 * Calendar provider abstraction.
 * Production: GoogleCalendarProvider, one instance per connected user.
 * Development/tests without Google: MockCalendarProvider.
 */
export interface CalendarEventData {
  /**
   * Deterministic remote event id (see deterministicGoogleEventId). Providers
   * that support client-chosen ids use it so creation is idempotent.
   */
  eventId?: string;
  summary: string;
  /** Local clinic wall-clock time, e.g. "2026-10-12T09:00:00" (no offset); the provider adds the clinic time zone. */
  startDateTime: string;
  endDateTime: string;
  description?: string;
}

export interface CalendarProvider {
  createEvent(data: CalendarEventData): Promise<string>; // returns googleEventId
  deleteEvent(googleEventId: string): Promise<void>;
  /**
   * Update an existing remote event. May return a NEW remote id when the event
   * had to be recreated (it no longer existed); the caller then stores it.
   */
  updateEvent(googleEventId: string, data: CalendarEventData): Promise<string | void>;
}

/**
 * Google event id derived from the local CalendarEvent id: SHA-256 as 64 hex
 * characters, which are valid base32hex characters (0-9, a-v) and within
 * Google's 5-1024 length limit. (UUIDs contain hyphens, which Google rejects.)
 */
export function deterministicGoogleEventId(calendarEventId: string): string {
  return createHash("sha256").update(`caresync-calendar-event:${calendarEventId}`, "utf8").digest("hex");
}

export class MockCalendarProvider implements CalendarProvider {
  private counter = 0;

  async createEvent(_data: CalendarEventData): Promise<string> {
    this.counter++;
    return `mock-gcal-event-${this.counter}-${Date.now()}`;
  }

  async deleteEvent(_googleEventId: string): Promise<void> {
    // No-op in mock
  }

  async updateEvent(_googleEventId: string, _data: CalendarEventData): Promise<void> {
    // No-op in mock
  }
}

let mock: CalendarProvider | null = null;
let injected: CalendarProvider | null = null;

/** The injected provider if one was set (tests), otherwise the shared mock. */
export function getCalendarProvider(): CalendarProvider {
  if (injected) return injected;
  if (!mock) mock = new MockCalendarProvider();
  return mock;
}

/** Inject a provider for every event (tests). */
export function setCalendarProvider(p: CalendarProvider): void {
  injected = p;
}

export function isCalendarProviderInjected(): boolean {
  return injected !== null;
}

export function getInjectedCalendarProvider(): CalendarProvider | null {
  return injected;
}

/** Remove an injected provider (tests). */
export function resetCalendarProvider(): void {
  injected = null;
}
