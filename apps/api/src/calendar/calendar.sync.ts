import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";
import { deterministicGoogleEventId, type CalendarEventData, type CalendarProvider } from "./calendar.provider.js";
import { createDefaultProviderResolver, type ProviderResolution, type ProviderResolver } from "./calendar-provider.factory.js";
import { CalendarConnectionError } from "./calendar-connection.service.js";
import {
  describeCalendarError,
  isCalendarOperationDue,
  isRetryExhausted,
  retryPrefilter,
  type CalendarOperation,
} from "./calendar.retry.js";

/**
 * Optional extra filter for the sync workers. The background job never passes
 * one (it processes every event). Tests pass a filter so they only touch their
 * own fixtures, never other records in a shared local database.
 */
export type CalendarScope = Prisma.CalendarEventWhereInput;

export interface CalendarSyncOptions {
  /** Provider resolution per user. Defaults to the production resolver (see calendar-provider.factory.ts). */
  resolver?: ProviderResolver;
  /** Current instant (inject a fixed clock in tests). */
  now?: Date;
}

const BATCH_SIZE = 50;

/**
 * Appointment statuses whose pending calendar creations and updates may still be
 * synchronized. COMPLETED is included because saving a visit note completes the
 * appointment, possibly before the workers reached its pending events (a creation
 * from booking, or an update from a reschedule). CANCELLED, NO_SHOW and
 * RESCHEDULED are excluded; deletions are handled separately.
 */
export const SYNCABLE_APPOINTMENT_STATUSES: Array<"CONFIRMED" | "COMPLETED"> = ["CONFIRMED", "COMPLETED"];
/** Statuses for pending creations (same set; kept for existing imports). */
export const CREATABLE_APPOINTMENT_STATUSES = SYNCABLE_APPOINTMENT_STATUSES;

interface AppointmentTimes {
  slotDate: Date;
  slotStartTime: string;
  slotEndTime: string;
  doctorProfile: { user: { lastName: string } };
}

/**
 * The generic remote event: no patient names and no clinical information.
 * Times are the clinic's local wall-clock times; the provider attaches the clinic
 * time zone, so nothing is converted or labelled as UTC here.
 */
function eventDataFor(calendarEventId: string, a: AppointmentTimes): CalendarEventData {
  const dateStr = a.slotDate.toISOString().split("T")[0];
  return {
    eventId: deterministicGoogleEventId(calendarEventId),
    summary: `Medical Appointment - Dr. ${a.doctorProfile.user.lastName}`,
    startDateTime: `${dateStr}T${a.slotStartTime}:00`,
    endDateTime: `${dateStr}T${a.slotEndTime}:00`,
    description: "Healthcare appointment",
  };
}

const APPOINTMENT_SELECT = {
  slotDate: true,
  slotStartTime: true,
  slotEndTime: true,
  doctorProfile: { select: { user: { select: { lastName: true } } } },
} as const;

/** Resolve each user's provider once per pass (one pass can serve many Google accounts). */
function resolutionCache(resolver: ProviderResolver) {
  const cache = new Map<string, Promise<ProviderResolution>>();
  return (userId: string): Promise<ProviderResolution> => {
    let r = cache.get(userId);
    if (!r) { r = resolver.resolve(userId); cache.set(userId, r); }
    return r;
  };
}

/**
 * Record a failed attempt. The row stays in its operation state (create stays
 * PENDING, update PENDING_UPDATE, delete PENDING_DELETE) until the 8th failure,
 * which makes it FAILED. A row that changed meanwhile is left alone.
 */
async function recordFailure(
  op: CalendarOperation,
  from: "PENDING" | "PENDING_UPDATE" | "PENDING_DELETE",
  event: { id: string; retryCount: number; updatedAt: Date },
  error: unknown,
  now: Date,
  guardUpdatedAt: boolean
): Promise<void> {
  const failures = event.retryCount + 1;
  await prisma.calendarEvent.updateMany({
    where: { id: event.id, syncStatus: from, ...(guardUpdatedAt ? { updatedAt: event.updatedAt } : {}) },
    data: {
      retryCount: failures,
      lastSyncAt: now,
      errorMessage: describeCalendarError(op, error),
      ...(isRetryExhausted(failures) ? { syncStatus: "FAILED" as const } : {}),
    },
  });
}

/**
 * Process pending CalendarEvent records (creation).
 * Creates the remote event in the event's OWN user's Google calendar and updates
 * the sync status. Idempotent: SYNCED events are never reprocessed, and the
 * deterministic remote id makes a repeated create harmless.
 *
 * Only events whose appointment is CONFIRMED or COMPLETED are created
 * (COMPLETED: a visit note was saved before this worker reached a still-pending
 * event; the visit happened, so the calendar entry is still correct). CANCELLED,
 * NO_SHOW and RESCHEDULED appointments are never created. If an appointment is
 * cancelled while an event is being created, the status transition below fails
 * (the row is no longer PENDING) and the freshly created remote event is deleted
 * instead of being left active.
 *
 * Users without a usable connection are skipped: their events stay PENDING and
 * no attempt is consumed. Failures are retried with backoff, up to 8 attempts.
 */
