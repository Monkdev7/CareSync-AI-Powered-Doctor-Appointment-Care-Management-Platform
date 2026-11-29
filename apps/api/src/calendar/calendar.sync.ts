import { prisma } from "../db.js";
import { getCalendarProvider } from "./calendar.provider.js";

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
export async function processPendingCalendarEvents(): Promise<{
  processed: number;
  synced: number;
  failed: number;
}> {
  const pending = await prisma.calendarEvent.findMany({
    where: { syncStatus: "PENDING", appointment: { status: "CONFIRMED" } },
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
      const updated = await prisma.calendarEvent.updateMany({
        where: { id: event.id, syncStatus: "PENDING" },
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
 * Process CalendarEvent records queued for deletion (PENDING_DELETE).
 * - Success (including an already-missing remote event, which providers treat
 *   as success): status DELETED, googleEventId cleared.
 * - Failure: stays PENDING_DELETE with errorMessage and retryCount recorded;
 *   retried with exponential backoff (2^retryCount minutes, capped at 60).
 * Idempotent: DELETED events are never reprocessed.
 */
export async function processPendingCalendarDeletions(): Promise<{
  processed: number;
  deleted: number;
  failed: number;
}> {
  const queued = await prisma.calendarEvent.findMany({
    where: { syncStatus: "PENDING_DELETE" },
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
