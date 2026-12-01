import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";
import { clinicWallTimeToUtc, getClinicDate } from "../scheduling/clinic-time.js";
import { resolveClinicTimeZone, medicationReminderEmail } from "../notifications/notification.templates.js";

/** Clinic wall-clock reminder times per frequency. */
export const FREQUENCY_TIMES: Record<string, string[]> = {
  ONCE_DAILY: ["08:00"],
  TWICE_DAILY: ["08:00", "20:00"],
  THREE_TIMES_DAILY: ["08:00", "14:00", "20:00"],
  EVERY_8_HOURS: ["06:00", "14:00", "22:00"],
  EVERY_12_HOURS: ["08:00", "20:00"],
};

/** A reminder is only generated when it is due, and at most this late. */
export const MEDICATION_REMINDER_GRACE_MS = 60 * 60_000;

export interface MedicationReminderOptions {
  /** Current instant (inject a fixed clock in tests). */
  now?: Date;
  /** Clinic IANA time zone (defaults to CLINIC_TIME_ZONE, then Asia/Kolkata). */
  timeZone?: string;
  /**
   * Extra Medication filter. The scheduler never passes one; tests pass a filter
   * so they only touch their own fixtures.
   */
  scope?: Prisma.MedicationWhereInput;
}

/**
 * Generate the medication reminders that are due right now.
 *
 * For every active medication whose clinic-local date is inside its inclusive
 * [startDate, endDate] range, each scheduled clinic wall-clock time is converted
 * to a real instant (CLINIC_TIME_ZONE, never the server's zone). A reminder is
 * created only when:  scheduledAt <= now  and  now - scheduledAt <= 60 minutes.
 * Future reminders wait; reminders missed by more than an hour are skipped.
 *
 * Each reminder is created atomically: the MedicationReminder, its PENDING
 * MEDICATION_REMINDER notification (the existing outbox delivers it) and the
 * notificationId link are one transaction. Duplicates are prevented by the
 * (medicationId, scheduledDate, scheduledTime) unique key.
 *
 * This is the unguarded core; the scheduler calls runMedicationReminderJob.
 * Returns the number of reminders created.
 */
export async function generateDueMedicationReminders(options: MedicationReminderOptions = {}): Promise<number> {
  const now = options.now ?? new Date();
  const timeZone = options.timeZone ?? resolveClinicTimeZone();

  // The clinic's calendar date (not the server's), as a date-only UTC value
  const clinicToday = getClinicDate(now, timeZone);
  const todayDate = new Date(`${clinicToday}T00:00:00.000Z`);

  const medications = await prisma.medication.findMany({
    where: {
      isActive: true,
      startDate: { lte: todayDate },
      endDate: { gte: todayDate },
      ...(options.scope ? { AND: [options.scope] } : {}),
    },
    include: { prescription: { include: { visitNote: { include: { appointment: { select: { patientId: true } } } } } } },
  });

  let created = 0;
  for (const med of medications) {
    const times = FREQUENCY_TIMES[med.frequency] ?? ["08:00"];
    const patientId = med.prescription.visitNote.appointment.patientId;

    for (const time of times) {
      const scheduledAt = clinicWallTimeToUtc(clinicToday, time, timeZone);
      const lateMs = now.getTime() - scheduledAt.getTime();
      if (lateMs < 0) continue; // not due yet
      if (lateMs > MEDICATION_REMINDER_GRACE_MS) continue; // missed by more than 60 minutes

      const key = { medicationId: med.id, scheduledDate: todayDate, scheduledTime: time };
      const existing = await prisma.medicationReminder.findUnique({
        where: { medicationId_scheduledDate_scheduledTime: key },
        select: { id: true },
      });
      if (existing) continue;

      // Tracks which statement is running so only a unique-key violation from the
      // reminder insert is treated as "already created".
      let stage = "reminder" as "reminder" | "notification" | "link";
      try {
        await prisma.$transaction(async (tx) => {
          stage = "reminder";
          const reminder = await tx.medicationReminder.create({ data: { ...key, patientId } });

          stage = "notification";
          const email = medicationReminderEmail();
          const notification = await tx.notification.create({
            data: {
              userId: patientId,
              type: "MEDICATION_REMINDER",
              subject: email.subject,
              body: email.body,
              status: "PENDING",
              referenceId: reminder.id,
              referenceType: "medication_reminder",
            },
          });

          stage = "link";
          await tx.medicationReminder.update({ where: { id: reminder.id }, data: { notificationId: notification.id } });
        });
        created++;
      } catch (e: any) {
        if (e?.code === "P2002" && stage === "reminder") continue; // concurrent run already created it
        throw e; // anything else is a real failure and rolled the whole reminder back
      }
    }
  }
  return created;
}

// In-process guard: one medication-reminder run at a time in this process.
// (It does not coordinate several API instances; the unique key does.)
let running = false;
let skippedTicks = 0;
const SKIP_LOG_EVERY = 20;

/**
 * Scheduled entry point: generates due reminders, skipping a tick while the
 * previous run is still active.
 */
export async function runMedicationReminderJob(options: MedicationReminderOptions = {}): Promise<number> {
  if (running) {
    skippedTicks++;
    if (skippedTicks === 1 || skippedTicks % SKIP_LOG_EVERY === 0) {
      console.warn(`[medication-reminder] previous run still in progress; skipped ${skippedTicks} tick(s)`);
    }
    return 0;
  }

  running = true;
  skippedTicks = 0;
  try {
    const created = await generateDueMedicationReminders(options);
    if (created > 0) console.log(`[medication-reminder] Created ${created} reminders`);
    return created;
  } finally {
    running = false;
  }
}
