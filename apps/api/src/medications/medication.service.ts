/**
 * Patient medication list.
 *
 * Ownership comes from the existing relation chain
 *   Medication -> Prescription -> VisitNote -> Appointment.patientId
 * and the patient id is always the authenticated user's, never a request value.
 *
 * Only the fields below are returned. Internal ids and links (patientId,
 * notificationId, prescriptionId), delivery internals (attempts, errors) and the
 * LLM output are never selected.
 *
 * Reminder delivery state is NOT medication adherence: a SENT reminder only means
 * the reminder notification was delivered, not that a dose was taken. CareSync
 * does not record whether doses were taken.
 */
import { prisma } from "../db.js";
import { getClinicDate } from "../scheduling/clinic-time.js";
import { resolveClinicTimeZone } from "../notifications/notification.templates.js";
import { scheduleTimesFor } from "./frequency-times.js";

export type MedicationStatus = "UPCOMING" | "ACTIVE" | "COMPLETED" | "INACTIVE";
export type ReminderDeliveryStatus = "PENDING" | "SENT" | "FAILED";

export interface LatestReminder {
  /** Clinic-local date and time the reminder was scheduled for. */
  scheduledDate: string;
  scheduledTime: string;
  deliveryStatus: ReminderDeliveryStatus;
  sentAt: string | null;
  readAt: string | null;
}

export interface PatientMedication {
  id: string;
  name: string;
  dosage: string;
  frequency: string;
  duration: string;
  instructions: string | null;
  /** Clinic-local calendar dates, YYYY-MM-DD (inclusive range). */
  startDate: string;
  endDate: string;
  isActive: boolean;
  status: MedicationStatus;
  /** Daily reminder times, clinic wall-clock "HH:mm". */
  scheduleTimes: string[];
  prescription: { instructions: string | null; createdAt: string };
  appointment: { date: string; doctorName: string };
  /** Latest reminder delivery record, or null when none exists yet. Not an adherence record. */
  latestReminder: LatestReminder | null;
}

export interface PatientMedicationList {
  /** The clinic's current date and time zone, which the statuses were computed against. */
  clinicDate: string;
  timeZone: string;
  medications: PatientMedication[];
}

const dateOnly = (d: Date): string => d.toISOString().slice(0, 10);

/**
 * Status against the clinic's calendar date. All three values are date-only
 * "YYYY-MM-DD" strings, so the comparison is exact and never shifted by the
 * server's or UTC's date. A medication switched off (isActive false) is INACTIVE
 * whatever its dates are.
 */
export function computeMedicationStatus(med: { isActive: boolean; startDate: string; endDate: string }, clinicDate: string): MedicationStatus {
  if (!med.isActive) return "INACTIVE";
  if (clinicDate < med.startDate) return "UPCOMING";
  if (clinicDate > med.endDate) return "COMPLETED";
  return "ACTIVE";
}

const STATUS_ORDER: Record<MedicationStatus, number> = { ACTIVE: 0, UPCOMING: 1, COMPLETED: 2, INACTIVE: 3 };

export interface ListOptions {
  /** Current instant (inject a fixed clock in tests). */
  now?: Date;
  /** Clinic IANA time zone (defaults to CLINIC_TIME_ZONE, then Asia/Kolkata). */
  timeZone?: string;
}

export async function listPatientMedications(patientId: string, options: ListOptions = {}): Promise<PatientMedicationList> {
  const now = options.now ?? new Date();
  const timeZone = options.timeZone ?? resolveClinicTimeZone();
  const clinicDate = getClinicDate(now, timeZone);

  const rows = await prisma.medication.findMany({
    where: { prescription: { visitNote: { appointment: { patientId } } } },
    select: {
      id: true,
      name: true,
      dosage: true,
      frequency: true,
      duration: true,
      instructions: true,
      startDate: true,
      endDate: true,
      isActive: true,
      prescription: {
        select: {
          instructions: true,
          createdAt: true,
          visitNote: {
            select: {
              appointment: {
                select: {
                  slotDate: true,
                  doctorProfile: { select: { user: { select: { firstName: true, lastName: true } } } },
                },
              },
            },
          },
        },
      },
    },
  });

  // Latest reminder per medication. notificationId has no foreign key, so delivery
  // state comes from a second query, restricted to this patient's own notifications.
  const medicationIds = rows.map((r) => r.id);
  const reminders = medicationIds.length
    ? await prisma.medicationReminder.findMany({
        where: { patientId, medicationId: { in: medicationIds } },
        select: { medicationId: true, scheduledDate: true, scheduledTime: true, notificationId: true },
        orderBy: [{ scheduledDate: "desc" }, { scheduledTime: "desc" }],
      })
    : [];
  const notificationIds = [...new Set(reminders.map((r) => r.notificationId).filter((id): id is string => !!id))];
  const notifications = notificationIds.length
    ? await prisma.notification.findMany({
        where: { id: { in: notificationIds }, userId: patientId, type: "MEDICATION_REMINDER" },
        select: { id: true, status: true, sentAt: true, readAt: true },
      })
    : [];
  const notificationById = new Map(notifications.map((n) => [n.id, n]));

  const latestByMedication = new Map<string, LatestReminder>();
  for (const r of reminders) {
    if (latestByMedication.has(r.medicationId) || !r.notificationId) continue; // reminders are newest first
    const n = notificationById.get(r.notificationId);
    if (!n) continue; // no delivery record that belongs to this patient: not reported
    latestByMedication.set(r.medicationId, {
      scheduledDate: dateOnly(r.scheduledDate),
      scheduledTime: r.scheduledTime,
      deliveryStatus: n.status,
      sentAt: n.sentAt ? n.sentAt.toISOString() : null,
      readAt: n.readAt ? n.readAt.toISOString() : null,
    });
  }

  const medications: PatientMedication[] = rows.map((m) => {
    const startDate = dateOnly(m.startDate);
    const endDate = dateOnly(m.endDate);
    const appt = m.prescription.visitNote.appointment;
    const doctor = appt.doctorProfile.user;
    return {
      id: m.id,
      name: m.name,
      dosage: m.dosage,
      frequency: m.frequency,
      duration: m.duration,
      instructions: m.instructions,
      startDate,
      endDate,
      isActive: m.isActive,
      status: computeMedicationStatus({ isActive: m.isActive, startDate, endDate }, clinicDate),
      scheduleTimes: scheduleTimesFor(m.frequency),
      prescription: { instructions: m.prescription.instructions, createdAt: m.prescription.createdAt.toISOString() },
      appointment: { date: dateOnly(appt.slotDate), doctorName: `Dr. ${doctor.firstName} ${doctor.lastName}`.trim() },
      latestReminder: latestByMedication.get(m.id) ?? null,
    };
  });

  medications.sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.startDate.localeCompare(a.startDate) || a.name.localeCompare(b.name)
  );

  return { clinicDate, timeZone, medications };
}
