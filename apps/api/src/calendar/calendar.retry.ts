/**
 * Shared retry policy for calendar create, update and delete operations.
 *
 * - At most 8 attempts per operation.
 * - Exponential backoff starting at 2 minutes (2, 4, 8, 16, 32, 60, 60 ... minutes), capped at 60.
 * - The operation is identified by the sync status (PENDING = create,
 *   PENDING_UPDATE = update, PENDING_DELETE = delete). When all attempts fail the
 *   event becomes FAILED, and the failed operation is recorded in the sanitized
 *   error text ("[create] ...", "[update] ...", "[delete] ...").
 * - retryCount counts failed attempts of the CURRENT operation; every transition
 *   that queues a new operation (reschedule, cancel, leave) resets it to 0.
 * - Users without a usable Google connection are skipped without consuming attempts.
 */
import { GoogleCalendarApiError } from "./google.provider.js";
import { GoogleOAuthError } from "./google-oauth.client.js";
import { TokenEncryptionError } from "./token-encryption.js";

export const MAX_CALENDAR_ATTEMPTS = 8;
export const BASE_BACKOFF_MS = 2 * 60_000;
export const MAX_BACKOFF_MS = 60 * 60_000;

export type CalendarOperation = "create" | "update" | "delete";

/** Wait after the Nth consecutive failure (N >= 1). */
export function calendarBackoffMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(BASE_BACKOFF_MS * 2 ** (failures - 1), MAX_BACKOFF_MS);
}

/** Has the backoff after the last failure elapsed? */
export function isCalendarOperationDue(event: { retryCount: number; lastSyncAt: Date | null }, now: Date): boolean {
  if (event.retryCount <= 0 || !event.lastSyncAt) return true;
  return now.getTime() >= event.lastSyncAt.getTime() + calendarBackoffMs(event.retryCount);
}

/** True when this failed attempt was the last allowed one. */
export function isRetryExhausted(failuresIncludingThisAttempt: number): boolean {
  return failuresIncludingThisAttempt >= MAX_CALENDAR_ATTEMPTS;
}

/** Database prefilter: rows whose backoff could possibly have elapsed (the shortest wait is 2 minutes). */
export function retryPrefilter(now: Date) {
  return [{ retryCount: 0 }, { lastSyncAt: null }, { lastSyncAt: { lte: new Date(now.getTime() - BASE_BACKOFF_MS) } }];
}

/**
 * A short error description that is safe to store and show: never raw provider
 * messages, response bodies or token material.
 */
export function describeCalendarError(op: CalendarOperation, error: unknown): string {
  if (error instanceof GoogleCalendarApiError) {
    return `[${op}] Google Calendar request failed (${error.kind}${error.status ? ` ${error.status}` : ""})`;
  }
  if (error instanceof GoogleOAuthError) return `[${op}] Google token refresh failed (${error.code})`;
  if (error instanceof TokenEncryptionError) return `[${op}] stored calendar credentials could not be read`;
  return `[${op}] unexpected error`;
}
