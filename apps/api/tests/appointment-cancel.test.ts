/**
 * Appointment Cancellation Tests
 * Run: pnpm --filter @healthcare/api test:appointment-cancel
 */
import Fastify, { type FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { authRoutes } from "../src/auth/auth.routes.js";
import { userRoutes } from "../src/users/user.routes.js";
import { specialisationRoutes } from "../src/specialisations/specialisation.routes.js";
import { doctorRoutes } from "../src/doctors/doctor.routes.js";
import { appointmentRoutes } from "../src/appointments/appointment.routes.js";
import { visitRoutes } from "../src/visits/visit.routes.js";
import { hashPassword } from "../src/auth/password.js";
import { setCalendarProvider, type CalendarProvider } from "../src/calendar/calendar.provider.js";
import { processPendingCalendarEvents, processPendingCalendarDeletions } from "../src/calendar/calendar.sync.js";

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
let patient2Token: string;
let doctorToken: string;
let doctor2Token: string;
let doctorProfileId: string;
let patientId: string;
let patient2Id: string;
let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const P = "m11t_";
// Calendar workers only touch this test's own fixtures, never other local records
const SCOPE = { appointment: { patient: { email: { startsWith: P } } } };
const END: Record<string, string> = { "09:00": "09:30", "09:30": "10:00", "10:00": "10:30", "10:30": "11:00", "11:00": "11:30", "11:30": "12:00" };

function futureMonday(): string {
  const now = new Date(); const d = now.getDay(); let u = 1 - d; if (u <= 0) u += 7;
  const t = new Date(now); t.setDate(now.getDate() + u); return t.toISOString().split("T")[0];
}
function addDays(dateStr: string, days: number): string {
  const dt = new Date(dateStr); dt.setDate(dt.getDate() + days); return dt.toISOString().split("T")[0];
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function cleanup() {
  const own = { appointment: { patient: { email: { startsWith: P } } } };
  await prisma.notification.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.calendarEvent.deleteMany({ where: own });
  // Creating a visit note now also generates a post-visit summary (it references the note)
  await prisma.postVisitSummary.deleteMany({ where: { visitNote: own } });
  await prisma.visitNote.deleteMany({ where: own });
  await prisma.preVisitSummary.deleteMany({ where: own });
  await prisma.symptomSubmission.deleteMany({ where: { patient: { email: { startsWith: P } } } });
  await prisma.appointment.deleteMany({ where: { patient: { email: { startsWith: P } } } });
  const testUsers = await prisma.user.findMany({ where: { email: { startsWith: P } }, select: { id: true } });
  await prisma.slotHold.deleteMany({ where: { patientId: { in: testUsers.map((u) => u.id) } } });
  await prisma.doctorWorkingHour.deleteMany({ where: { doctorProfile: { user: { email: { startsWith: P } } } } });
  await prisma.doctorProfile.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
  await prisma.specialisation.deleteMany({ where: { name: { startsWith: P } } });
}

async function login(email: string): Promise<string> {
  const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: "ValidPass123" } });
  return JSON.parse(r.body).data.token;
}

async function setup() {
  await cleanup();
  const hash = await hashPassword("ValidPass123");
  const spec = await prisma.specialisation.create({ data: { name: `${P}Cardio` } });
  await prisma.user.create({ data: { email: `${P}admin@t.dev`, passwordHash: hash, firstName: "A", lastName: "A", role: "ADMIN" } });
  const dUser = await prisma.user.create({ data: { email: `${P}doc@t.dev`, passwordHash: hash, firstName: "D", lastName: "One", role: "DOCTOR" } });
  const d2User = await prisma.user.create({ data: { email: `${P}doc2@t.dev`, passwordHash: hash, firstName: "D", lastName: "Two", role: "DOCTOR" } });
  const prof = await prisma.doctorProfile.create({ data: { userId: dUser.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } });
  await prisma.doctorProfile.create({ data: { userId: d2User.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } });
  doctorProfileId = prof.id;
  await prisma.doctorWorkingHour.create({ data: { doctorProfileId, dayOfWeek: "MONDAY", startTime: "09:00", endTime: "12:00", isActive: true } });
  patientId = (await prisma.user.create({ data: { email: `${P}pat@t.dev`, passwordHash: hash, firstName: "P", lastName: "One", role: "PATIENT" } })).id;
  patient2Id = (await prisma.user.create({ data: { email: `${P}pat2@t.dev`, passwordHash: hash, firstName: "P", lastName: "Two", role: "PATIENT" } })).id;

  app = Fastify({ logger: false });
  await app.register(authRoutes); await app.register(userRoutes); await app.register(specialisationRoutes);
  await app.register(doctorRoutes); await app.register(appointmentRoutes); await app.register(visitRoutes);
  await app.ready();
  adminToken = await login(`${P}admin@t.dev`);
  patientToken = await login(`${P}pat@t.dev`);
  patient2Token = await login(`${P}pat2@t.dev`);
  doctorToken = await login(`${P}doc@t.dev`);
  doctor2Token = await login(`${P}doc2@t.dev`);
}