export async function processPendingCalendarEvents(scope?: CalendarScope, options: CalendarSyncOptions = {}): Promise<{
  processed: number;
  synced: number;
  failed: number;
  skipped: number;
}> {
  const resolver = options.resolver ?? createDefaultProviderResolver();
  const now = options.now ?? new Date();
  const serviceable = await resolver.serviceableUserIds();

  const pending = await prisma.calendarEvent.findMany({
    where: {
      syncStatus: "PENDING",
      appointment: { status: { in: SYNCABLE_APPOINTMENT_STATUSES } },
      OR: retryPrefilter(now),
      ...(serviceable ? { userId: { in: serviceable } } : {}),
      ...(scope ? { AND: [scope] } : {}),
    },
    include: { appointment: { select: APPOINTMENT_SELECT } },
    orderBy: { updatedAt: "asc" },
    take: BATCH_SIZE,
  });

  const due = pending.filter((e) => isCalendarOperationDue(e, now));
  if (due.length === 0) return { processed: 0, synced: 0, failed: 0, skipped: 0 };

  const resolveFor = resolutionCache(resolver);
  let synced = 0;
  let failed = 0;
  let skipped = 0;

  for (const event of due) {
    const resolution = await resolveFor(event.userId);
    if (resolution.kind === "skip") { skipped++; continue; }
    if (resolution.kind === "error") {
      await recordFailure("create", "PENDING", event, resolution.error, now, true);
      failed++;
      continue;
    }
    const provider: CalendarProvider = resolution.provider;

    try {
      const googleEventId = await provider.createEvent(eventDataFor(event.id, event.appointment));

      // Conditional transition: only if the row is still PENDING
      // (updatedAt guard: a reschedule touches the row, so stale data is never marked SYNCED)
      const updated = await prisma.calendarEvent.updateMany({
        where: { id: event.id, syncStatus: "PENDING", updatedAt: event.updatedAt },
        data: { googleEventId, syncStatus: "SYNCED", lastSyncAt: now, errorMessage: null, retryCount: 0 },
      });

      if (updated.count === 1) {
        synced++;
        continue;
      }

      // Rescheduled while the remote event was being created: the event was
      // created with stale times. Keep its id and queue an update instead.
      const current = await prisma.calendarEvent.findUnique({ where: { id: event.id }, select: { syncStatus: true } });
      if (current?.syncStatus === "PENDING") {
        const queued = await prisma.calendarEvent.updateMany({
          where: { id: event.id, syncStatus: "PENDING" },
          data: { googleEventId, syncStatus: "PENDING_UPDATE", errorMessage: null, retryCount: 0 },
        });
        if (queued.count === 1) {
          synced++;
          continue;
        }
      }

      // Cancelled while the remote event was being created: remove it now.
      try {
        await provider.deleteEvent(googleEventId);
        await prisma.calendarEvent.update({
          where: { id: event.id },
          data: { googleEventId: null, syncStatus: "DELETED", lastSyncAt: now, errorMessage: null },
        });
      } catch (deleteError) {
        // Keep the remote id so the deletion pass can retry
        await prisma.calendarEvent.update({
          where: { id: event.id },
          data: {
            googleEventId,
            syncStatus: "PENDING_DELETE",
            lastSyncAt: now,
            errorMessage: describeCalendarError("delete", deleteError),
            retryCount: 1,
          },
        });
      }
    } catch (error) {
      // The user's credentials became unusable mid-pass: pending, no attempt consumed
      if (error instanceof CalendarConnectionError) { skipped++; continue; }
      await recordFailure("create", "PENDING", event, error, now, true);
      failed++;
    }
  }

  return { processed: due.length - skipped, synced, failed, skipped };
}

/**
 * Process CalendarEvent records queued for update (PENDING_UPDATE), created by
 * appointment rescheduling. Pushes the appointment's current date/time to the
 * existing remote event in the event's own user's calendar. Runs for CONFIRMED and
 * COMPLETED appointments (a visit may be completed before a queued update syncs);
 * CANCELLED and other statuses are never updated.
 * - Success: SYNCED, only if the row was not changed meanwhile (updatedAt guard),
 *   so a newer reschedule or a cancellation is never overwritten. If the remote
 *   event had vanished and was recreated, its new id is stored.
 * - Failure: stays PENDING_UPDATE with a sanitized error and retryCount, retried
 *   with exponential backoff (2 minutes doubling, capped at 60); the 8th failed
 *   attempt makes the event FAILED.
 * - Users without a usable connection are skipped without consuming attempts.
 */
