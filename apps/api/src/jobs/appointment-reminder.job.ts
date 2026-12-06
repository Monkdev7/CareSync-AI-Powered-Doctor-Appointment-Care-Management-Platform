import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";
import { clinicWallTimeToUtc, getClinicDate } from "../scheduling/clinic-time.js";
import { resolveClinicTimeZone, appointmentReminderEmail, type Recipient } from "../notifications/notification.templates.js";
import { APPOINTMENT_REMINDER_REFERENCE_TYPE } from "../notifications/appointment-reminder.shared.js";

export const DEFAULT_REMINDER_LEAD_HOURS = 24;

/** APPOINTMENT_REMINDER_HOURS_BEFORE as a positive number of hours (default 24). */
export function resolveAppointmentReminderLeadHours(raw: string | undefined = process.env.APPOINTMENT_REMINDER_HOURS_BEFORE): number {
  const value = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(value) && value > 0 ? value : DEFAULT_REMINDER_LEAD_HOURS;
}

export interface AppointmentReminderOptions {
  /** Current instant (inject a fixed clock in tests). */
  now?: Date;
  /** Clinic IANA time zone (defaults to CLINIC_TIME_ZONE, then Asia/Kolkata). */
  timeZone?: string;
  /** Lead time in hours (defaults to APPOINTMENT_REMINDER_HOURS_BEFORE, then 24). */
  leadHours?: number;
  /**
   * Extra Appointment filter. The scheduler never passes one; tests pass a filter
   * so they only touch their own fixtures.
   */
  scope?: Prisma.AppointmentWhereInput;
}

/**
 * Generate the appointment reminders that are due right now: one for the patient
 * and one for the doctor of each eligible appointment.
 *
 * An appointment is eligible when ALL hold:
 * - it is CONFIRMED and its start instant (clinic date + start time in the
 *   clinic time zone, never the server's) is still in the future;
 * - the reminder threshold (start - lead time) has arrived: no early reminders;
 * - it was booked, and last rescheduled, at or before that threshold. Anything
 *   booked or moved inside the window gets no reminder (the patient was just
 *   told by the booking/reschedule email);
 * - no reminder exists yet for this appointment, recipient and slot.
 * A job outage does not lose reminders: while the appointment is still upcoming,
 * the next run creates the reminder.
 *
 * Each reminder is created atomically under a row lock shared with cancel and
 * reschedule: the AppointmentReminder tracking row, its PENDING
 * APPOINTMENT_REMINDER notification (the existing outbox delivers it) and the
 * notificationId link are one transaction, for both recipients. Each recipient has
 * its own tracking row and notification, so delivery, retries and failures are
 * tracked per recipient.
 *
 * This is the unguarded core; the scheduler calls runAppointmentReminderJob.
 * Returns the number of reminders created (up to two per appointment).
 */
