import { prisma } from "../db.js";
import { findSlotConflicts, getGeneratedSlots, lockDoctorSlots } from "../availability/availability.service.js";
import { removeUnsentAppointmentReminders } from "../notifications/appointment-reminder.shared.js";
import {
  bookingConfirmationEmail,
  cancellationEmail,
  rescheduleEmail,
  type AppointmentEmailContext,
} from "../notifications/notification.templates.js";
import type { CreateHoldInput, ConfirmAppointmentInput } from "./appointment.schemas.js";

const HOLD_DURATION_MINUTES = Number(process.env.SLOT_HOLD_DURATION_MINUTES) || 5;

export interface HoldResult {
  id: string;
  doctorProfileId: string;
  slotDate: Date;
  slotStartTime: string;
  slotEndTime: string;
  expiresAt: Date;
}

/**
 * Application-level error with HTTP status and structured code.
 */
export class AppError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string
  ) {
    super(message);
    this.name = "AppError";
  }
}

/**
 * Create a slot hold for a patient.
 * Validates that the slot is actually available before attempting to create.
 * The database unique constraint is the final concurrency guard.
 */
export async function createSlotHold(
  patientId: string,
  input: CreateHoldInput
): Promise<HoldResult> {
  // 1. Validate doctor exists and is active
  const doctor = await prisma.doctorProfile.findUnique({
    where: { id: input.doctorProfileId },
    include: { user: { select: { isActive: true } } },
  });

  if (!doctor || !doctor.user.isActive) {
    throw new AppError(404, "DOCTOR_NOT_FOUND", "Doctor not found or inactive");
  }

  const slotDate = parseDateForDb(input.slotDate);

  // 2–3. Check and create under the doctor's slot lock, so two overlapping
  // requests cannot both pass the check (the unique index only covers equal
  // start times).
  return prisma.$transaction(async (tx) => {
    await lockDoctorSlots(tx, input.doctorProfileId);

    // The slot must be on the doctor's current grid (duration, working hours, leave)…
    const grid = await getGeneratedSlots(tx, input.doctorProfileId, slotDate);
    const onGrid = grid.some((s) => s.startTime === input.slotStartTime && s.endTime === input.slotEndTime);
    // …and its range must not overlap a CONFIRMED appointment or an active hold.
    const conflicts = onGrid
      ? await findSlotConflicts(tx, input.doctorProfileId, slotDate, input.slotStartTime, input.slotEndTime)
      : null;
    if (!onGrid || !conflicts || conflicts.appointments.length > 0 || conflicts.holds.length > 0) {
      throw new AppError(409, "SLOT_UNAVAILABLE", "This slot is not available");
    }

    // Expired holds never block: remove an expired hold with the same start time
    // so it cannot trip the (doctor, date, start) unique constraint.
    await tx.slotHold.deleteMany({
      where: { doctorProfileId: input.doctorProfileId, slotDate, slotStartTime: input.slotStartTime, expiresAt: { lte: new Date() } },
    });

    const expiresAt = new Date(Date.now() + HOLD_DURATION_MINUTES * 60 * 1000);
    return tx.slotHold.create({
      data: {
        doctorProfileId: input.doctorProfileId,
        patientId,
        slotDate,
        slotStartTime: input.slotStartTime,
        slotEndTime: input.slotEndTime,
        expiresAt,
      },
    });
  });
}

/**
 * Confirm an appointment by atomically consuming a hold.
 *
 * Transaction steps:
 * 1. DELETE the hold with RETURNING (WHERE id, patientId, expiresAt > NOW)
 * 2. INSERT Appointment (CONFIRMED)
 * 3. INSERT SymptomSubmission
 * 4. INSERT CalendarEvent (PENDING)
 * 5. INSERT Notification rows (PENDING, outbox pattern)
 * 6. COMMIT
 *
 * If the DELETE returns 0 rows, the hold is expired/invalid → abort.
 * The partial unique index on Appointment is the final double-booking guard.
 */
