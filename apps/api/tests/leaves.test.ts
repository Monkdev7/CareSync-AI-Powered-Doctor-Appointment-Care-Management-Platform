/**
 * Milestone 7 Tests: Doctor Leave Management
 * Run: pnpm --filter @healthcare/api test:leaves
 */
import Fastify, { type FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { authRoutes } from "../src/auth/auth.routes.js";
import { userRoutes } from "../src/users/user.routes.js";
import { specialisationRoutes } from "../src/specialisations/specialisation.routes.js";
import { doctorRoutes } from "../src/doctors/doctor.routes.js";
import { appointmentRoutes } from "../src/appointments/appointment.routes.js";
import { leaveRoutes } from "../src/leaves/leave.routes.js";
import { hashPassword } from "../src/auth/password.js";
import { createLeave, LeaveConflictError } from "../src/leaves/leave.service.js";
import { AppError, confirmAppointment, createSlotHold } from "../src/appointments/appointment.service.js";
import { lockDoctorSlots } from "../src/availability/availability.service.js";
import { isQueuedAppointmentReminderValid } from "../src/notifications/appointment-reminder.shared.js";

const prisma = new PrismaClient();
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.JWT_SECRET = "dev-only-secret-change-in-production-min16chars";
process.env.JWT_EXPIRES_IN = "1h";
process.env.NODE_ENV = "test";
process.env.LLM_PROVIDER = "mock";
process.env.SLOT_HOLD_DURATION_MINUTES = "5";

let app: FastifyInstance;
let adminToken: string;
let patientToken: string;
let doctorProfileId: string;

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const P = "m7t_";
function futureMonday(): string {
  const now = new Date(); const d = now.getDay(); let u = 1 - d; if (u <= 0) u += 7;
  const t = new Date(now); t.setDate(now.getDate() + u); return t.toISOString().split("T")[0];
}
function addDays(dateStr: string, days: number): string {
  const dt = new Date(dateStr); dt.setDate(dt.getDate() + days); return dt.toISOString().split("T")[0];
}

async function cleanup() {
  // Scoped to this suite's own users and doctor only (P prefix); never touches other data.
  const own = { patient: { email: { startsWith: P } } };
  await prisma.doctorLeave.deleteMany({ where: { doctorProfile: { user: { email: { startsWith: P } } } } });
  await prisma.notification.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.appointmentReminder.deleteMany({ where: { appointment: own } });
  await prisma.calendarEvent.deleteMany({ where: { appointment: own } });
  await prisma.preVisitSummary.deleteMany({ where: { appointment: own } });
  await prisma.symptomSubmission.deleteMany({ where: { patient: { email: { startsWith: P } } } });
  await prisma.appointment.deleteMany({ where: own });
  // SlotHold has no relations: scope by this suite's user and doctor-profile ids
  const userIds = (await prisma.user.findMany({ where: { email: { startsWith: P } }, select: { id: true } })).map((u) => u.id);
  const profileIds = (await prisma.doctorProfile.findMany({ where: { userId: { in: userIds } }, select: { id: true } })).map((d) => d.id);
  await prisma.slotHold.deleteMany({ where: { OR: [{ patientId: { in: userIds } }, { doctorProfileId: { in: profileIds } }] } });
  await prisma.doctorWorkingHour.deleteMany({ where: { doctorProfile: { user: { email: { startsWith: P } } } } });
  await prisma.doctorProfile.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
  await prisma.specialisation.deleteMany({ where: { name: { startsWith: P } } });
}async function setup() {
  await cleanup();
  const hash = await hashPassword("ValidPass123");
  const spec = await prisma.specialisation.create({ data: { name: `${P}Cardio` } });
  await prisma.user.create({ data: { email: `${P}admin@t.dev`, passwordHash: hash, firstName: "A", lastName: "A", role: "ADMIN" } });
  const dUser = await prisma.user.create({ data: { email: `${P}doc@t.dev`, passwordHash: hash, firstName: "D", lastName: "D", role: "DOCTOR" } });
  const prof = await prisma.doctorProfile.create({ data: { userId: dUser.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } });
  doctorProfileId = prof.id;
  await prisma.doctorWorkingHour.create({ data: { doctorProfileId, dayOfWeek: "MONDAY", startTime: "09:00", endTime: "12:00", isActive: true } });
  await prisma.user.create({ data: { email: `${P}pat@t.dev`, passwordHash: hash, firstName: "P", lastName: "P", role: "PATIENT" } });
  await prisma.user.create({ data: { email: `${P}pat2@t.dev`, passwordHash: hash, firstName: "Q", lastName: "Two", role: "PATIENT" } });
  await prisma.user.create({ data: { email: `${P}pat3@t.dev`, passwordHash: hash, firstName: "R", lastName: "Three", role: "PATIENT" } });

  app = Fastify({ logger: false });
  await app.register(authRoutes); await app.register(userRoutes); await app.register(specialisationRoutes);
  await app.register(doctorRoutes); await app.register(appointmentRoutes); await app.register(leaveRoutes);
  await app.ready();

  adminToken = (JSON.parse((await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: `${P}admin@t.dev`, password: "ValidPass123" } })).body)).data.token;
  patientToken = (JSON.parse((await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: `${P}pat@t.dev`, password: "ValidPass123" } })).body)).data.token;
}

