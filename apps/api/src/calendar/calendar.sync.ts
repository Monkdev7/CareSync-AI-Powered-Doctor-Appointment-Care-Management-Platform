import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";
import { getCalendarProvider } from "./calendar.provider.js";

/**
 * Optional extra filter for the sync workers. The background job never passes
 * one (it processes every event). Tests pass a filter so they only touch their
 * own fixtures, never other records in a shared local database.
 */
export type CalendarScope = Prisma.CalendarEventWhereInput;

/**
 * Process pending CalendarEvent records.
 * Creates Google Calendar events and updates sync status.
 * Idempotent: SYNCED events are never reprocessed.
 *
 * Only events whose appointment is still CONFIRMED are created. If an
 * appointment is cancelled while an event is being created, the status
 * transition below fails (the row is no longer PENDING) and the freshly
 * created remote event is deleted instead of being left active.
 */
export async function processPendingCalendarEvents(scope?: CalendarScope): Promise<{
  processed: number;
  synced: number;
  failed: number;
}> {
  const pending = await prisma.calendarEvent.findMany({
    where: {
      syncStatus: "PENDING",
      appointment: { status: "CONFIRMED" },
      ...(scope ? { AND: [scope] } : {}),
    },
    include: {
      appointment: {
        select: {
          slotDate: true,
          slotStartTime: true,
          slotEndTime: true,
          doctorProfile: {
            select: { user: { select: { firstName: true, lastName: true } } },
          },
        },
      },
    },
    take: 50,
  });

  if (pending.length === 0) return { processed: 0, synced: 0, failed: 0 };

  const provider = getCalendarProvider();
  const now = new Date();
  let synced = 0;
  let failed = 0;

  for (const event of pending) {
    try {
      const dateStr = event.appointment.slotDate.toISOString().split("T")[0];
      const doctorName = `Dr. ${event.appointment.doctorProfile.user.lastName}`;

      const googleEventId = await provider.createEvent({
        summary: `Medical Appointment - ${doctorName}`,
        startDateTime: `${dateStr}T${event.appointment.slotStartTime}:00`,
        endDateTime: `${dateStr}T${event.appointment.slotEndTime}:00`,
        description: "Healthcare appointment",
      });

      // Conditional transition: only if the row is still PENDING
      // (updatedAt guard: a reschedule touches the row, so stale data is never marked SYNCED)
      const updated = await prisma.calendarEvent.updateMany({
        where: { id: event.id, syncStatus: "PENDING", updatedAt: event.updatedAt },
        data: {
          googleEventId,
          syncStatus: "SYNCED",
          lastSyncAt: now,
          errorMessage: null,
        },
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
      } catch (deleteError: any) {
        // Keep the remote id so the deletion pass can retry
        await prisma.calendarEvent.update({
          where: { id: event.id },
          data: {
            googleEventId,
            syncStatus: "PENDING_DELETE",
            lastSyncAt: now,
            errorMessage: deleteError.message || "Calendar delete failed",
            retryCount: { increment: 1 },
          },
        });
      }
    } catch (error: any) {
      // Conditional: never overwrite a PENDING_DELETE / DELETED state
      await prisma.calendarEvent.updateMany({
        where: { id: event.id, syncStatus: "PENDING" },
        data: {
          syncStatus: "FAILED",
          errorMessage: error.message || "Calendar sync failed",
          retryCount: event.retryCount + 1,
          lastSyncAt: now,
        },
      });
      failed++;
    }
  }

  return { processed: pending.length, synced, failed };
}

/**
 * Process CalendarEvent records queued for update (PENDING_UPDATE), created by
 * appointment rescheduling. Pushes the appointment's current date/time to the
 * existing remote event.
 * - Success: SYNCED, only if the row was not changed meanwhile (updatedAt guard),
 *   so a newer reschedule or a cancellation is never overwritten.
 * - Failure: stays PENDING_UPDATE with errorMessage/retryCount; retried with
 *   exponential backoff (2^retryCount minutes, capped at 60).
 */
export async function processPendingCalendarUpdates(scope?: CalendarScope): Promise<{
  processed: number;
  updated: number;
  failed: number;
}> {
  const queued = await prisma.calendarEvent.findMany({
    where: {
      syncStatus: "PENDING_UPDATE",
      googleEventId: { not: null },
      appointment: { status: "CONFIRMED" },
      ...(scope ? { AND: [scope] } : {}),
    },
    include: {
      appointment: {
        select: {
          slotDate: true,
          slotStartTime: true,
          slotEndTime: true,
          doctorProfile: { select: { user: { select: { lastName: true } } } },
        },
      },
    },
    orderBy: { updatedAt: "asc" },
    take: 50,
  });

  const now = new Date();
  const eligible = queued.filter((e) => {
    if (!e.lastSyncAt || e.retryCount === 0) return true;
    const backoffMs = Math.min(Math.pow(2, e.retryCount), 60) * 60_000;
    return now.getTime() >= e.lastSyncAt.getTime() + backoffMs;
  });

  if (eligible.length === 0) return { processed: 0, updated: 0, failed: 0 };

  const provider = getCalendarProvider();
  let updated = 0;
  let failed = 0;

  for (const event of eligible) {
    try {
      const dateStr = event.appointment.slotDate.toISOString().split("T")[0];
      await provider.updateEvent(event.googleEventId!, {
        summary: `Medical Appointment - Dr. ${event.appointment.doctorProfile.user.lastName}`,
        startDateTime: `${dateStr}T${event.appointment.slotStartTime}:00`,
        endDateTime: `${dateStr}T${event.appointment.slotEndTime}:00`,
        description: "Healthcare appointment",
      });
      await prisma.calendarEvent.updateMany({
        where: { id: event.id, syncStatus: "PENDING_UPDATE", updatedAt: event.updatedAt },
        data: { syncStatus: "SYNCED", lastSyncAt: now, errorMessage: null },
      });
      updated++;
    } catch (error: any) {
      await prisma.calendarEvent.updateMany({
        where: { id: event.id, syncStatus: "PENDING_UPDATE", updatedAt: event.updatedAt },
        data: {
          errorMessage: error.message || "Calendar update failed",
          retryCount: event.retryCount + 1,
          lastSyncAt: now,
        },
      });
      failed++;
    }
  }

  return { processed: eligible.length, updated, failed };
}

/**
 * Process CalendarEvent records queued for deletion (PENDING_DELETE).
 * - Success (including an already-missing remote event, which providers treat
 *   as success): status DELETED, googleEventId cleared.
 * - Failure: stays PENDING_DELETE with errorMessage and retryCount recorded;
 *   retried with exponential backoff (2^retryCount minutes, capped at 60).
 * Idempotent: DELETED events are never reprocessed.
 */
export async function processPendingCalendarDeletions(scope?: CalendarScope): Promise<{
  processed: number;
  deleted: number;
  failed: number;
}> {
  const queued = await prisma.calendarEvent.findMany({
    where: { syncStatus: "PENDING_DELETE", ...(scope ? { AND: [scope] } : {}) },
    orderBy: { updatedAt: "asc" },
    take: 50,
  });

  const now = new Date();
  const eligible = queued.filter((e) => {
    if (!e.lastSyncAt || e.retryCount === 0) return true;
    const backoffMs = Math.min(Math.pow(2, e.retryCount), 60) * 60_000;
    return now.getTime() >= e.lastSyncAt.getTime() + backoffMs;
  });

  if (eligible.length === 0) return { processed: 0, deleted: 0, failed: 0 };

  const provider = getCalendarProvider();
  let deleted = 0;
  let failed = 0;

  for (const event of eligible) {
    try {
      if (event.googleEventId) {
        await provider.deleteEvent(event.googleEventId);
      }
      await prisma.calendarEvent.updateMany({
        where: { id: event.id, syncStatus: "PENDING_DELETE" },
        data: { syncStatus: "DELETED", googleEventId: null, lastSyncAt: now, errorMessage: null },
      });
      deleted++;
    } catch (error: any) {
      await prisma.calendarEvent.updateMany({
        where: { id: event.id, syncStatus: "PENDING_DELETE" },
        data: {
          errorMessage: error.message || "Calendar delete failed",
          retryCount: event.retryCount + 1,
          lastSyncAt: now,
        },
      });
      failed++;
    }
  }

  return { processed: eligible.length, deleted, failed };
}
