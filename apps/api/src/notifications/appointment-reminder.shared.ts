import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";

/**
 * Appointment reminder notifications use referenceType "appointment_reminder" and
 * referenceId = the AppointmentReminder tracking row's id. The tracking row is
 * how a queued reminder is validated before delivery and cleaned up when the
 * appointment is cancelled or rescheduled.
 */
export const APPOINTMENT_REMINDER_REFERENCE_TYPE = "appointment_reminder";

type Db = Prisma.TransactionClient;

/**
 * Remove every UNSENT appointment reminder of an appointment: the tracking rows
 * and their notifications. Reminders whose notification is already SENT are
 * kept as history. Intended to run inside the cancel/reschedule transaction.
 * Returns the number of tracking rows removed.
 */
export async function removeUnsentAppointmentReminders(db: Db, appointmentId: string): Promise<number> {
  const reminders = await db.appointmentReminder.findMany({
    where: { appointmentId },
    select: { id: true, notificationId: true },
  });
  if (reminders.length === 0) return 0;

  const notificationIds = reminders.map((r) => r.notificationId).filter((id): id is string => !!id);
  const sent = notificationIds.length
    ? await db.notification.findMany({ where: { id: { in: notificationIds }, status: "SENT" }, select: { id: true } })
    : [];
  const sentIds = new Set(sent.map((n) => n.id));

  const unsent = reminders.filter((r) => !r.notificationId || !sentIds.has(r.notificationId));
  if (unsent.length === 0) return 0;

  await db.appointmentReminder.deleteMany({ where: { id: { in: unsent.map((r) => r.id) } } });
  const unsentNotificationIds = unsent.map((r) => r.notificationId).filter((id): id is string => !!id);
  if (unsentNotificationIds.length) {
    await db.notification.deleteMany({ where: { id: { in: unsentNotificationIds }, status: { not: "SENT" } } });
  }
  return unsent.length;
}

/**
 * Is a queued appointment reminder still valid to deliver? It must have its
 * tracking row, the appointment must still be CONFIRMED, and the appointment's
 * current slot must be the slot the reminder was generated for.
 */
export async function isQueuedAppointmentReminderValid(reminderId: string | null): Promise<boolean> {
  if (!reminderId) return false;
  const reminder = await prisma.appointmentReminder.findUnique({
    where: { id: reminderId },
    select: {
      slotDate: true,
      slotStartTime: true,
      appointment: { select: { status: true, slotDate: true, slotStartTime: true } },
    },
  });
  if (!reminder) return false;
  const a = reminder.appointment;
  return (
    a.status === "CONFIRMED" &&
    a.slotStartTime === reminder.slotStartTime &&
    a.slotDate.getTime() === reminder.slotDate.getTime()
  );
}

/** Drop a stale, unsent reminder (its notification and tracking row). */
export async function discardStaleAppointmentReminder(notificationId: string, reminderId: string | null): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.notification.deleteMany({ where: { id: notificationId, status: { not: "SENT" } } });
    if (reminderId) await tx.appointmentReminder.deleteMany({ where: { id: reminderId, notificationId } });
  });
}