async function runTests() {
  console.log("\n🧪 DOCTOR LEAVE MANAGEMENT");

  const monday = futureMonday();
  const tuesday = addDays(monday, 1);

  // 1. Admin can create leave
  const r1 = await app.inject({ method: "POST", url: `/api/doctors/${doctorProfileId}/leave`, headers: { authorization: `Bearer ${adminToken}` }, payload: { startDate: monday, endDate: tuesday, reason: "Personal" } });
  assert(r1.statusCode === 201, "1. Admin can create leave");
  const leave = JSON.parse(r1.body).data;
  assert(leave.reason === "Personal", "1b. Reason stored");

  // 2. Non-admin cannot create leave
  const r2 = await app.inject({ method: "POST", url: `/api/doctors/${doctorProfileId}/leave`, headers: { authorization: `Bearer ${patientToken}` }, payload: { startDate: addDays(monday, 7), endDate: addDays(monday, 8) } });
  assert(r2.statusCode === 403, "2. Non-admin cannot create leave");

  // 3. Invalid leave input rejected (end before start)
  const r3 = await app.inject({ method: "POST", url: `/api/doctors/${doctorProfileId}/leave`, headers: { authorization: `Bearer ${adminToken}` }, payload: { startDate: tuesday, endDate: monday } });
  assert(r3.statusCode === 400, "3. Invalid leave (end before start) rejected");

  // 4. Overlapping leave rejected
  const r4 = await app.inject({ method: "POST", url: `/api/doctors/${doctorProfileId}/leave`, headers: { authorization: `Bearer ${adminToken}` }, payload: { startDate: monday, endDate: monday } });
  assert(r4.statusCode === 409, "4. Overlapping leave rejected");

  // 5. Leave stored correctly (list)
  const r5 = await app.inject({ method: "GET", url: `/api/doctors/${doctorProfileId}/leave`, headers: { authorization: `Bearer ${adminToken}` } });
  assert(r5.statusCode === 200, "5. Leave list returns 200");
  const leaves = JSON.parse(r5.body).data;
  assert(leaves.length >= 1, "5b. Leave is stored");

  // 6. Availability returns no slots during leave
  const r6 = await app.inject({ method: "GET", url: `/api/doctors/${doctorProfileId}/availability?date=${monday}`, headers: { authorization: `Bearer ${patientToken}` } });
  const avail6 = JSON.parse(r6.body).data;
  assert(avail6.slots.length === 0, "6. Availability returns no slots during leave");

  // 7. Availability works outside leave period
  const nextMonday = addDays(monday, 14);
  const r7 = await app.inject({ method: "GET", url: `/api/doctors/${doctorProfileId}/availability?date=${nextMonday}`, headers: { authorization: `Bearer ${patientToken}` } });
  const avail7 = JSON.parse(r7.body).data;
  assert(avail7.slots.length === 6, "7. Availability works outside leave period (6 slots)");

  // 8. Invalid doctor returns 404
  const r8 = await app.inject({ method: "POST", url: `/api/doctors/00000000-0000-0000-0000-000000000099/leave`, headers: { authorization: `Bearer ${adminToken}` }, payload: { startDate: "2099-01-01", endDate: "2099-01-02" } });
  assert(r8.statusCode === 404, "8. Invalid doctor returns 404");

  await leaveConflictTests(monday);
}