export async function confirmAppointment(
  patientId: string,
  input: ConfirmAppointmentInput
) {
  return prisma.$transaction(async (tx) => {
    // 0. Take the doctor's slot lock BEFORE touching the hold row, the same
    // order as hold creation and rescheduling (lock, then rows).
    const owner: Array<{ doctorProfileId: string }> = await tx.$queryRawUnsafe(
      `SELECT "doctorProfileId" FROM "SlotHold" WHERE "id"::text = $1 AND "patientId"::text = $2`,
      input.holdId,
      patientId
    );
    if (owner.length === 0) {
      throw new AppError(409, "HOLD_EXPIRED", "Hold expired or invalid. Please select a new slot.");
    }
    await lockDoctorSlots(tx, owner[0].doctorProfileId);

    // 1. Atomically consume the hold and retrieve its data
    const deletedHolds: Array<{
      id: string;
      doctorProfileId: string;
      slotDate: Date;
      slotStartTime: string;
      slotEndTime: string;
    }> = await tx.$queryRawUnsafe(
      `DELETE FROM "SlotHold"
       WHERE "id"::text = $1
         AND "patientId"::text = $2
         AND "expiresAt" > NOW()
       RETURNING "id", "doctorProfileId", "slotDate", "slotStartTime", "slotEndTime"`,
      input.holdId,
      patientId
    );

    if (deletedHolds.length === 0) {
      throw new AppError(
        409,
        "HOLD_EXPIRED",
        "Hold expired or invalid. Please select a new slot."
      );
    }

    const hold = deletedHolds[0];

    // 1b. The held range must still be free: no CONFIRMED appointment (or other
    // active hold) may overlap it now, even if one appeared after the hold was made.
    const conflicts = await findSlotConflicts(tx, hold.doctorProfileId, hold.slotDate, hold.slotStartTime, hold.slotEndTime);
    if (conflicts.appointments.length > 0 || conflicts.holds.length > 0) {
      throw new AppError(409, "SLOT_ALREADY_BOOKED", "Appointment slot is no longer available");
    }
    // 1c. Leave creation deletes holds in its period under the same lock, so a
    // surviving hold should never fall on leave; reject it anyway if it does.
    const onLeave = await tx.doctorLeave.findFirst({
      where: { doctorProfileId: hold.doctorProfileId, startDate: { lte: hold.slotDate }, endDate: { gte: hold.slotDate } },
      select: { id: true },
    });
    if (onLeave) {
      throw new AppError(409, "SLOT_UNAVAILABLE", "This slot is not available");
    }

    // 2. Create the appointment (partial unique index prevents double-booking)
    const appointment = await tx.appointment.create({
      data: {
        patientId,
        doctorProfileId: hold.doctorProfileId,
        slotDate: hold.slotDate,
        slotStartTime: hold.slotStartTime,
        slotEndTime: hold.slotEndTime,
        status: "CONFIRMED",
      },
    });

    // 3. Create symptom submission
    await tx.symptomSubmission.create({
      data: {
        appointmentId: appointment.id,
        patientId,
        symptoms: input.symptoms,
        duration: input.duration || null,
        severity: input.severity || null,
        additionalNotes: input.additionalNotes || null,
      },
    });

    // 4. Create CalendarEvent for BOTH patient and doctor (PENDING — sync is async)
    await tx.calendarEvent.create({
      data: { appointmentId: appointment.id, userId: patientId, syncStatus: "PENDING" },
    });

    // 5. Create notification rows (outbox — actual email sending is M8)
    const doctorProfile = await tx.doctorProfile.findUnique({
      where: { id: hold.doctorProfileId },
      select: { userId: true, user: { select: { firstName: true, lastName: true } } },
    });
    const patientNames = await tx.user.findUnique({
      where: { id: patientId },
      select: { firstName: true, lastName: true },
    });

    await tx.calendarEvent.create({
      data: { appointmentId: appointment.id, userId: doctorProfile!.userId, syncStatus: "PENDING" },
    });

    const emailCtx: AppointmentEmailContext = {
      appointmentId: appointment.id,
      slot: { date: hold.slotDate, startTime: hold.slotStartTime, endTime: hold.slotEndTime },
      doctor: doctorProfile!.user,
      patient: patientNames,
    };
    const patientEmail = bookingConfirmationEmail("PATIENT", emailCtx);
    const doctorEmail = bookingConfirmationEmail("DOCTOR", emailCtx);

    await tx.notification.createMany({
      data: [
        {
          userId: patientId,
          type: "BOOKING_CONFIRMATION",
          subject: patientEmail.subject,
          body: patientEmail.body,
          status: "PENDING",
          referenceId: appointment.id,
          referenceType: "appointment",
        },
        {
          userId: doctorProfile!.userId,
          type: "BOOKING_CONFIRMATION",
          subject: doctorEmail.subject,
          body: doctorEmail.body,
          status: "PENDING",
          referenceId: appointment.id,
          referenceType: "appointment",
        },
      ],
    });

    // Return the confirmed appointment
    return tx.appointment.findUnique({
      where: { id: appointment.id },
      include: {
        symptomSubmission: true,
        doctorProfile: {
          include: {
            user: { select: { firstName: true, lastName: true, email: true } },
            specialisation: true,
          },
        },
      },
    });
  });
}