export async function generateDueAppointmentReminders(options: AppointmentReminderOptions = {}): Promise<number> {
  const now = options.now ?? new Date();
  const timeZone = options.timeZone ?? resolveClinicTimeZone();
  const leadHours = options.leadHours ?? resolveAppointmentReminderLeadHours();
  const leadMs = leadHours * 3_600_000;

  // Appointments starting within (now, now + lead] can be due: narrow by clinic dates
  const firstDate = new Date(`${getClinicDate(now, timeZone)}T00:00:00.000Z`);
  const lastDate = new Date(`${getClinicDate(new Date(now.getTime() + leadMs), timeZone)}T00:00:00.000Z`);

  const latestChange = {
    reschedules: { orderBy: { createdAt: "desc" as const }, take: 1, select: { createdAt: true } },
  };
  const candidates = await prisma.appointment.findMany({
    where: {
      status: "CONFIRMED",
      slotDate: { gte: firstDate, lte: lastDate },
      ...(options.scope ? { AND: [options.scope] } : {}),
    },
    select: {
      id: true,
      patientId: true,
      slotDate: true,
      slotStartTime: true,
      slotEndTime: true,
      createdAt: true,
      patient: { select: { firstName: true, lastName: true } },
      doctorProfile: { select: { userId: true, user: { select: { firstName: true, lastName: true } } } },
      ...latestChange,
    },
  });

  const settledAt = (a: { createdAt: Date; reschedules: Array<{ createdAt: Date }> }) =>
    Math.max(a.createdAt.getTime(), ...a.reschedules.map((r) => r.createdAt.getTime()));

  let created = 0;
  for (const appt of candidates) {
    const startMs = clinicWallTimeToUtc(appt.slotDate.toISOString().slice(0, 10), appt.slotStartTime, timeZone).getTime();
    if (startMs <= now.getTime()) continue; // no longer upcoming
    const thresholdMs = startMs - leadMs;
    if (thresholdMs > now.getTime()) continue; // too early: never remind before the threshold
    if (settledAt(appt) > thresholdMs) continue; // booked or rescheduled inside the window

    // One reminder per recipient (patient and doctor), each with its own
    // tracking row and notification. Skip when both already exist for this slot.
    const recipients: Array<{ role: Recipient; userId: string }> = [
      { role: "PATIENT", userId: appt.patientId },
      { role: "DOCTOR", userId: appt.doctorProfile.userId },
    ];
    const existing = await prisma.appointmentReminder.findMany({
      where: { appointmentId: appt.id, slotDate: appt.slotDate, slotStartTime: appt.slotStartTime, userId: { in: recipients.map((r) => r.userId) } },
      select: { userId: true },
    });
    if (recipients.every((r) => existing.some((x) => x.userId === r.userId))) continue;

    // Tracks which statement is running so only a unique-key violation from the
    // reminder insert is treated as "already created".
    let stage = "reminder" as "reminder" | "notification" | "link";
    try {
      const made = await prisma.$transaction(async (tx) => {
        // Same row lock as cancel/reschedule: they and this transaction serialize,
        // and so do concurrent runs of this job for the same appointment.
        const locked: Array<{ id: string }> = await tx.$queryRawUnsafe(
          `SELECT "id" FROM "Appointment" WHERE "id"::text = $1 FOR UPDATE`,
          appt.id
        );
        if (locked.length === 0) return 0;

        // Re-verify under the lock: still CONFIRMED, same slot, settled before the threshold
        const fresh = await tx.appointment.findUnique({
          where: { id: appt.id },
          select: { status: true, slotDate: true, slotStartTime: true, slotEndTime: true, createdAt: true, ...latestChange },
        });
        if (
          !fresh ||
          fresh.status !== "CONFIRMED" ||
          fresh.slotStartTime !== appt.slotStartTime ||
          fresh.slotDate.getTime() !== appt.slotDate.getTime() ||
          settledAt(fresh) > thresholdMs
        ) {
          return 0;
        }

        const ctx = {
          appointmentId: appt.id,
          slot: { date: fresh.slotDate, startTime: fresh.slotStartTime, endTime: fresh.slotEndTime },
          doctor: appt.doctorProfile.user,
          patient: appt.patient,
        };
        let made = 0;
        for (const r of recipients) {
          // Re-check under the lock: another run may have created it meanwhile
          const already = await tx.appointmentReminder.findUnique({
            where: {
              appointmentId_userId_slotDate_slotStartTime: {
                appointmentId: appt.id,
                userId: r.userId,
                slotDate: appt.slotDate,
                slotStartTime: appt.slotStartTime,
              },
            },
            select: { id: true },
          });
          if (already) continue;

          stage = "reminder";
          const reminder = await tx.appointmentReminder.create({
            data: { appointmentId: appt.id, userId: r.userId, slotDate: appt.slotDate, slotStartTime: appt.slotStartTime },
          });

          stage = "notification";
          const email = appointmentReminderEmail(ctx, { timeZone }, r.role);
          const notification = await tx.notification.create({
            data: {
              userId: r.userId,
              type: "APPOINTMENT_REMINDER",
              subject: email.subject,
              body: email.body,
              status: "PENDING",
              referenceId: reminder.id,
              referenceType: APPOINTMENT_REMINDER_REFERENCE_TYPE,
            },
          });

          stage = "link";
          await tx.appointmentReminder.update({ where: { id: reminder.id }, data: { notificationId: notification.id } });
          made++;
        }
        return made;
      });
      created += made;
    } catch (e: any) {
      if (e?.code === "P2002" && stage === "reminder") continue; // concurrent run already created it
      throw e; // anything else is a real failure and rolled the whole reminder back
    }
  }  return created;
}

// In-process guard: one appointment-reminder run at a time in this process.
// (It does not coordinate several API instances; the unique key does.)
let running = false;
let skippedTicks = 0;
const SKIP_LOG_EVERY = 20;

/**
 * Scheduled entry point: generates due reminders, skipping a tick while the
 * previous run is still active.
 */
export async function runAppointmentReminderJob(options: AppointmentReminderOptions = {}): Promise<number> {
  if (running) {
    skippedTicks++;
    if (skippedTicks === 1 || skippedTicks % SKIP_LOG_EVERY === 0) {
      console.warn(`[appointment-reminder] previous run still in progress; skipped ${skippedTicks} tick(s)`);
    }
    return 0;
  }

  running = true;
  skippedTicks = 0;
  try {
    const created = await generateDueAppointmentReminders(options);
    if (created > 0) console.log(`[appointment-reminder] Created ${created} reminders`);
    return created;
  } finally {
    running = false;
  }
}