// ─── Leave conflict handling and concurrency ─────────────────────────────────
const utc = (d: string) => new Date(`${d}T00:00:00Z`);
const userId = async (local: string) => (await prisma.user.findUniqueOrThrow({ where: { email: `${P}${local}@t.dev` } })).id;
const confirmed = (patientId: string, date: string, start: string, end: string, status: "CONFIRMED" | "CANCELLED" = "CONFIRMED") =>
  prisma.appointment.create({ data: { patientId, doctorProfileId, slotDate: utc(date), slotStartTime: start, slotEndTime: end, status, ...(status === "CANCELLED" ? { cancellationReason: "Patient cancelled" } : {}) } });
const rawHold = (patientId: string, date: string, start: string, end: string) =>
  prisma.slotHold.create({ data: { patientId, doctorProfileId, slotDate: utc(date), slotStartTime: start, slotEndTime: end, expiresAt: new Date(Date.now() + 5 * 60_000) } });
const leaveNotifs = (apptId: string) => prisma.notification.findMany({ where: { type: "DOCTOR_LEAVE", referenceType: "appointment", referenceId: apptId } });
async function errCode(p: Promise<unknown>): Promise<string> {
  try { await p; return "OK"; } catch (e: any) { return e instanceof AppError ? e.code : e instanceof LeaveConflictError ? "LEAVE_CONFLICT" : e?.code ?? String(e?.message ?? e); }
}
/** Deterministic: wait until a transaction is actually blocked on the shared doctor slot lock (pg_locks), bounded. */
async function waitForBlockedSlotLock(): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    const rows: Array<{ n: number }> = await prisma.$queryRawUnsafe(
      `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = 72410001`
    );
    if (rows[0].n > 0) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}
/** A transaction that holds the doctor's slot lock until released, optionally writing first. */
function holdSlotLock(write: (tx: any) => Promise<unknown>) {
  let release = () => {};
  let ready = () => {};
  const locked = new Promise<void>((r) => { ready = r; });
  const done = prisma.$transaction(async (tx) => {
    await lockDoctorSlots(tx, doctorProfileId);
    await write(tx);
    ready();
    await new Promise<void>((r) => { release = r; });
  }, { timeout: 20_000 });
  return { locked, done, release: () => release() };
}

