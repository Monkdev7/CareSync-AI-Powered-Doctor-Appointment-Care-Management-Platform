import { prisma } from "../db.js";
import type { CreateLeaveInput } from "./leave.schemas.js";
import { doctorLeaveCancellationEmail } from "../notifications/notification.templates.js";
import { lockDoctorSlots } from "../availability/availability.service.js";

function parseDate(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export async function createLeave(input: CreateLeaveInput, adminUserId: string) {
  const startDate = parseDate(input.startDate);
  const endDate = parseDate(input.endDate);

  // One transaction under the doctor's shared slot lock (the same lock taken by
  // hold creation, confirmation and rescheduling): the overlap check, the leave
  // row, the cancellations, notifications, hold removal and calendar bookkeeping
  // commit together, and no booking for this doctor can interleave with them.
  return prisma.$transaction(async (tx) => {
    await lockDoctorSlots(tx, input.doctorProfileId);

    // Check doctor exists
    const doctor = await tx.doctorProfile.findUnique({ where: { id: input.doctorProfileId }, select: { id: true } });
    if (!doctor) return null;

    // Check overlapping leave (inside the lock, so two overlapping requests
    // cannot both pass)
    const overlap = await tx.doctorLeave.findFirst({
      where: {
        doctorProfileId: input.doctorProfileId,
        startDate: { lte: endDate },
        endDate: { gte: startDate },
      },
      select: { id: true },
    });
    if (overlap) {
      throw new LeaveConflictError("Overlapping leave period exists");
    }

    const leave = await tx.doctorLeave.create({
      data: {
        doctorProfileId: input.doctorProfileId,
        startDate,
        endDate,
        reason: input.reason || null,
        createdBy: adminUserId,
      },
    });

    // Lock the affected CONFIRMED appointments (a concurrent patient or doctor
    // cancel holds the same row lock). Rows cancelled meanwhile no longer match
    // and are skipped, so they are never re-cancelled or notified twice.
    const lockedIds: Array<{ id: string }> = await tx.$queryRawUnsafe(
      `SELECT "id" FROM "Appointment"
       WHERE "doctorProfileId"::text = $1
         AND "slotDate" >= $2::date AND "slotDate" <= $3::date
         AND "status" = 'CONFIRMED'
       FOR UPDATE`,
      input.doctorProfileId,
      input.startDate,
      input.endDate
    );
    const affected = lockedIds.length
      ? await tx.appointment.findMany({
          where: { id: { in: lockedIds.map((r) => r.id) }, status: "CONFIRMED" },
          include: { patient: { select: { firstName: true, lastName: true } } },
        })
      : [];
    const doctorNames = affected.length > 0
      ? await tx.doctorProfile.findUnique({
          where: { id: input.doctorProfileId },
          select: { user: { select: { firstName: true, lastName: true } } },
        })
      : null;

    if (affected.length > 0) {
      // Cancel affected appointments
      await tx.appointment.updateMany({
        where: { id: { in: affected.map((a) => a.id) }, status: "CONFIRMED" },
        data: { status: "CANCELLED", cancellationReason: `Doctor leave: ${leave.id}` },
      });

      // Create notifications for affected patients
      await tx.notification.createMany({
        data: affected.map((a) => {
          const email = doctorLeaveCancellationEmail({
            appointmentId: a.id,
            slot: { date: a.slotDate, startTime: a.slotStartTime, endTime: a.slotEndTime },
            doctor: doctorNames?.user,
            patient: a.patient,
          });
          return {
            userId: a.patientId,
            type: "DOCTOR_LEAVE" as const,
            subject: email.subject,
            body: email.body,
            status: "PENDING" as const,
            referenceId: a.id,
            referenceType: "appointment",
          };
        }),
      });

      // Queue remote calendar cleanup for the cancelled appointments (same states as a
      // normal cancellation): events with a remote id are deleted by the sync worker,
      // events that never reached Google are simply closed.
      const affectedIds = affected.map((a) => a.id);
      await tx.calendarEvent.updateMany({
        where: {
          appointmentId: { in: affectedIds },
          googleEventId: { not: null },
          syncStatus: { in: ["PENDING", "SYNCED", "FAILED", "PENDING_UPDATE"] },
        },
        data: { syncStatus: "PENDING_DELETE", errorMessage: null, retryCount: 0 },
      });
      await tx.calendarEvent.updateMany({
        where: {
          appointmentId: { in: affectedIds },
          googleEventId: null,
          syncStatus: { in: ["PENDING", "SYNCED", "FAILED", "PENDING_UPDATE"] },
        },
        data: { syncStatus: "DELETED", errorMessage: null },
      });
    }

    // Release every slot hold for the leave period, whether or not any
    // appointment was affected: a hold inside the leave can never be confirmed.
    await tx.slotHold.deleteMany({
      where: {
        doctorProfileId: input.doctorProfileId,
        slotDate: { gte: startDate, lte: endDate },
      },
    });

    return leave;
  });
}

export async function getLeavesByDoctor(doctorProfileId: string) {
  return prisma.doctorLeave.findMany({
    where: { doctorProfileId },
    orderBy: { startDate: "desc" },
  });
}

export class LeaveConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeaveConflictError";
  }
}