async function book(token: string, date: string, start: string): Promise<string> {
  const h = await app.inject({ method: "POST", url: "/api/appointments/hold", headers: { authorization: `Bearer ${token}` }, payload: { doctorProfileId, slotDate: date, slotStartTime: start, slotEndTime: END[start] } });
  const holdId = JSON.parse(h.body).data?.id;
  const c = await app.inject({ method: "POST", url: "/api/appointments/confirm", headers: { authorization: `Bearer ${token}` }, payload: { holdId, symptoms: "Headache" } });
  if (c.statusCode !== 201) throw new Error(`booking failed ${c.statusCode} ${c.body}`);
  return JSON.parse(c.body).data.id;
}
function cancel(token: string, id: string, payload?: unknown) {
  return app.inject({ method: "POST", url: `/api/appointments/${id}/cancel`, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as any } : {}) });
}
const notifs = (id: string) => prisma.notification.findMany({ where: { referenceId: id, type: "CANCELLATION" } });
const events = (id: string) => prisma.calendarEvent.findMany({ where: { appointmentId: id } });

async function runTests() {
  const d1 = futureMonday();
  const d2 = addDays(d1, 7);
  const d3 = addDays(d1, 14);
  const created: string[] = [];
  const deleted: string[] = [];
  let failDelete = false;
  let n = 0;
  const provider: CalendarProvider = {
    createEvent: async () => { const id = `gcal-cancel-${++n}`; created.push(id); return id; },
    deleteEvent: async (id: string) => { if (failDelete) throw new Error("Google API down"); deleted.push(id); },
    updateEvent: async () => {},
  };
  setCalendarProvider(provider);

  console.log("\n🧪 PATIENT CANCELLATION + CALENDAR DELETION");
  const a1 = await book(patientToken, d1, "09:00");
  const sync1 = await processPendingCalendarEvents(SCOPE);
  assert(sync1.synced >= 2, "0. Calendar events created for the booking before cancellation");
  const evBefore = await events(a1);
  assert(evBefore.length === 2 && evBefore.every((e) => e.syncStatus === "SYNCED" && e.googleEventId), "0b. Both events SYNCED with remote ids");
  const remoteIds = evBefore.map((e) => e.googleEventId!);

  const r1 = await cancel(patientToken, a1, { reason: "  Feeling better  " });
  assert(r1.statusCode === 200, "1. Patient can cancel own appointment (200)");
  const body1 = JSON.parse(r1.body).data;
  assert(body1.status === "CANCELLED", "1b. Response shows CANCELLED");
  assert(body1.cancellationReason === "Feeling better", "1c. Reason is trimmed and stored");
  assert(body1.patient && body1.doctorProfile, "1d. Response uses existing appointment structure");
  const n1 = await notifs(a1);
  assert(n1.length === 2, "1e. Two CANCELLATION notifications created");
  assert(n1.some((x) => x.userId === patientId) && n1.some((x) => x.userId !== patientId), "1f. One for patient and one for doctor");
  assert(n1.every((x) => x.status === "PENDING"), "1g. Notifications queued as PENDING outbox rows");
  assert(n1.every((x) => !x.body.includes("Feeling better") && !x.body.includes("Reason:") && !x.subject.includes("Feeling better")), "1g2. The free-text reason is NOT included in either email (privacy)");
  assert((await prisma.appointment.findUniqueOrThrow({ where: { id: a1 } })).cancellationReason === "Feeling better", "1g3. The reason is still stored on the appointment");
  const n1Patient = n1.find((x) => x.userId === patientId)!;
  const n1Doctor = n1.find((x) => x.userId !== patientId)!;
  assert(n1Patient.body.includes("You cancelled your appointment with Dr. D One") && !n1Patient.body.includes("cancelled by the patient"), "1i. Patient-initiated: patient email says \"You cancelled ...\" with the doctor's name");
  assert(n1Doctor.body.includes("P One has cancelled their appointment with you"), "1j. Patient-initiated: doctor email names the patient and who cancelled");
  assert(n1.every((x) => x.body.includes(`Reference: ${a1}`) && x.body.includes("09:00 to 09:30") && x.body.includes("Asia/Kolkata") && x.body.includes("For further information about this appointment, please")), "1k. Both emails include the reference, start/end time, time zone and the neutral CareSync pointer");
  assert(n1.every((x) => /^Appointment cancelled: (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} \w{3} \d{4}, 09:00$/.test(x.subject)), "1l. Subject includes the appointment date");
  const ev1 = await events(a1);
  assert(ev1.every((e) => e.syncStatus === "PENDING_DELETE" && e.googleEventId), "1h. Synced events moved to PENDING_DELETE");
  assert(deleted.length === 0, "1i. No remote delete call made inside the request");

  console.log("\n🧪 REPEATED CANCELLATION");
  const r2 = await cancel(patientToken, a1);
  assert(r2.statusCode === 200 && JSON.parse(r2.body).data.status === "CANCELLED", "2. Repeat cancel returns 200 with cancelled appointment");
  assert((await notifs(a1)).length === 2, "2b. No duplicate notifications");
  const r2b = await cancel(doctorToken, a1);
  assert(r2b.statusCode === 200, "2c. Assigned doctor repeating also gets 200");
  assert((await notifs(a1)).length === 2, "2d. Still no duplicate notifications");
  assert((await events(a1)).every((e) => e.syncStatus === "PENDING_DELETE"), "2e. Calendar state unchanged by repeat");

  console.log("\n🧪 CALENDAR DELETION WORKER");
  const del1 = await processPendingCalendarDeletions(SCOPE);
  assert(del1.deleted === 2, "3. Deletion pass deleted both events");
  assert(remoteIds.every((id) => deleted.includes(id)), "3b. Provider.deleteEvent called with each remote id");
  const ev3 = await events(a1);
  assert(ev3.every((e) => e.syncStatus === "DELETED" && e.googleEventId === null), "3c. Events DELETED and remote id cleared");
  const del2 = await processPendingCalendarDeletions(SCOPE);
  assert(del2.processed === 0 && deleted.length === 2, "3d. Second pass does nothing (idempotent)");

  console.log("\n🧪 SLOT RELEASE");
  const av = await app.inject({ method: "GET", url: `/api/doctors/${doctorProfileId}/availability?date=${d1}`, headers: { authorization: `Bearer ${patient2Token}` } });
  assert(JSON.parse(av.body).data.slots.some((s: any) => s.startTime === "09:00"), "4. Cancelled slot is available again");
  const rebooked = await book(patient2Token, d1, "09:00");
  assert(!!rebooked, "4b. Slot can be booked again by another patient");
  const confirmedAtSlot = await prisma.appointment.count({ where: { doctorProfileId, slotStartTime: "09:00", slotDate: new Date(`${d1}T00:00:00Z`), status: "CONFIRMED" } });
  assert(confirmedAtSlot === 1, "4c. Exactly one CONFIRMED appointment holds the slot (double-booking guard intact)");

  console.log("\n🧪 DOCTOR CANCELLATION");
  const a2 = await book(patientToken, d1, "09:30");
  const r5 = await cancel(doctorToken, a2);
  assert(r5.statusCode === 200 && JSON.parse(r5.body).data.status === "CANCELLED", "5. Assigned doctor can cancel (no body)");
  assert(JSON.parse(r5.body).data.cancellationReason === null, "5b. Reason is optional");
  const n5 = await notifs(a2);
  const n5Patient = n5.find((x) => x.userId === patientId);
  const n5Doctor = n5.find((x) => x.userId !== patientId);
  assert(n5.length === 2 && !!n5Patient && !!n5Doctor, "5c. Both parties notified");
  assert(n5Patient!.body.includes("Dr. D One has cancelled your appointment"), "5d. Doctor-initiated: patient email says the doctor cancelled");
  assert(n5Doctor!.body.includes("You cancelled the appointment with P One"), "5e. Doctor-initiated: doctor email says \"You cancelled ...\" with the patient's name");
  assert(n5.every((x) => !x.body.includes("Reason:")), "5f. No reason line when none was given");
  assert((await events(a2)).every((e) => e.syncStatus === "DELETED" && e.googleEventId === null) || (await events(a2)).every((e) => e.syncStatus === "PENDING_DELETE"), "5d. Events queued for deletion");

  console.log("\n🧪 AUTHORISATION");
  const a3 = await book(patientToken, d1, "10:00");
  const r6 = await cancel(patient2Token, a3);
  assert(r6.statusCode === 404, "6. Different patient gets 404");
  const r7 = await cancel(doctor2Token, a3);
  assert(r7.statusCode === 404, "7. Unassigned doctor gets 404");
  const r8 = await cancel(adminToken, a3);
  assert(r8.statusCode === 403, "8. Admin cannot cancel (403)");
  const r9 = await app.inject({ method: "POST", url: `/api/appointments/${a3}/cancel` });
  assert(r9.statusCode === 401, "9. Unauthenticated gets 401");
  const r9b = await cancel(patientToken, "00000000-0000-0000-0000-000000000099");
  assert(r9b.statusCode === 404, "9b. Unknown appointment gets 404");
  assert((await prisma.appointment.findUnique({ where: { id: a3 } }))!.status === "CONFIRMED", "9c. Appointment unchanged after rejected attempts");
  assert((await notifs(a3)).length === 0, "9d. No notifications from rejected attempts");

  console.log("\n🧪 STATUS AND VISIT NOTE RULES");
  const mk = (status: any, start: string) => prisma.appointment.create({ data: { patientId, doctorProfileId, slotDate: new Date(`${d3}T00:00:00Z`), slotStartTime: start, slotEndTime: END[start], status } });
  const completed = await mk("COMPLETED", "09:00");
  const noShow = await mk("NO_SHOW", "09:30");
  const r10 = await cancel(patientToken, completed.id);
  assert(r10.statusCode === 409 && JSON.parse(r10.body).error.code === "INVALID_STATUS", "10. COMPLETED appointment rejected (409)");
  const r10b = await cancel(patientToken, noShow.id);
  assert(r10b.statusCode === 409, "10b. NO_SHOW appointment rejected (409)");
  const withNote = await mk("CONFIRMED", "10:00");
  await prisma.visitNote.create({ data: { appointmentId: withNote.id, doctorNotes: "Seen" } });
  const r11 = await cancel(patientToken, withNote.id);
  assert(r11.statusCode === 409 && JSON.parse(r11.body).error.code === "VISIT_NOTE_EXISTS", "11. Appointment with visit note rejected (409)");
  const r11b = await cancel(doctorToken, withNote.id);
  assert(r11b.statusCode === 409, "11b. Doctor also rejected when visit note exists");
  assert((await prisma.appointment.findUnique({ where: { id: withNote.id } }))!.status === "CONFIRMED", "11c. Status unchanged");
  assert((await notifs(withNote.id)).length === 0, "11d. No notifications created");
  const r12 = await cancel(patientToken, a3, { reason: "x".repeat(501) });
  assert(r12.statusCode === 400, "12. Reason over 500 characters rejected (400)");

  console.log("\n🧪 CONCURRENT CANCELLATION");
  const a4 = await book(patientToken, d1, "10:30");
  const results = await Promise.all([
    cancel(patientToken, a4), cancel(doctorToken, a4), cancel(patientToken, a4),
    cancel(doctorToken, a4), cancel(patientToken, a4, { reason: "dup" }),
  ]);
  assert(results.every((r) => r.statusCode === 200), "13. All concurrent requests return 200");
  assert((await notifs(a4)).length === 2, "13b. Exactly two notifications despite concurrency");
  assert((await prisma.appointment.findUnique({ where: { id: a4 } }))!.status === "CANCELLED", "13c. Appointment CANCELLED once");
  assert((await events(a4)).length === 2, "13d. Calendar events not duplicated");

  console.log("\n🧪 CANCELLED APPOINTMENTS NEVER GET NEW CALENDAR EVENTS");
  const a5 = await book(patientToken, d1, "11:00");
  await cancel(patientToken, a5);
  const ev5 = await events(a5);
  assert(ev5.every((e) => e.syncStatus === "DELETED" && e.googleEventId === null), "14. Never-synced events go straight to DELETED");
  const createdBefore = created.length;
  // Other CONFIRMED appointments of this test legitimately still have PENDING events (scoped to this test's fixtures)
  const legitPending = await prisma.calendarEvent.count({ where: { syncStatus: "PENDING", appointment: { status: "CONFIRMED", patient: { email: { startsWith: P } } } } });
  await processPendingCalendarEvents(SCOPE);
  assert(created.length - createdBefore === legitPending, "14b. Creation worker created events only for CONFIRMED appointments, none for the cancelled one");
  assert((await events(a5)).every((e) => e.syncStatus === "DELETED" && e.googleEventId === null), "14c. Events remain DELETED");

  console.log("\n🧪 CANCEL DURING EVENT CREATION RACE");
  const a6 = await book(patientToken, d1, "11:30");
  let cancelledInside = false;
  const racingProvider: CalendarProvider = {
    createEvent: async () => {
      if (!cancelledInside) {
        cancelledInside = true;
        const rr = await cancel(patientToken, a6);
        if (rr.statusCode !== 200) throw new Error("race cancel failed");
      }
      const id = `gcal-race-${++n}`; created.push(id); return id;
    },
    deleteEvent: async (id: string) => { deleted.push(id); },
    updateEvent: async () => {},
  };
  setCalendarProvider(racingProvider);
  const deletedBefore = deleted.length;
  await processPendingCalendarEvents(SCOPE);
  const ev6 = await events(a6);
  assert(deleted.length > deletedBefore, "15. Remote event created during cancellation is deleted");
  assert(ev6.every((e) => e.syncStatus === "DELETED" && e.googleEventId === null), "15b. No event left SYNCED/active for cancelled appointment");
  setCalendarProvider(provider);

  console.log("\n🧪 DELETION FAILURE AND RETRY");
  const a7 = await book(patientToken, d2, "09:00");
  await processPendingCalendarEvents(SCOPE);
  await cancel(patientToken, a7);
  failDelete = true;
  const f1 = await processPendingCalendarDeletions(SCOPE);
  assert(f1.failed === 2, "16. Failed deletions are reported");
  const ev7 = await events(a7);
  assert(ev7.every((e) => e.syncStatus === "PENDING_DELETE" && e.googleEventId && e.retryCount === 1 && e.errorMessage), "16b. Stays PENDING_DELETE with error and retryCount recorded");
  const f2 = await processPendingCalendarDeletions(SCOPE);
  assert(f2.processed === 0, "16c. Backoff prevents immediate retry");
  failDelete = false;
  await prisma.calendarEvent.updateMany({ where: { appointmentId: a7 }, data: { lastSyncAt: new Date(Date.now() - 10 * 60_000) } });
  const f3 = await processPendingCalendarDeletions(SCOPE);
  assert(f3.deleted === 2, "16d. Retry succeeds after backoff");
  assert((await events(a7)).every((e) => e.syncStatus === "DELETED" && e.googleEventId === null), "16e. Events DELETED after retry");

  console.log("\n🧪 CANCELLATION DOES NOT TOUCH UNRELATED SLOT HOLDS");
  const a8 = await book(patientToken, d2, "09:30");
  const holdRes = await app.inject({ method: "POST", url: "/api/appointments/hold", headers: { authorization: `Bearer ${patientToken}` }, payload: { doctorProfileId, slotDate: d3, slotStartTime: "11:00", slotEndTime: "11:30" } });
  const unrelatedHoldId = JSON.parse(holdRes.body).data.id;
  const otherPatientHold = await app.inject({ method: "POST", url: "/api/appointments/hold", headers: { authorization: `Bearer ${patient2Token}` }, payload: { doctorProfileId, slotDate: d3, slotStartTime: "11:30", slotEndTime: "12:00" } });
  const otherHoldId = JSON.parse(otherPatientHold.body).data.id;
  const rh = await cancel(patientToken, a8);
  assert(rh.statusCode === 200, "17. Cancellation succeeds while patient has another active hold");
  assert((await prisma.slotHold.findUnique({ where: { id: unrelatedHoldId } })) !== null, "17b. Same patient's unrelated hold is preserved");
  assert((await prisma.slotHold.findUnique({ where: { id: otherHoldId } })) !== null, "17c. Other patient's hold is preserved");
  const av8 = await app.inject({ method: "GET", url: `/api/doctors/${doctorProfileId}/availability?date=${d2}`, headers: { authorization: `Bearer ${patient2Token}` } });
  assert(JSON.parse(av8.body).data.slots.some((s: any) => s.startTime === "09:30"), "17d. Slot released by status change alone");

  console.log("\n🧪 CANCEL / VISIT NOTE ORDERING");
  const noteReq = (id: string) => app.inject({ method: "POST", url: `/api/appointments/${id}/visit-note`, headers: { authorization: `Bearer ${doctorToken}` }, payload: { doctorNotes: "Seen and assessed" } });
  const a9 = await book(patientToken, d2, "10:00");
  await cancel(patientToken, a9);
  const rn = await noteReq(a9);
  assert(rn.statusCode === 409 && JSON.parse(rn.body).error.code === "APPOINTMENT_CANCELLED", "18. Visit note rejected after cancellation committed");
  assert((await prisma.visitNote.count({ where: { appointmentId: a9 } })) === 0, "18b. No visit note stored for cancelled appointment");
  const a10 = await book(patientToken, d2, "10:30");
  const rn2 = await noteReq(a10);
  assert(rn2.statusCode === 201, "19. Visit note created on a confirmed appointment");
  const rc2 = await cancel(patientToken, a10);
  assert(rc2.statusCode === 409 && JSON.parse(rc2.body).error.code === "VISIT_NOTE_EXISTS", "19b. Cancellation rejected after visit note committed");
  assert((await prisma.appointment.findUnique({ where: { id: a10 } }))!.status === "COMPLETED", "19c. Appointment is COMPLETED by the visit note and the refused cancellation leaves it so");

  console.log("\n🧪 CANCEL / VISIT NOTE RACE");
  const raceSlots = ["11:00", "11:30"];
  let racesOk = true;
  let bothSucceeded = 0;
  for (const slot of raceSlots) {
    const id = await book(patientToken, d2, slot);
    const [rcan, rnote] = await Promise.all([cancel(patientToken, id), noteReq(id)]);
    const cancelled = rcan.statusCode === 200;
    const noted = rnote.statusCode === 201;
    const state = (await prisma.appointment.findUnique({ where: { id }, include: { visitNote: true } }))!;
    if (cancelled && noted) bothSucceeded++;
    if (cancelled === noted) racesOk = false; // exactly one must win
    if (state.status === "CANCELLED" && state.visitNote) racesOk = false;
    if (cancelled && state.status !== "CANCELLED") racesOk = false;
    if (noted && !state.visitNote) racesOk = false;
  }
  assert(bothSucceeded === 0, "20. Cancellation and visit note never both succeed");
  assert(racesOk, "20b. Exactly one of cancel / note wins and final state is consistent");
}

async function run() {
  console.log("══════════════════════════════════════════════════");
  console.log("  Appointment Cancellation Tests");
  console.log("══════════════════════════════════════════════════");
  try { await setup(); await runTests(); } catch (e) { console.error("\n💥", e); failed++; } finally {
    await sleep(500); // let fire-and-forget pre-visit summaries finish
    await cleanup(); await app.close(); await prisma.$disconnect();
  }
  console.log(`\n══════════════════════════════════════════════════`);
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length) failures.forEach((f) => console.log(`    - ${f}`));
  console.log("══════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}
run();