async function leaveConflictTests(monday: string) {
  const adminId = await userId("admin");
  const p1 = await userId("pat"), p2 = await userId("pat2"), p3 = await userId("pat3");
  const doctorUserId = (await prisma.doctorProfile.findUniqueOrThrow({ where: { id: doctorProfileId } })).userId;
  const L1 = addDays(monday, 28), OUT = addDays(monday, 35), L2 = addDays(monday, 42), L3 = addDays(monday, 49), L4 = addDays(monday, 56), L5 = addDays(monday, 63), L6 = addDays(monday, 70);

  console.log("\n🧪 LEAVE CANCELS AFFECTED BOOKINGS");
  const a1 = await confirmed(p1, L1, "09:00", "09:30");
  const a2 = await confirmed(p2, L1, "10:00", "10:30");
  const a3 = await confirmed(p1, L1, "11:00", "11:30", "CANCELLED");
  const a4 = await confirmed(p1, OUT, "09:00", "09:30");
  const evSynced = await prisma.calendarEvent.create({ data: { appointmentId: a1.id, userId: p1, syncStatus: "SYNCED", googleEventId: "gcal-leave-test" } });
  const evPending = await prisma.calendarEvent.create({ data: { appointmentId: a1.id, userId: doctorUserId, syncStatus: "PENDING" } });
  const evOut = await prisma.calendarEvent.create({ data: { appointmentId: a4.id, userId: p1, syncStatus: "SYNCED", googleEventId: "gcal-out-test" } });
  const holdIn = await rawHold(p3, L1, "09:30", "10:00");
  const holdOut = await rawHold(p3, OUT, "10:00", "10:30");
  const reminderNotif = await prisma.notification.create({ data: { userId: p1, type: "APPOINTMENT_REMINDER", subject: "r", body: "r", status: "PENDING", referenceType: "appointment_reminder" } });
  const reminder = await prisma.appointmentReminder.create({ data: { appointmentId: a1.id, userId: p1, slotDate: utc(L1), slotStartTime: "09:00", notificationId: reminderNotif.id } });
  assert(await isQueuedAppointmentReminderValid(reminder.id), "9. (setup) the queued reminder is valid before the leave");

  const rLeave = await app.inject({ method: "POST", url: `/api/doctors/${doctorProfileId}/leave`, headers: { authorization: `Bearer ${adminToken}` }, payload: { startDate: L1, endDate: L1, reason: "Conference" } });
  assert(rLeave.statusCode === 201, "10. Leave over existing bookings is created (201)");
  const leaveId = JSON.parse(rLeave.body).data.id;
  const [b1, b2, b3, b4] = await Promise.all([a1, a2, a3, a4].map((a) => prisma.appointment.findUniqueOrThrow({ where: { id: a.id } })));
  assert(b1.status === "CANCELLED" && b2.status === "CANCELLED" && b1.cancellationReason === `Doctor leave: ${leaveId}`, "11. Confirmed appointments inside the leave are cancelled with the leave reference");
  assert(b3.status === "CANCELLED" && b3.cancellationReason === "Patient cancelled", "11b. An already-cancelled appointment is left as it was");
  assert(b4.status === "CONFIRMED", "12. An appointment outside the leave is unchanged");
  const [n1, n2, n3, n4] = await Promise.all([a1, a2, a3, a4].map((a) => leaveNotifs(a.id)));
  assert(n1.length === 1 && n1[0].userId === p1 && n2.length === 1 && n2[0].userId === p2, "13. Each affected patient gets exactly one DOCTOR_LEAVE notification");
  assert(n1[0].status === "PENDING" && n1[0].subject.includes("doctor on leave"), "13b. The notification is queued (PENDING) with the leave subject");
  assert(n3.length === 0 && n4.length === 0, "13c. No notification for the already-cancelled or the unaffected appointment");
  assert((await prisma.notification.count({ where: { type: "DOCTOR_LEAVE", userId: doctorUserId } })) === 0, "13d. The doctor is not sent a leave notification (patients only)");
  assert((await prisma.slotHold.findUnique({ where: { id: holdIn.id } })) === null && (await prisma.slotHold.findUnique({ where: { id: holdOut.id } })) !== null, "14. Holds inside the leave are removed; holds outside are kept");
  const [e1, e2, e3] = await Promise.all([evSynced, evPending, evOut].map((e) => prisma.calendarEvent.findUniqueOrThrow({ where: { id: e.id } })));
  assert(e1.syncStatus === "PENDING_DELETE" && e1.googleEventId === "gcal-leave-test" && e1.retryCount === 0, "15. A synced Google event is queued for deletion (PENDING_DELETE)");
  assert(e2.syncStatus === "DELETED" && e2.googleEventId === null, "15b. An event that never reached Google is closed (DELETED)");
  assert(e3.syncStatus === "SYNCED", "15c. Events outside the leave are untouched");
  assert(!(await isQueuedAppointmentReminderValid(reminder.id)), "16. The queued reminder of a cancelled appointment is no longer deliverable");

  console.log("\n🧪 HOLDS ON LEAVE DAYS WITHOUT BOOKINGS");
  const holdOnly = await rawHold(p3, L2, "09:00", "09:30");
  assert((await errCode(createLeave({ doctorProfileId, startDate: L2, endDate: L2 }, adminId))) === "OK", "17. Leave on a day with only a hold is created");
  assert((await prisma.slotHold.findUnique({ where: { id: holdOnly.id } })) === null, "17b. That hold is removed too");
  assert((await errCode(confirmAppointment(p3, { holdId: holdOnly.id, symptoms: "leave test" }))) === "HOLD_EXPIRED", "17c. Confirming the removed hold fails safely (409 HOLD_EXPIRED)");
  assert((await prisma.appointment.count({ where: { doctorProfileId, slotDate: utc(L2) } })) === 0, "17d. No appointment was created on the leave day");

  console.log("\n🧪 OVERLAPPING LEAVE");
  const rOverlap = await app.inject({ method: "POST", url: `/api/doctors/${doctorProfileId}/leave`, headers: { authorization: `Bearer ${adminToken}` }, payload: { startDate: addDays(L1, -1), endDate: addDays(L1, 1) } });
  assert(rOverlap.statusCode === 409 && JSON.parse(rOverlap.body).error.code === "CONFLICT", "18. A range containing an existing leave is rejected (409 CONFLICT)");
  const a5 = await confirmed(p1, L3, "09:00", "09:30");
  const results = await Promise.all([
    errCode(createLeave({ doctorProfileId, startDate: L3, endDate: L3 }, adminId)),
    errCode(createLeave({ doctorProfileId, startDate: addDays(L3, -2), endDate: L3 }, adminId)),
    errCode(createLeave({ doctorProfileId, startDate: L3, endDate: addDays(L3, 2) }, adminId)),
  ]);
  assert(results.filter((r) => r === "OK").length === 1 && results.filter((r) => r === "LEAVE_CONFLICT").length === 2, "19. Three concurrent overlapping leave requests: exactly one succeeds, two get the overlap conflict");
  assert((await prisma.doctorLeave.count({ where: { doctorProfileId, startDate: { lte: utc(addDays(L3, 2)) }, endDate: { gte: utc(addDays(L3, -2)) } } })) === 1, "19b. Only one leave row exists for that period");
  assert((await leaveNotifs(a5.id)).length === 1, "19c. The affected patient is notified exactly once");

  console.log("\n🧪 BOOKING VERSUS LEAVE");
  // Booking holds the lock first: leave must wait, then cancel what the booking created.
  let racedAppt = "";
  const booking = holdSlotLock(async (tx) => {
    racedAppt = (await tx.appointment.create({ data: { patientId: p2, doctorProfileId, slotDate: utc(L4), slotStartTime: "09:00", slotEndTime: "09:30", status: "CONFIRMED" } })).id;
  });
  await booking.locked;
  const leaveAfterBooking = errCode(createLeave({ doctorProfileId, startDate: L4, endDate: L4 }, adminId));
  assert(await waitForBlockedSlotLock(), "20. Leave creation waits on the doctor's slot lock while a booking holds it (seen in pg_locks)");
  booking.release();
  await booking.done;
  assert((await leaveAfterBooking) === "OK", "20b. Leave proceeds after the booking commits");
  const raced = await prisma.appointment.findUniqueOrThrow({ where: { id: racedAppt } });
  assert(raced.status === "CANCELLED" && (await leaveNotifs(racedAppt)).length === 1, "20c. The booking that committed first is cancelled and its patient notified");

  // Leave holds the lock first: a hold request must wait, then be refused.
  const leaving = holdSlotLock(async (tx) => {
    await tx.doctorLeave.create({ data: { doctorProfileId, startDate: utc(L5), endDate: utc(L5), createdBy: adminId } });
  });
  await leaving.locked;
  const holdDuringLeave = errCode(createSlotHold(p3, { doctorProfileId, slotDate: L5, slotStartTime: "10:00", slotEndTime: "10:30" }));
  assert(await waitForBlockedSlotLock(), "21. A hold request waits while leave creation holds the lock");
  leaving.release();
  await leaving.done;
  assert((await holdDuringLeave) === "SLOT_UNAVAILABLE", "21b. After the leave commits, the hold is refused (the day has no slots)");

  // A hold made before the leave cannot be confirmed afterwards.
  const earlyHold = await createSlotHold(p3, { doctorProfileId, slotDate: L6, slotStartTime: "11:00", slotEndTime: "11:30" });
  assert((await errCode(createLeave({ doctorProfileId, startDate: L6, endDate: L6 }, adminId))) === "OK", "22. Leave is created after a patient already holds a slot that day");
  assert((await errCode(confirmAppointment(p3, { holdId: earlyHold.id, symptoms: "leave test" }))) === "HOLD_EXPIRED", "22b. Confirming that hold fails safely (409 HOLD_EXPIRED)");
  // Defensive: even a hold that somehow survives on a leave day is not confirmed.
  const stray = await rawHold(p3, L6, "09:00", "09:30");
  assert((await errCode(confirmAppointment(p3, { holdId: stray.id, symptoms: "leave test" }))) === "SLOT_UNAVAILABLE", "22c. A hold on a leave day is never confirmed");
  for (const d of [L1, L2, L3, L4, L5, L6]) {
    const left = await prisma.appointment.count({ where: { doctorProfileId, slotDate: utc(d), status: "CONFIRMED" } });
    if (left !== 0) { assert(false, `23. No CONFIRMED appointment remains on leave day ${d}`); return; }
  }
  assert(true, "23. No CONFIRMED appointment remains on any leave day");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Milestone 7: Doctor Leave Management Tests");
  console.log("═══════════════════════════════════════════════════════════");
  try { await setup(); await runTests(); } catch (e) { console.error("\n💥", e); failed++; } finally {
    await cleanup(); await app.close(); await prisma.$disconnect();
  }
  console.log(`\n═══════════════════════════════════════════════════════════`);
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length) failures.forEach((f) => console.log(`    - ${f}`));
  console.log("═══════════════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}
run();
