/**
 * Calendar update for appointments completed before the update worker ran (regression).
 *
 * Flow (real services, synthetic rows): a CONFIRMED appointment with SYNCED calendar
 * events is rescheduled (events become PENDING_UPDATE), then the doctor saves the
 * visit note (appointment becomes COMPLETED), and only then the update worker runs.
 * The update must still push the new time to the existing remote event.
 *
 * Uses a recording fake provider through the existing static resolver: no Google
 * call, no network, no email (notifications are only queued rows and removed).
 *
 * Run: pnpm --filter @healthcare/api test:calendar-update-completion
 */
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/auth/password.js";
import { createSlotHold, rescheduleAppointment } from "../src/appointments/appointment.service.js";
import { createVisitNote } from "../src/visits/visit.service.js";
import { processPendingCalendarUpdates, SYNCABLE_APPOINTMENT_STATUSES, CREATABLE_APPOINTMENT_STATUSES } from "../src/calendar/calendar.sync.js";
import { createStaticProviderResolver, type ProviderResolver } from "../src/calendar/calendar-provider.factory.js";
import type { CalendarEventData, CalendarProvider } from "../src/calendar/calendar.provider.js";

const prisma = new PrismaClient();
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.NODE_ENV = "test";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) {
  if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); }
}

const P = "m34t_";
const DAY = "2026-12-28"; // a Monday in the future; the test doctor works Mondays 09:00-13:00
const utcDate = (s: string) => new Date(`${s}T00:00:00.000Z`);

async function cleanup() {
  const own = { appointment: { patient: { email: { startsWith: P } } } };
  await prisma.notification.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.appointmentReschedule.deleteMany({ where: own });
  await prisma.appointmentReminder.deleteMany({ where: own });
  await prisma.calendarEvent.deleteMany({ where: own });
  await prisma.postVisitSummary.deleteMany({ where: { visitNote: own } });
  await prisma.visitNote.deleteMany({ where: own });
  const testUsers = await prisma.user.findMany({ where: { email: { startsWith: P } }, select: { id: true } });
  await prisma.slotHold.deleteMany({ where: { patientId: { in: testUsers.map((u) => u.id) } } });
  await prisma.appointment.deleteMany({ where: { patient: { email: { startsWith: P } } } });
  await prisma.doctorWorkingHour.deleteMany({ where: { doctorProfile: { user: { email: { startsWith: P } } } } });
  await prisma.doctorProfile.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
  await prisma.specialisation.deleteMany({ where: { name: { startsWith: P } } });
}

let patientId = "";
let doctorUserId = "";
let doctorProfileId = "";

async function setup() {
  await cleanup();
  const hash = await hashPassword("ValidPass123");
  const spec = await prisma.specialisation.create({ data: { name: `${P}Spec` } });
  const doc = await prisma.user.create({ data: { email: `${P}doc@t.dev`, passwordHash: hash, firstName: "D", lastName: "Update", role: "DOCTOR" } });
  const profile = await prisma.doctorProfile.create({ data: { userId: doc.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } });
  await prisma.doctorWorkingHour.create({ data: { doctorProfileId: profile.id, dayOfWeek: "MONDAY", startTime: "09:00", endTime: "13:00", isActive: true } });
  const pat = await prisma.user.create({ data: { email: `${P}pat@t.dev`, passwordHash: hash, firstName: "P", lastName: "T", role: "PATIENT" } });
  patientId = pat.id;
  doctorUserId = doc.id;
  doctorProfileId = profile.id;
}

