import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";

export interface TimeSlot {
  startTime: string; // "09:00"
  endTime: string; // "09:30"
}

/**
 * Day-of-week mapping from JS Date.getDay() to our DayOfWeek enum.
 * Date.getDay(): 0=Sunday, 1=Monday, ..., 6=Saturday
 */
const DAY_MAP: Record<number, string> = {
  0: "SUNDAY",
  1: "MONDAY",
  2: "TUESDAY",
  3: "WEDNESDAY",
  4: "THURSDAY",
  5: "FRIDAY",
  6: "SATURDAY",
};

/**
 * Parse a date string "YYYY-MM-DD" into a Date object at midnight UTC.
 * We use UTC to avoid timezone shifts when storing @db.Date values.
 */
function parseDateString(dateStr: string): Date {
  const [year, month, day] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

/**
 * Convert "HH:mm" to total minutes since midnight for comparison.
 */
function timeToMinutes(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

/**
 * Convert total minutes since midnight back to "HH:mm".
 */
function minutesToTime(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h.toString().padStart(2, "0")}:${m.toString().padStart(2, "0")}`;
}

/**
 * Generate all possible time slots from a working-hour window
 * given a consultation duration in minutes.
 */
function generateSlots(
  startTime: string,
  endTime: string,
  durationMin: number
): TimeSlot[] {
  const startMinutes = timeToMinutes(startTime);
  const endMinutes = timeToMinutes(endTime);
  const slots: TimeSlot[] = [];

  let current = startMinutes;
  while (current + durationMin <= endMinutes) {
    slots.push({
      startTime: minutesToTime(current),
      endTime: minutesToTime(current + durationMin),
    });
    current += durationMin;
  }

  return slots;
}

/**
 * The doctor's full slot grid for a date, before bookings and holds are
 * subtracted. Uses the doctor's CURRENT consultation duration and working
 * hours, and returns [] on leave. Accepts a transaction client so callers
 * (rescheduling) can validate inside their own transaction.
 *
 * @param date Date at midnight UTC
 */
export async function getGeneratedSlots(
  db: Prisma.TransactionClient,
  doctorProfileId: string,
  date: Date
): Promise<TimeSlot[]> {
  const dayOfWeek = DAY_MAP[date.getUTCDay()];

  // 1. Get doctor profile for consultation duration
  const profile = await db.doctorProfile.findUnique({
    where: { id: doctorProfileId },
    select: { consultationDurationMin: true },
  });
  if (!profile) return [];

  // 2. Get working hours for this day
  const workingHour = await db.doctorWorkingHour.findFirst({
    where: { doctorProfileId, dayOfWeek: dayOfWeek as any, isActive: true },
  });
  if (!workingHour) return [];

  // 3. Check for leave
  const leave = await db.doctorLeave.findFirst({
    where: { doctorProfileId, startDate: { lte: date }, endDate: { gte: date } },
  });
  if (leave) return [];

  // 4. Generate all possible slots
  return generateSlots(workingHour.startTime, workingHour.endTime, profile.consultationDurationMin);
}

// ─── Overlap detection ──────────────────────────────────────────────────────
// Appointments and holds occupy a time RANGE [start, end). Two ranges conflict
// when they overlap: existingStart < candidateEnd AND existingEnd > candidateStart.
// Back-to-back ranges (09:00–09:30 then 09:30–10:00) do not overlap. Matching
// start times alone is not enough once the consultation duration can change.

/** True when [aStart, aEnd) and [bStart, bEnd) overlap ("HH:mm" strings). */
export function rangesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return timeToMinutes(aStart) < timeToMinutes(bEnd) && timeToMinutes(aEnd) > timeToMinutes(bStart);
}

export interface BusyRange {
  id: string;
  slotStartTime: string;
  slotEndTime: string;
}

/** Candidate slots that overlap none of the busy ranges. */
export function excludeOverlapping(slots: TimeSlot[], busy: BusyRange[]): TimeSlot[] {
  return slots.filter((s) => !busy.some((b) => rangesOverlap(b.slotStartTime, b.slotEndTime, s.startTime, s.endTime)));
}

export interface SlotConflicts {
  appointments: BusyRange[];
  holds: BusyRange[];
}

/**
 * CONFIRMED appointments and ACTIVE (unexpired) holds of a doctor on a date
 * whose range overlaps [startTime, endTime). Expired holds never count.
 * `excludeAppointmentId` / `excludeHoldId` leave out the caller's own rows.
 */
export async function findSlotConflicts(
  db: Prisma.TransactionClient,
  doctorProfileId: string,
  slotDate: Date,
  startTime: string,
  endTime: string,
  options: { excludeAppointmentId?: string; excludeHoldId?: string } = {}
): Promise<SlotConflicts> {
  const [appointments, holds] = await Promise.all([
    db.appointment.findMany({
      where: {
        doctorProfileId,
        slotDate,
        status: "CONFIRMED",
        ...(options.excludeAppointmentId ? { id: { not: options.excludeAppointmentId } } : {}),
      },
      select: { id: true, slotStartTime: true, slotEndTime: true },
    }),
    db.slotHold.findMany({
      where: {
        doctorProfileId,
        slotDate,
        expiresAt: { gt: new Date() },
        ...(options.excludeHoldId ? { id: { not: options.excludeHoldId } } : {}),
      },
      select: { id: true, slotStartTime: true, slotEndTime: true },
    }),
  ]);
  const hit = (r: BusyRange) => rangesOverlap(r.slotStartTime, r.slotEndTime, startTime, endTime);
  return { appointments: appointments.filter(hit), holds: holds.filter(hit) };
}

/**
 * Serialise slot mutations for one doctor: a transaction-scoped PostgreSQL
 * advisory lock (released automatically at COMMIT/ROLLBACK). Hold creation,
 * confirmation and rescheduling all take it before their conflict check, so
 * two overlapping requests for the same doctor cannot both pass the check.
 * No schema change is needed. The first key namespaces CareSync slot locks.
 */
const SLOT_LOCK_NAMESPACE = 72_410_001;
export async function lockDoctorSlots(tx: Prisma.TransactionClient, doctorProfileId: string): Promise<void> {
  await tx.$queryRawUnsafe(
    `SELECT 1 AS locked FROM pg_advisory_xact_lock($1::int, hashtext($2))`,
    SLOT_LOCK_NAMESPACE,
    doctorProfileId
  );
}

/**
 * Get available slots for a doctor on a given date.
 *
 * Algorithm:
 * 1. The doctor's slot grid for the date (current duration, working hours, leave).
 * 2. Remove every slot whose time RANGE overlaps a CONFIRMED appointment.
 * 3. Remove every slot whose time range overlaps an active (unexpired) hold.
 *
 * Timezone assumption: Dates are stored as @db.Date (date only, no time).
 * Slot times are stored as HH:mm strings. No timezone conversion is performed.
 */
export async function getAvailableSlots(
  doctorProfileId: string,
  dateStr: string
): Promise<TimeSlot[]> {
  const date = parseDateString(dateStr);
  const allSlots = await getGeneratedSlots(prisma, doctorProfileId, date);
  if (allSlots.length === 0) return [];

  const [confirmedAppointments, activeHolds] = await Promise.all([
    prisma.appointment.findMany({
      where: { doctorProfileId, slotDate: date, status: "CONFIRMED" },
      select: { id: true, slotStartTime: true, slotEndTime: true },
    }),
    prisma.slotHold.findMany({
      where: { doctorProfileId, slotDate: date, expiresAt: { gt: new Date() } },
      select: { id: true, slotStartTime: true, slotEndTime: true },
    }),
  ]);

  return excludeOverlapping(allSlots, [...confirmedAppointments, ...activeHolds]);
}