export async function processPendingCalendarUpdates(scope?: CalendarScope, options: CalendarSyncOptions = {}): Promise<{
  processed: number;
  updated: number;
  failed: number;
  skipped: number;
}> {
  const resolver = options.resolver ?? createDefaultProviderResolver();
  const now = options.now ?? new Date();
  const serviceable = await resolver.serviceableUserIds();

  const queued = await prisma.calendarEvent.findMany({
    where: {
      syncStatus: "PENDING_UPDATE",
      googleEventId: { not: null },
      appointment: { status: { in: SYNCABLE_APPOINTMENT_STATUSES } },
      OR: retryPrefilter(now),
      ...(serviceable ? { userId: { in: serviceable } } : {}),
      ...(scope ? { AND: [scope] } : {}),
    },
    include: { appointment: { select: APPOINTMENT_SELECT } },
    orderBy: { updatedAt: "asc" },
    take: BATCH_SIZE,
  });

  const due = queued.filter((e) => isCalendarOperationDue(e, now));
  if (due.length === 0) return { processed: 0, updated: 0, failed: 0, skipped: 0 };

  const resolveFor = resolutionCache(resolver);
  let updated = 0;
  let failed = 0;
  let skipped = 0;

  for (const event of due) {
    const resolution = await resolveFor(event.userId);
    if (resolution.kind === "skip") { skipped++; continue; }
    if (resolution.kind === "error") {
      await recordFailure("update", "PENDING_UPDATE", event, resolution.error, now, true);
      failed++;
      continue;
    }

    try {
      const result = await resolution.provider.updateEvent(event.googleEventId!, eventDataFor(event.id, event.appointment));
      const recreatedId = typeof result === "string" && result !== event.googleEventId ? result : undefined;

      const stored = await prisma.calendarEvent.updateMany({
        where: { id: event.id, syncStatus: "PENDING_UPDATE", updatedAt: event.updatedAt },
        data: {
          syncStatus: "SYNCED",
          lastSyncAt: now,
          errorMessage: null,
          retryCount: 0,
          ...(recreatedId ? { googleEventId: recreatedId } : {}),
        },
      });

      // The row changed during the call (newer reschedule or cancellation). If the remote
      // event was recreated under a new id, make sure the row points at it so a queued
      // update or deletion acts on the event that really exists.
      if (stored.count === 0 && recreatedId) {
        await prisma.calendarEvent.updateMany({
          where: { id: event.id, googleEventId: event.googleEventId },
          data: { googleEventId: recreatedId },
        });
      }
      updated++;
    } catch (error) {
      if (error instanceof CalendarConnectionError) { skipped++; continue; }
      await recordFailure("update", "PENDING_UPDATE", event, error, now, true);
      failed++;
    }
  }

  return { processed: due.length - skipped, updated, failed, skipped };
}

/**
 * Process CalendarEvent records queued for deletion (PENDING_DELETE), created by
 * cancellation and doctor leave.
 * - Success (including a remote event that is already gone: HTTP 404 or 410):
 *   status DELETED, googleEventId cleared.
 * - A row with no remote id has nothing to delete and is closed without a
 *   provider call.
 * - Failure: stays PENDING_DELETE with a sanitized error and retryCount, retried
 *   with exponential backoff; the 8th failed attempt makes the event FAILED (the
 *   remote id is kept for manual follow-up).
 * - Users without a usable connection are skipped without consuming attempts, so
 *   a queued deletion waits for them to reconnect.
 * Idempotent: DELETED events are never reprocessed.
 */
export async function processPendingCalendarDeletions(scope?: CalendarScope, options: CalendarSyncOptions = {}): Promise<{
  processed: number;
  deleted: number;
  failed: number;
  skipped: number;
}> {
  const resolver = options.resolver ?? createDefaultProviderResolver();
  const now = options.now ?? new Date();
  const serviceable = await resolver.serviceableUserIds();

  const queued = await prisma.calendarEvent.findMany({
    where: {
      syncStatus: "PENDING_DELETE",
      OR: retryPrefilter(now),
      ...(serviceable ? { userId: { in: serviceable } } : {}),
      ...(scope ? { AND: [scope] } : {}),
    },
    orderBy: { updatedAt: "asc" },
    take: BATCH_SIZE,
  });

  const due = queued.filter((e) => isCalendarOperationDue(e, now));
  if (due.length === 0) return { processed: 0, deleted: 0, failed: 0, skipped: 0 };

  const resolveFor = resolutionCache(resolver);
  let deleted = 0;
  let failed = 0;
  let skipped = 0;

  for (const event of due) {
    try {
      if (event.googleEventId) {
        const resolution = await resolveFor(event.userId);
        if (resolution.kind === "skip") { skipped++; continue; }
        if (resolution.kind === "error") throw resolution.error;
        await resolution.provider.deleteEvent(event.googleEventId);
      }
      await prisma.calendarEvent.updateMany({
        where: { id: event.id, syncStatus: "PENDING_DELETE" },
        data: { syncStatus: "DELETED", googleEventId: null, lastSyncAt: now, errorMessage: null, retryCount: 0 },
      });
      deleted++;
    } catch (error) {
      if (error instanceof CalendarConnectionError) { skipped++; continue; }
      await recordFailure("delete", "PENDING_DELETE", event, error, now, false);
      failed++;
    }
  }

  return { processed: due.length - skipped, deleted, failed, skipped };
}