const end30 = (start: string) => { const [h, m] = start.split(":").map(Number); const t = h * 60 + m + 30; return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`; };

/** A booked appointment whose patient and doctor events were already created remotely (SYNCED). */
async function mkSynced(start: string, status: "CONFIRMED" | "CANCELLED" | "NO_SHOW" | "RESCHEDULED" = "CONFIRMED") {
  const appt = await prisma.appointment.create({ data: { patientId, doctorProfileId, slotDate: utcDate(DAY), slotStartTime: start, slotEndTime: end30(start), status } });
  const patientEvent = await prisma.calendarEvent.create({ data: { appointmentId: appt.id, userId: patientId, syncStatus: "SYNCED", googleEventId: `remote-pat-${appt.id}` } });
  const doctorEvent = await prisma.calendarEvent.create({ data: { appointmentId: appt.id, userId: doctorUserId, syncStatus: "SYNCED", googleEventId: `remote-doc-${appt.id}` } });
  return { appt, patientEvent, doctorEvent };
}

/** Reschedule through the real service (hold + reschedule), as the patient does. */
async function reschedule(appointmentId: string, from: string, to: string) {
  const hold = await createSlotHold(patientId, { doctorProfileId, slotDate: DAY, slotStartTime: to, slotEndTime: end30(to) });
  await rescheduleAppointment({ id: patientId, role: "PATIENT" }, appointmentId, hold.id, { slotDate: DAY, slotStartTime: from });
}

function recordingProvider(returnId?: (googleEventId: string) => string | void) {
  const updates: Array<{ googleEventId: string; data: CalendarEventData }> = [];
  const provider: CalendarProvider = {
    async createEvent(data) { return data.eventId!; },
    async deleteEvent() {},
    async updateEvent(googleEventId, data) { updates.push({ googleEventId, data }); return returnId?.(googleEventId); },
  };
  return { provider, updates };
}
function patientOnly(provider: CalendarProvider): ProviderResolver {
  const inner = createStaticProviderResolver(provider);
  return {
    serviceableUserIds: async () => [patientId],
    resolve: async (userId) => (userId === patientId ? inner.resolve(userId) : { kind: "skip", reason: "not_connected" }),
  };
}
const eventOf = (id: string) => prisma.calendarEvent.findUniqueOrThrow({ where: { id } });
const statusOf = async (id: string) => (await prisma.appointment.findUniqueOrThrow({ where: { id } })).status;
const scopeOf = (...ids: string[]) => ({ id: { in: ids } });

async function testCompletedBeforeUpdate() {
  console.log("\n🧪 A. RESCHEDULED, THEN COMPLETED, THEN UPDATE WORKER");
  assert(SYNCABLE_APPOINTMENT_STATUSES.join() === "CONFIRMED,COMPLETED" && CREATABLE_APPOINTMENT_STATUSES === SYNCABLE_APPOINTMENT_STATUSES, "1. Creation and update share one status set: CONFIRMED and COMPLETED");

  const a = await mkSynced("09:00");
  await reschedule(a.appt.id, "09:00", "11:00");
  const queued = await eventOf(a.patientEvent.id);
  assert(queued.syncStatus === "PENDING_UPDATE" && queued.googleEventId === a.patientEvent.googleEventId, "2. (setup) the reschedule queued an update and kept the remote id");
  await createVisitNote(a.appt.id, { doctorNotes: "Seen at the new time" });
  assert((await statusOf(a.appt.id)) === "COMPLETED", "3. (setup) the visit note completed the appointment before the update worker ran");

  const rec = recordingProvider();
  const r = await processPendingCalendarUpdates(scopeOf(a.patientEvent.id, a.doctorEvent.id), { resolver: patientOnly(rec.provider) });
  const pe = await eventOf(a.patientEvent.id);
  assert(r.updated === 1 && pe.syncStatus === "SYNCED", "4. The queued update is synchronized for the completed appointment");
  assert(rec.updates.length === 1 && rec.updates[0].data.startDateTime === `${DAY}T11:00:00` && rec.updates[0].data.endDateTime === `${DAY}T11:30:00`, "5. The remote event receives the new time");
  assert(rec.updates[0].googleEventId === a.patientEvent.googleEventId && pe.googleEventId === a.patientEvent.googleEventId, "6. The existing Google event id is used and retained");
  assert(pe.retryCount === 0 && pe.errorMessage === null, "7. No retry or error state is left");
  const de = await eventOf(a.doctorEvent.id);
  assert(de.syncStatus === "PENDING_UPDATE" && de.retryCount === 0 && r.processed === 1, "8. Per-user resolution is kept: the unconnected doctor's update stays queued, untouched");

  const again = await processPendingCalendarUpdates(scopeOf(a.patientEvent.id), { resolver: patientOnly(rec.provider) });
  assert(again.updated === 0 && rec.updates.length === 1, "9. Idempotent: a second run sends nothing");

  // Missing remote event recreated under a new id: the new id is stored, as before
  const b = await mkSynced("09:30");
  await reschedule(b.appt.id, "09:30", "12:00");
  await createVisitNote(b.appt.id, { doctorNotes: "Seen" });
  const recreated = recordingProvider((old) => `${old}-recreated`);
  await processPendingCalendarUpdates(scopeOf(b.patientEvent.id), { resolver: patientOnly(recreated.provider) });
  assert((await eventOf(b.patientEvent.id)).googleEventId === `${b.patientEvent.googleEventId}-recreated`, "10. A recreated remote event's new id is stored (existing behaviour kept)");

  // A failure is retried with backoff, as before
  const c = await mkSynced("10:00");
  await reschedule(c.appt.id, "10:00", "12:30");
  await createVisitNote(c.appt.id, { doctorNotes: "Seen" });
  const failing: CalendarProvider = { async createEvent(d) { return d.eventId!; }, async deleteEvent() {}, async updateEvent() { throw Object.assign(new Error("temporary"), { status: 503 }); } };
  const rf = await processPendingCalendarUpdates(scopeOf(c.patientEvent.id), { resolver: patientOnly(failing) });
  const ce = await eventOf(c.patientEvent.id);
  assert(rf.failed === 1 && ce.syncStatus === "PENDING_UPDATE" && ce.retryCount === 1 && ce.googleEventId === c.patientEvent.googleEventId, "11. A failed update stays queued with one attempt counted and the id kept");
  const tooSoon = await processPendingCalendarUpdates(scopeOf(c.patientEvent.id), { resolver: patientOnly(recordingProvider().provider) });
  assert(tooSoon.processed === 0, "12. Backoff is respected for completed appointments too");
}

async function testConfirmedStillWorks() {
  console.log("\n🧪 B. CONFIRMED UPDATES (UNCHANGED)");
  const a = await mkSynced("10:30");
  await reschedule(a.appt.id, "10:30", "11:30");
  assert((await statusOf(a.appt.id)) === "CONFIRMED", "1. (setup) still CONFIRMED after the reschedule");
  const rec = recordingProvider();
  const r = await processPendingCalendarUpdates(scopeOf(a.patientEvent.id), { resolver: patientOnly(rec.provider) });
  const pe = await eventOf(a.patientEvent.id);
  assert(r.updated === 1 && pe.syncStatus === "SYNCED" && pe.googleEventId === a.patientEvent.googleEventId && rec.updates[0]?.data.startDateTime === `${DAY}T11:30:00`, "2. A confirmed appointment's update is synchronized with the new time");
}

async function testIneligible() {
  console.log("\n🧪 C. INELIGIBLE APPOINTMENTS ARE NEVER UPDATED");
  let start = 8 * 60;
  for (const status of ["CANCELLED", "NO_SHOW", "RESCHEDULED"] as const) {
    const t = `${String(Math.floor(start / 60)).padStart(2, "0")}:${String(start % 60).padStart(2, "0")}`;
    start += 30;
    const a = await mkSynced(t, status);
    await prisma.calendarEvent.update({ where: { id: a.patientEvent.id }, data: { syncStatus: "PENDING_UPDATE" } });
    const rec = recordingProvider();
    const r = await processPendingCalendarUpdates(scopeOf(a.patientEvent.id), { resolver: createStaticProviderResolver(rec.provider) });
    const pe = await eventOf(a.patientEvent.id);
    assert(r.processed === 0 && rec.updates.length === 0 && pe.syncStatus === "PENDING_UPDATE" && pe.googleEventId === a.patientEvent.googleEventId, `1. A ${status} appointment's queued update is not sent`);
  }

  // Cancelled after the reschedule: the cancellation queues a deletion instead, and no update is sent
  const c = await mkSynced("12:30");
  await reschedule(c.appt.id, "12:30", "09:00"); // 09:00 has no CONFIRMED appointment any more
  await prisma.appointment.update({ where: { id: c.appt.id }, data: { status: "CANCELLED" } });
  const rec = recordingProvider();
  const r = await processPendingCalendarUpdates(scopeOf(c.patientEvent.id), { resolver: createStaticProviderResolver(rec.provider) });
  assert(r.processed === 0 && rec.updates.length === 0, "2. An update queued before a cancellation is never sent");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Calendar Updates for Completed Appointments");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    await setup();
    await testCompletedBeforeUpdate();
    await testConfirmedStillWorks();
    await testIneligible();
  } catch (error) {
    console.error("\n💥 Unexpected error:", error);
    failed++;
  } finally {
    console.log("\n📋 Cleaning up...");
    await cleanup();
    await prisma.$disconnect();
  }
  console.log("\n═══════════════════════════════════════════════════════════");
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length > 0) {
    console.log("  Failures:");
    failures.forEach((f) => console.log(`    - ${f}`));
  }
  console.log("═══════════════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}

run();
