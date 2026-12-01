/**
 * Calendar creation for completed appointments (regression).
 *
 * Saving a visit note moves an appointment from CONFIRMED to COMPLETED. A calendar
 * event that was still PENDING at that moment must still be created; events of
 * CANCELLED (and other ineligible) appointments must never be created.
 *
 * Uses a recording fake provider through the existing static resolver: no Google
 * call, no network. Fixtures are synthetic rows under a test-only prefix.
 *
 * Run: pnpm --filter @healthcare/api test:calendar-completion
 */
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/auth/password.js";
import { createVisitNote } from "../src/visits/visit.service.js";
import { processPendingCalendarEvents, CREATABLE_APPOINTMENT_STATUSES } from "../src/calendar/calendar.sync.js";
import { createStaticProviderResolver, type ProviderResolver } from "../src/calendar/calendar-provider.factory.js";
import { deterministicGoogleEventId, type CalendarEventData, type CalendarProvider } from "../src/calendar/calendar.provider.js";

const prisma = new PrismaClient();
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.NODE_ENV = "test";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) {
  if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); }
}

const P = "m32t_";
const utcDate = (s: string) => new Date(`${s}T00:00:00.000Z`);

/** Records every call; returns the deterministic id like the real provider. */
function recordingProvider() {
  const created: CalendarEventData[] = [];
  const provider: CalendarProvider = {
    async createEvent(data) { created.push(data); return data.eventId ?? `fake-${created.length}`; },
    async deleteEvent() {},
    async updateEvent() {},
  };
  return { provider, created };
}

async function cleanup() {
  const own = { appointment: { patient: { email: { startsWith: P } } } };
  await prisma.calendarEvent.deleteMany({ where: own });
  await prisma.postVisitSummary.deleteMany({ where: { visitNote: own } });
  await prisma.visitNote.deleteMany({ where: own });
  await prisma.appointment.deleteMany({ where: { patient: { email: { startsWith: P } } } });
  await prisma.doctorProfile.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
  await prisma.specialisation.deleteMany({ where: { name: { startsWith: P } } });
}

let patientId = "";
let doctorUserId = "";
let doctorProfileId = "";
let seq = 0;

async function setup() {
  await cleanup();
  const hash = await hashPassword("ValidPass123");
  const spec = await prisma.specialisation.create({ data: { name: `${P}Spec` } });
  const doc = await prisma.user.create({ data: { email: `${P}doc@t.dev`, passwordHash: hash, firstName: "D", lastName: "Calendar", role: "DOCTOR" } });
  const profile = await prisma.doctorProfile.create({ data: { userId: doc.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } });
  const pat = await prisma.user.create({ data: { email: `${P}pat@t.dev`, passwordHash: hash, firstName: "P", lastName: "T", role: "PATIENT" } });
  patientId = pat.id;
  doctorUserId = doc.id;
  doctorProfileId = profile.id;
}

/** Appointment with PENDING calendar events for patient and doctor (as booking creates them). */
async function mkBooked(status: "CONFIRMED" | "CANCELLED" | "NO_SHOW" | "RESCHEDULED" | "COMPLETED" = "CONFIRMED") {
  const n = seq++;
  const start = `${String(9 + n).padStart(2, "0")}:00`;
  const end = `${String(9 + n).padStart(2, "0")}:30`;
  const appt = await prisma.appointment.create({ data: { patientId, doctorProfileId, slotDate: utcDate("2026-12-21"), slotStartTime: start, slotEndTime: end, status } });
  const patientEvent = await prisma.calendarEvent.create({ data: { appointmentId: appt.id, userId: patientId, syncStatus: "PENDING" } });
  const doctorEvent = await prisma.calendarEvent.create({ data: { appointmentId: appt.id, userId: doctorUserId, syncStatus: "PENDING" } });
  return { appt, patientEvent, doctorEvent };
}
const eventOf = (id: string) => prisma.calendarEvent.findUniqueOrThrow({ where: { id } });
const scopeOf = (...ids: string[]) => ({ id: { in: ids } });

/** Serves only the patient (the doctor has no usable connection), like a real per-user setup. */
function patientOnly(provider: CalendarProvider): ProviderResolver {
  const inner = createStaticProviderResolver(provider);
  return {
    serviceableUserIds: async () => [patientId],
    resolve: async (userId) => (userId === patientId ? inner.resolve(userId) : { kind: "skip", reason: "not_connected" }),
  };
}