export interface CancelActor {
  id: string;
  role: "PATIENT" | "DOCTOR" | "ADMIN";
}

/**
 * Cancel a CONFIRMED appointment (patient owner or assigned doctor only).
 *
 * Transaction steps:
 * 1. Lock the appointment row (SELECT ... FOR UPDATE). Concurrent cancels and
 *    in-flight visit-note inserts (FK key-share lock) serialize on this lock.
 * 2. Authorise (404 for non-owners, matching existing conventions).
 * 3. Already CANCELLED -> idempotent success, no side effects.
 *    Any other non-CONFIRMED status -> 409. Existing visit note -> 409.
 * 4. Conditional update CONFIRMED -> CANCELLED (releases the slot: the partial
 *    unique index and availability both only consider CONFIRMED rows).
 * 5. Insert CANCELLATION notifications (outbox) for patient and doctor.
 * 6. Queue calendar deletion: events with a remote id -> PENDING_DELETE,
 *    events without one -> DELETED.
 *
 * No email or calendar API call happens here; background workers do that.
 */
export async function cancelAppointment(
  actor: CancelActor,
  appointmentId: string,
  reason?: string
) {
  const cleanReason = reason?.trim() ? reason.trim().slice(0, 500) : null;

  await prisma.$transaction(async (tx) => {
    const locked: Array<{ id: string }> = await tx.$queryRawUnsafe(
      `SELECT "id" FROM "Appointment" WHERE "id"::text = $1 FOR UPDATE`,
      appointmentId
    );
    if (locked.length === 0) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }

    const appointment = await tx.appointment.findUnique({
      where: { id: appointmentId },
      include: {
        doctorProfile: { select: { userId: true, user: { select: { firstName: true, lastName: true } } } },
        patient: { select: { firstName: true, lastName: true } },
        visitNote: { select: { id: true } },
      },
    });
    if (!appointment) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }

    const isPatientOwner = actor.role === "PATIENT" && appointment.patientId === actor.id;
    const isAssignedDoctor = actor.role === "DOCTOR" && appointment.doctorProfile.userId === actor.id;
    if (!isPatientOwner && !isAssignedDoctor) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }

    // Repeated cancellation: success without duplicate side effects
    if (appointment.status === "CANCELLED") return;

    // Checked before the status: a visit note now also marks the appointment
    // COMPLETED, and the visit note is the more specific reason to refuse.
    if (appointment.visitNote) {
      throw new AppError(
        409,
        "VISIT_NOTE_EXISTS",
        "Appointment cannot be cancelled because a visit note already exists"
      );
    }
    if (appointment.status !== "CONFIRMED") {
      throw new AppError(
        409,
        "INVALID_STATUS",
        `Only confirmed appointments can be cancelled (current status: ${appointment.status})`
      );
    }

    const updated = await tx.appointment.updateMany({
      where: { id: appointmentId, status: "CONFIRMED" },
      data: { status: "CANCELLED", cancellationReason: cleanReason },
    });
    if (updated.count === 0) {
      throw new AppError(409, "INVALID_STATUS", "Appointment status changed; please retry");
    }

    const emailCtx: AppointmentEmailContext = {
      appointmentId: appointment.id,
      slot: { date: appointment.slotDate, startTime: appointment.slotStartTime, endTime: appointment.slotEndTime },
      doctor: appointment.doctorProfile.user,
      patient: appointment.patient,
    };
    // The free-text reason is stored on the appointment but never emailed (privacy)
    const cancelDetails = { cancelledBy: actor.role === "PATIENT" ? ("PATIENT" as const) : ("DOCTOR" as const) };
    const patientEmail = cancellationEmail("PATIENT", emailCtx, cancelDetails);
    const doctorEmail = cancellationEmail("DOCTOR", emailCtx, cancelDetails);
    await tx.notification.createMany({
      data: [
        {
          userId: appointment.patientId,
          type: "CANCELLATION",
          subject: patientEmail.subject,
          body: patientEmail.body,
          status: "PENDING",
          referenceId: appointment.id,
          referenceType: "appointment",
        },
        {
          userId: appointment.doctorProfile.userId,
          type: "CANCELLATION",
          subject: doctorEmail.subject,
          body: doctorEmail.body,
          status: "PENDING",
          referenceId: appointment.id,
          referenceType: "appointment",
        },
      ],
    });

    // Unsent appointment reminders must not go out for a cancelled appointment
    // (already-SENT reminders stay as history)
    await removeUnsentAppointmentReminders(tx, appointmentId);

    // Queue calendar deletion (leave any already-DELETED events untouched)
    await tx.calendarEvent.updateMany({
      where: {
        appointmentId,
        googleEventId: { not: null },
        syncStatus: { in: ["PENDING", "SYNCED", "FAILED", "PENDING_UPDATE"] },
      },
      data: { syncStatus: "PENDING_DELETE", errorMessage: null, retryCount: 0 },
    });
    await tx.calendarEvent.updateMany({
      where: {
        appointmentId,
        googleEventId: null,
        syncStatus: { in: ["PENDING", "SYNCED", "FAILED", "PENDING_UPDATE"] },
      },
      data: { syncStatus: "DELETED", errorMessage: null },
    });
  });

  return getAppointmentById(appointmentId);
}

