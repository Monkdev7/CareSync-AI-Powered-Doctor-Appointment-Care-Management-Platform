import { prisma } from "../db.js";
import { AppError } from "../appointments/appointment.service.js";
import type { CreateVisitNoteInput, CreatePrescriptionInput } from "./visit.schemas.js";

function parseDate(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/**
 * Create a visit note.
 *
 * Takes the same appointment row lock (SELECT ... FOR UPDATE) as
 * cancelAppointment, so the two operations serialize:
 * - cancellation commits first -> status is CANCELLED here -> 409
 * - note commits first -> cancellation sees the note -> 409 VISIT_NOTE_EXISTS
 *
 * The note and the appointment's CONFIRMED -> COMPLETED change commit together.
 */
export async function createVisitNote(appointmentId: string, input: CreateVisitNoteInput) {
  return prisma.$transaction(async (tx) => {
    const locked: Array<{ status: string }> = await tx.$queryRawUnsafe(
      `SELECT "status"::text AS "status" FROM "Appointment" WHERE "id"::text = $1 FOR UPDATE`,
      appointmentId
    );
    if (locked.length === 0) {
      throw new AppError(404, "NOT_FOUND", "Appointment not found");
    }
    if (locked[0].status === "CANCELLED") {
      throw new AppError(409, "APPOINTMENT_CANCELLED", "Cannot add a visit note to a cancelled appointment");
    }
    const existing = await tx.visitNote.findUnique({ where: { appointmentId }, select: { id: true } });
    if (existing) {
      throw new AppError(409, "DUPLICATE", "Visit note already exists for this appointment");
    }
    const note = await tx.visitNote.create({
      data: {
        appointmentId,
        doctorNotes: input.doctorNotes,
        diagnosis: input.diagnosis || null,
        followUpDate: input.followUpDate ? parseDate(input.followUpDate) : null,
      },
      include: { prescriptions: { include: { medications: true } } },
    });
    // The visit happened: a confirmed appointment becomes COMPLETED in the same
    // transaction, so a failed note never leaves the status changed (and vice versa).
    // Other statuses (NO_SHOW, ...) are left as they are.
    await tx.appointment.updateMany({
      where: { id: appointmentId, status: "CONFIRMED" },
      data: { status: "COMPLETED" },
    });
    return note;
  });
}

export async function getVisitNote(appointmentId: string) {
  return prisma.visitNote.findUnique({
    where: { appointmentId },
    include: {
      prescriptions: { include: { medications: true } },
      postVisitSummary: true,
    },
  });
}

export async function createPrescription(visitNoteId: string, input: CreatePrescriptionInput) {
  return prisma.prescription.create({
    data: {
      visitNoteId,
      instructions: input.instructions || null,
      medications: {
        create: input.medications.map((m) => ({
          name: m.name,
          dosage: m.dosage,
          frequency: m.frequency,
          duration: m.duration,
          instructions: m.instructions || null,
          startDate: parseDate(m.startDate),
          endDate: parseDate(m.endDate),
          isActive: true,
        })),
      },
    },
    include: { medications: true },
  });
}