async function testCompletedStillSynced() {
  console.log("\n🧪 A. COMPLETED BEFORE THE WORKER RUNS");
  assert(CREATABLE_APPOINTMENT_STATUSES.join() === "CONFIRMED,COMPLETED", "1. Creation is allowed for CONFIRMED and COMPLETED only");

  const b = await mkBooked("CONFIRMED");
  await createVisitNote(b.appt.id, { doctorNotes: "Seen before the calendar worker ran" });
  assert((await prisma.appointment.findUniqueOrThrow({ where: { id: b.appt.id } })).status === "COMPLETED", "2. (setup) the visit note completed the appointment");
  assert((await eventOf(b.patientEvent.id)).syncStatus === "PENDING", "3. (setup) the patient's event is still PENDING");

  const rec = recordingProvider();
  const r = await processPendingCalendarEvents(scopeOf(b.patientEvent.id, b.doctorEvent.id), { resolver: patientOnly(rec.provider) });
  const pe = await eventOf(b.patientEvent.id);
  assert(r.synced === 1 && pe.syncStatus === "SYNCED", "4. The eligible patient's event is still created for the completed appointment");
  assert(pe.googleEventId === deterministicGoogleEventId(pe.id) && rec.created[0]?.eventId === pe.googleEventId, "5. The deterministic event id is used and stored");
  assert(rec.created[0]?.startDateTime === "2026-12-21T09:00:00" && /Dr\. Calendar/.test(rec.created[0]?.summary ?? ""), "6. The event carries the appointment's time and the generic title");
  const de = await eventOf(b.doctorEvent.id);
  assert(de.syncStatus === "PENDING" && de.googleEventId === null && de.retryCount === 0 && r.processed === 1 && rec.created.length === 1, "7. Per-user resolution is kept: the unconnected doctor's event stays PENDING, untouched");

  const again = await processPendingCalendarEvents(scopeOf(b.patientEvent.id, b.doctorEvent.id), { resolver: patientOnly(rec.provider) });
  assert(again.synced === 0 && rec.created.length === 1, "8. Idempotent: a second run creates nothing more");

  const both = await mkBooked("CONFIRMED");
  await createVisitNote(both.appt.id, { doctorNotes: "Both connected" });
  const all = recordingProvider();
  const rb = await processPendingCalendarEvents(scopeOf(both.patientEvent.id, both.doctorEvent.id), { resolver: createStaticProviderResolver(all.provider) });
  assert(rb.synced === 2 && (await eventOf(both.doctorEvent.id)).syncStatus === "SYNCED", "9. When both users are connected, both events of a completed appointment are created");

  const stillConfirmed = await mkBooked("CONFIRMED");
  const rc = await processPendingCalendarEvents(scopeOf(stillConfirmed.patientEvent.id), { resolver: patientOnly(recordingProvider().provider) });
  assert(rc.synced === 1, "10. CONFIRMED appointments are created as before");
}

async function testIneligible() {
  console.log("\n🧪 B. INELIGIBLE APPOINTMENTS ARE NEVER CREATED");
  for (const status of ["CANCELLED", "NO_SHOW", "RESCHEDULED"] as const) {
    const b = await mkBooked(status);
    const rec = recordingProvider();
    const r = await processPendingCalendarEvents(scopeOf(b.patientEvent.id, b.doctorEvent.id), { resolver: createStaticProviderResolver(rec.provider) });
    const pe = await eventOf(b.patientEvent.id);
    assert(r.processed === 0 && rec.created.length === 0 && pe.syncStatus === "PENDING" && pe.googleEventId === null, `1. A ${status} appointment's pending events are not created`);
  }

  // Cancelled while the remote event is being created: removed again, not left active
  const race = await mkBooked("CONFIRMED");
  const deleted: string[] = [];
  const provider: CalendarProvider = {
    async createEvent(data) {
      await prisma.appointment.update({ where: { id: race.appt.id }, data: { status: "CANCELLED" } });
      await prisma.calendarEvent.update({ where: { id: race.patientEvent.id }, data: { syncStatus: "DELETED" } });
      return data.eventId!;
    },
    async deleteEvent(id) { deleted.push(id); },
    async updateEvent() {},
  };
  await processPendingCalendarEvents(scopeOf(race.patientEvent.id), { resolver: createStaticProviderResolver(provider) });
  assert(deleted.length === 1 && (await eventOf(race.patientEvent.id)).syncStatus === "DELETED", "2. Cancelled during creation: the remote event is deleted again (existing guard kept)");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Calendar Creation for Completed Appointments");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    await setup();
    await testCompletedStillSynced();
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