/**
 * Reschedule a CONFIRMED appointment to a slot the patient already holds
 * (same doctor only). The existing Appointment row is updated in place, so the
 * symptom submission, pre-visit summary and calendar event rows stay attached.
 *
 * Transaction steps (any failure rolls back everything, including the hold
 * consumption, so the original booking and the hold are left untouched):
 * 1. Lock the appointment row (SELECT ... FOR UPDATE), shared with cancel and
 *    visit-note creation.
 * 2. Ownership (patient only, else 404), status CONFIRMED, no visit note, and
 *    the caller's expected current slot must match (else 409 APPOINTMENT_CHANGED).
 * 3. Validate the hold (own, unexpired, same doctor, different slot), then
 *    consume it atomically with DELETE ... RETURNING.
 * 4. Revalidate doctor activity and that the slot is on the doctor's current
 *    slot grid (duration, working hours, leave).
 * 5. Update the slot in place. The partial unique index rejects a slot that
 *    another CONFIRMED appointment holds (P2002 -> 409 SLOT_ALREADY_BOOKED).
 * 6. Insert history, notifications (outbox) and queue calendar updates.
 *
 * No external call happens inside the transaction.
 */
export async function rescheduleAppointment(
  actor: CancelActor,
  appointmentId: string,
  holdId: string,
  expectedCurrentSlot: { slotDate: string; slotStartTime: string }
) {
  await prisma.$transaction(async (tx) => {
    // Lock order shared by every slot mutation: the doctor's slot lock FIRST,
    // then rows. (Leave creation takes the doctor lock and then locks the
    // appointments it cancels; taking the row lock first here could deadlock.)
    // An appointment's doctor never changes, so it can be read before locking.
    const owner = await tx.appointment.findUnique({ where: { id: appointmentId }, select: { doctorProfileId: true } });
    if (!owner) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }
    await lockDoctorSlots(tx, owner.doctorProfileId);

    const locked: Array<{ id: string }> = await tx.$queryRawUnsafe(
      `SELECT "id" FROM "Appointment" WHERE "id"::text = $1 FOR UPDATE`,
      appointmentId
    );
    if (locked.length === 0) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }

    const appointment = await tx.appointment.findUnique({
      where: { id: appointmentId },
      include: {
        doctorProfile: { select: { userId: true, user: { select: { isActive: true, firstName: true, lastName: true } } } },
        patient: { select: { firstName: true, lastName: true } },
        visitNote: { select: { id: true } },
      },
    });
    if (!appointment || actor.role !== "PATIENT" || appointment.patientId !== actor.id) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }
    // Visit note first (it also marks the appointment COMPLETED): the more specific reason
    if (appointment.visitNote) {
      throw new AppError(409, "VISIT_NOTE_EXISTS", "Appointment cannot be rescheduled because a visit note already exists");
    }
    if (appointment.status !== "CONFIRMED") {
      throw new AppError(
        409,
        "INVALID_STATUS",
        `Only confirmed appointments can be rescheduled (current status: ${appointment.status})`
      );
    }

    const oldDateStr = appointment.slotDate.toISOString().split("T")[0];
    if (
      oldDateStr !== expectedCurrentSlot.slotDate ||
      appointment.slotStartTime !== expectedCurrentSlot.slotStartTime
    ) {
      throw new AppError(409, "APPOINTMENT_CHANGED", "Appointment has changed since it was loaded; please refresh");
    }

    // Validate the hold before consuming it
    type HoldRow = { id: string; doctorProfileId: string; slotDate: Date; slotStartTime: string; slotEndTime: string };
    const holds: HoldRow[] = await tx.$queryRawUnsafe(
      `SELECT "id", "doctorProfileId", "slotDate", "slotStartTime", "slotEndTime"
       FROM "SlotHold"
       WHERE "id"::text = $1 AND "patientId"::text = $2 AND "expiresAt" > NOW()`,
      holdId,
      actor.id
    );
    if (holds.length === 0) {
      throw new AppError(409, "HOLD_EXPIRED", "Hold expired or invalid. Please select a new slot.");
    }
    const target = holds[0];
    if (target.doctorProfileId !== appointment.doctorProfileId) {
      throw new AppError(409, "HOLD_DOCTOR_MISMATCH", "The held slot belongs to a different doctor");
    }
    const newDateStr = target.slotDate.toISOString().split("T")[0];
    if (newDateStr === oldDateStr && target.slotStartTime === appointment.slotStartTime) {
      throw new AppError(409, "SAME_SLOT", "The held slot is the appointment's current slot");
    }

    // Atomically consume the hold (id + patient + doctor + unexpired)
    const consumed: Array<{ id: string }> = await tx.$queryRawUnsafe(
      `DELETE FROM "SlotHold"
       WHERE "id"::text = $1
         AND "patientId"::text = $2
         AND "doctorProfileId"::text = $3
         AND "expiresAt" > NOW()
       RETURNING "id"`,
      holdId,
      actor.id,
      appointment.doctorProfileId
    );
    if (consumed.length === 0) {
      throw new AppError(409, "HOLD_EXPIRED", "Hold expired or invalid. Please select a new slot.");
    }

    // Revalidate doctor, working hours and leave for the new slot
    if (!appointment.doctorProfile.user.isActive) {
      throw new AppError(404, "DOCTOR_NOT_FOUND", "Doctor not found or inactive");
    }
    // The held slot must still be on the doctor's CURRENT slot grid: same
    // consultation duration, aligned to the working-hour windows, fully inside
    // working hours, and not on a leave date. Reuses the availability logic.
    const grid = await getGeneratedSlots(tx, appointment.doctorProfileId, target.slotDate);
    const onGrid = grid.some(
      (s) => s.startTime === target.slotStartTime && s.endTime === target.slotEndTime
    );
    if (!onGrid) {
      throw new AppError(
        409,
        "SLOT_UNAVAILABLE",
        "This slot is no longer available under the doctor's current schedule"
      );
    }
    // The new range must not overlap another CONFIRMED appointment or another
    // active hold. The appointment itself and its own (already consumed) hold
    // are excluded.
    const conflicts = await findSlotConflicts(tx, appointment.doctorProfileId, target.slotDate, target.slotStartTime, target.slotEndTime, {
      excludeAppointmentId: appointment.id,
      excludeHoldId: target.id,
    });
    if (conflicts.appointments.length > 0 || conflicts.holds.length > 0) {
      throw new AppError(409, "SLOT_ALREADY_BOOKED", "Appointment slot is no longer available");
    }

    // Update in place; the partial unique index guards against double-booking
    try {
      await tx.appointment.update({
        where: { id: appointmentId },
        data: {
          slotDate: target.slotDate,
          slotStartTime: target.slotStartTime,
          slotEndTime: target.slotEndTime,
        },
      });
    } catch (error: any) {
      if (error?.code === "P2002") {
        throw new AppError(409, "SLOT_ALREADY_BOOKED", "Appointment slot is no longer available");
      }
      throw error;
    }

    await tx.appointmentReschedule.create({
      data: {
        appointmentId,
        actorId: actor.id,
        oldSlotDate: appointment.slotDate,
        oldSlotStartTime: appointment.slotStartTime,
        oldSlotEndTime: appointment.slotEndTime,
        newSlotDate: target.slotDate,
        newSlotStartTime: target.slotStartTime,
        newSlotEndTime: target.slotEndTime,
      },
    });

    const emailCtx: AppointmentEmailContext = {
      appointmentId,
      slot: { date: target.slotDate, startTime: target.slotStartTime, endTime: target.slotEndTime },
      doctor: appointment.doctorProfile.user,
      patient: appointment.patient,
    };
    const previousSlot = { date: appointment.slotDate, startTime: appointment.slotStartTime, endTime: appointment.slotEndTime };
    const patientEmail = rescheduleEmail("PATIENT", emailCtx, previousSlot);
    const doctorEmail = rescheduleEmail("DOCTOR", emailCtx, previousSlot);
    await tx.notification.createMany({
      data: [
        {
          userId: appointment.patientId,
          type: "APPOINTMENT_RESCHEDULED",
          subject: patientEmail.subject,
          body: patientEmail.body,
          status: "PENDING",
          referenceId: appointmentId,
          referenceType: "appointment",
        },
        {
          userId: appointment.doctorProfile.userId,
          type: "APPOINTMENT_RESCHEDULED",
          subject: doctorEmail.subject,
          body: doctorEmail.body,
          status: "PENDING",
          referenceId: appointmentId,
          referenceType: "appointment",
        },
      ],
    });

    // An unsent reminder for the old slot must not go out (already-SENT reminders
    // stay as history). The new slot gets its own reminder from the job, only if
    // the 24-hour rule is met.
    await removeUnsentAppointmentReminders(tx, appointmentId);

    // Remote event exists: queue an update. Not yet created: stay PENDING (the
    // creation worker reads the appointment's current slot); touch the row so
    // an in-flight creation using the old slot is detected (updatedAt guard).
    await tx.calendarEvent.updateMany({
      where: {
        appointmentId,
        googleEventId: { not: null },
        syncStatus: { in: ["SYNCED", "PENDING_UPDATE"] },
      },
      data: { syncStatus: "PENDING_UPDATE", errorMessage: null, retryCount: 0 },
    });
    await tx.calendarEvent.updateMany({
      where: { appointmentId, googleEventId: null, syncStatus: "PENDING" },
      data: { errorMessage: null },
    });
  });

  return getAppointmentById(appointmentId);
}

/**
 * Delete expired slot holds. Safe to run repeatedly (idempotent).
 */
export async function cleanupExpiredHolds(): Promise<number> {
  const result = await prisma.slotHold.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });
  return result.count;
}

/**
 * Get appointments for a patient.
 */
export async function getPatientAppointments(patientId: string) {
  return prisma.appointment.findMany({
    where: { patientId },
    include: {
      doctorProfile: {
        include: {
          user: { select: { firstName: true, lastName: true } },
          specialisation: { select: { name: true } },
        },
      },
      symptomSubmission: true,
    },
    orderBy: { slotDate: "desc" },
  });
}

/**
 * Get appointments for a doctor.
 */
export async function getDoctorAppointments(doctorProfileId: string) {
  return prisma.appointment.findMany({
    where: { doctorProfileId },
    include: {
      patient: { select: { id: true, firstName: true, lastName: true, email: true } },
      symptomSubmission: true,
    },
    orderBy: { slotDate: "desc" },
  });
}

/**
 * Get a single appointment by ID.
 */
export async function getAppointmentById(appointmentId: string) {
  return prisma.appointment.findUnique({
    where: { id: appointmentId },
    include: {
      patient: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
      doctorProfile: {
        include: {
          user: { select: { id: true, firstName: true, lastName: true, email: true } },
          specialisation: true,
        },
      },
      symptomSubmission: true,
    },
  });
}

// ─── Utilities ──────────────────────────────────────────────────────────────

function parseDateForDb(dateStr: string): Date {
  const [year, month, day] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}
