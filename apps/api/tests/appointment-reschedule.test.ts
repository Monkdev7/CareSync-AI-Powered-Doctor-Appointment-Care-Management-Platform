/**
 * Appointment Rescheduling Tests
 * Run: pnpm --filter @healthcare/api test:appointment-reschedule
 */
import Fastify, { type FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { authRoutes } from "../src/auth/auth.routes.js";
import { userRoutes } from "../src/users/user.routes.js";
import { specialisationRoutes } from "../src/specialisations/specialisation.routes.js";
import { doctorRoutes } from "../src/doctors/doctor.routes.js";
import { appointmentRoutes } from "../src/appointments/appointment.routes.js";
import { hashPassword } from "../src/auth/password.js";
import { setCalendarProvider, type CalendarProvider, type CalendarEventData } from "../src/calendar/calendar.provider.js";
import { processPendingCalendarEvents, processPendingCalendarUpdates } from "../src/calendar/calendar.sync.js";

const prisma = new PrismaClient();

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.JWT_SECRET = "dev-only-secret-change-in-production-min16chars";
process.env.JWT_EXPIRES_IN = "1h";
process.env.NODE_ENV = "test";
process.env.LLM_PROVIDER = "mock";
process.env.SLOT_HOLD_DURATION_MINUTES = "5";

let app: FastifyInstance;
let adminId: string;
let adminToken: string;
let patientToken: string;
let patient2Token: string;
let doctorToken: string;
let patientId: string;
let patient2Id: string;
let doctorUserId: string;
let doctorProfileId: string;
let doctor2ProfileId: string;
let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const P = "m12t_";
const BYSTANDER = "m12x_"; // fixtures outside the worker scope (stand-in for other local records)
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
const utc = (d: string) => new Date(`${d}T00:00:00Z`);

async function cleanup() {
  const bystanderOwn = { appointment: { patient: { email: { startsWith: BYSTANDER } } } };
  await prisma.calendarEvent.deleteMany({ where: bystanderOwn });
  await prisma.appointment.deleteMany({ where: { patient: { email: { startsWith: BYSTANDER } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: BYSTANDER } } });
  const own = { appointment: { patient: { email: { startsWith: P } } } };
  await prisma.notification.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.appointmentReschedule.deleteMany({ where: own });
  await prisma.calendarEvent.deleteMany({ where: own });
  await prisma.visitNote.deleteMany({ where: own });
  await prisma.preVisitSummary.deleteMany({ where: own });
  await prisma.symptomSubmission.deleteMany({ where: { patient: { email: { startsWith: P } } } });
  await prisma.appointment.deleteMany({ where: { patient: { email: { startsWith: P } } } });
  const users = await prisma.user.findMany({ where: { email: { startsWith: P } }, select: { id: true } });
  await prisma.slotHold.deleteMany({ where: { patientId: { in: users.map((u) => u.id) } } });
  await prisma.doctorLeave.deleteMany({ where: { doctorProfile: { user: { email: { startsWith: P } } } } });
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
  adminId = (await prisma.user.create({ data: { email: `${P}admin@t.dev`, passwordHash: hash, firstName: "A", lastName: "A", role: "ADMIN" } })).id;
  const dUser = await prisma.user.create({ data: { email: `${P}doc@t.dev`, passwordHash: hash, firstName: "D", lastName: "One", role: "DOCTOR" } });
  const d2User = await prisma.user.create({ data: { email: `${P}doc2@t.dev`, passwordHash: hash, firstName: "D", lastName: "Two", role: "DOCTOR" } });
  doctorUserId = dUser.id;
  doctorProfileId = (await prisma.doctorProfile.create({ data: { userId: dUser.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } })).id;
  doctor2ProfileId = (await prisma.doctorProfile.create({ data: { userId: d2User.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } })).id;
  for (const id of [doctorProfileId, doctor2ProfileId]) {
    await prisma.doctorWorkingHour.create({ data: { doctorProfileId: id, dayOfWeek: "MONDAY", startTime: "09:00", endTime: "12:00", isActive: true } });
  }
  patientId = (await prisma.user.create({ data: { email: `${P}pat@t.dev`, passwordHash: hash, firstName: "P", lastName: "One", role: "PATIENT" } })).id;
  patient2Id = (await prisma.user.create({ data: { email: `${P}pat2@t.dev`, passwordHash: hash, firstName: "P", lastName: "Two", role: "PATIENT" } })).id;

  app = Fastify({ logger: false });
  await app.register(authRoutes); await app.register(userRoutes); await app.register(specialisationRoutes);
  await app.register(doctorRoutes); await app.register(appointmentRoutes);
  await app.ready();
  adminToken = await login(`${P}admin@t.dev`);
  patientToken = await login(`${P}pat@t.dev`);
  patient2Token = await login(`${P}pat2@t.dev`);
  doctorToken = await login(`${P}doc@t.dev`);
}

const auth = (t: string) => ({ authorization: `Bearer ${t}` });

async function hold(token: string, date: string, start: string, profileId = doctorProfileId): Promise<string> {
  const h = await app.inject({ method: "POST", url: "/api/appointments/hold", headers: auth(token), payload: { doctorProfileId: profileId, slotDate: date, slotStartTime: start, slotEndTime: END[start] } });
  if (h.statusCode !== 201) throw new Error(`hold failed ${h.statusCode} ${h.body}`);
  return JSON.parse(h.body).data.id;
}
async function book(token: string, date: string, start: string): Promise<string> {
  const holdId = await hold(token, date, start);
  const c = await app.inject({ method: "POST", url: "/api/appointments/confirm", headers: auth(token), payload: { holdId, symptoms: "Headache" } });
  if (c.statusCode !== 201) throw new Error(`booking failed ${c.statusCode} ${c.body}`);
  return JSON.parse(c.body).data.id;
}
function resched(token: string, id: string, holdId: string, expectedDate: string, expectedStart: string) {
  return app.inject({ method: "POST", url: `/api/appointments/${id}/reschedule`, headers: auth(token), payload: { holdId, expectedSlotDate: expectedDate, expectedSlotStartTime: expectedStart } });
}
const code = (r: { body: string }) => JSON.parse(r.body).error?.code;
const appt = (id: string) => prisma.appointment.findUnique({ where: { id } });
const events = (id: string) => prisma.calendarEvent.findMany({ where: { appointmentId: id } });
const notifs = (id: string) => prisma.notification.findMany({ where: { referenceId: id, type: "APPOINTMENT_RESCHEDULED" } });
const history = (id: string) => prisma.appointmentReschedule.findMany({ where: { appointmentId: id } });
async function unchanged(id: string, date: string, start: string): Promise<boolean> {
  const a = await appt(id);
  return !!a && a.status === "CONFIRMED" && a.slotDate.toISOString().startsWith(date) && a.slotStartTime === start;
}

async function runTests() {
  const d1 = futureMonday();
  const d2 = addDays(d1, 7);
  const d3 = addDays(d1, 14);
  const d4 = addDays(d1, 21);
  const d5 = addDays(d1, 28);
  const d6 = addDays(d1, 35);

  const created: CalendarEventData[] = [];
  const updated: Array<{ id: string; data: CalendarEventData }> = [];
  const deletedIds: string[] = [];
  let n = 0;
  let failUpdate = false;
  let onUpdate: (() => Promise<void>) | null = null;
  let onCreate: ((d: CalendarEventData) => Promise<void>) | null = null;
  const provider: CalendarProvider = {
    createEvent: async (d) => { if (onCreate) await onCreate(d); const id = `gcal-resched-${++n}`; created.push(d); return id; },
    deleteEvent: async (id) => { deletedIds.push(id); },
    updateEvent: async (id, data) => {
      if (onUpdate) { const f = onUpdate; onUpdate = null; await f(); }
      if (failUpdate) throw new Error("Google API down");
      updated.push({ id, data });
    },
  };
  setCalendarProvider(provider);

  // Bystander: pending calendar work belonging to a record OUTSIDE this test's
  // fixtures (stands in for local demo data). The scoped workers must never touch it.
  const bystander = await prisma.user.create({ data: { email: `${BYSTANDER}pat@t.dev`, passwordHash: "x", firstName: "B", lastName: "Y", role: "PATIENT" } });
  const bystanderAppt = await prisma.appointment.create({ data: { patientId: bystander.id, doctorProfileId, slotDate: utc(d6), slotStartTime: "11:30", slotEndTime: "12:00", status: "CONFIRMED" } });
  await prisma.calendarEvent.createMany({
    data: [
      { appointmentId: bystanderAppt.id, userId: bystander.id, syncStatus: "PENDING" },
      { appointmentId: bystanderAppt.id, userId: doctorUserId, syncStatus: "PENDING_UPDATE", googleEventId: "bystander-update" },
      { appointmentId: bystanderAppt.id, userId: adminId, syncStatus: "PENDING_DELETE", googleEventId: "bystander-delete" },
    ],
  });

  console.log("\n🧪 SUCCESSFUL RESCHEDULE");
  const a1 = await book(patientToken, d1, "09:00");
  await sleep(400); // let the fire-and-forget pre-visit summary finish
  await processPendingCalendarEvents(SCOPE);
  const evBefore = await events(a1);
  assert(evBefore.length === 2 && evBefore.every((e) => e.syncStatus === "SYNCED" && e.googleEventId), "0. Booking's calendar events are SYNCED before reschedule");
  const remoteIds = evBefore.map((e) => e.googleEventId!);
  const symptomBefore = await prisma.symptomSubmission.findUnique({ where: { appointmentId: a1 } });
  const preBefore = await prisma.preVisitSummary.findUnique({ where: { appointmentId: a1 } });
  assert(!!symptomBefore && !!preBefore, "0b. Symptom submission and pre-visit summary exist");

  const h1 = await hold(patientToken, d1, "10:00");
  const r1 = await resched(patientToken, a1, h1, d1, "09:00");
  assert(r1.statusCode === 200, "1. Patient can reschedule (200)");
  const body1 = JSON.parse(r1.body).data;
  assert(body1.status === "CONFIRMED" && body1.slotStartTime === "10:00" && body1.slotEndTime === "10:30", "1b. Same row updated in place, status stays CONFIRMED");
  assert(body1.id === a1 && body1.patient && body1.doctorProfile, "1c. Response uses the existing appointment structure");
  const av = await app.inject({ method: "GET", url: `/api/doctors/${doctorProfileId}/availability?date=${d1}`, headers: auth(patient2Token) });
  const slots = JSON.parse(av.body).data.slots.map((s: any) => s.startTime);
  assert(slots.includes("09:00"), "2. Original slot released");
  assert(!slots.includes("10:00"), "2b. New slot occupied");
  assert((await prisma.slotHold.findUnique({ where: { id: h1 } })) === null, "3. Hold consumed on success");
  const hist = await history(a1);
  assert(hist.length === 1 && hist[0].oldSlotStartTime === "09:00" && hist[0].newSlotStartTime === "10:00" && hist[0].newSlotEndTime === "10:30" && hist[0].actorId === patientId, "4. History records old slot, new slot and actor");
  assert(hist[0].oldSlotDate.toISOString().startsWith(d1) && hist[0].newSlotDate.toISOString().startsWith(d1), "4b. History records dates");
  const n1 = await notifs(a1);
  assert(n1.length === 2 && n1.some((x) => x.userId === patientId) && n1.some((x) => x.userId === doctorUserId), "5. Patient and doctor notified");
  assert(n1.every((x) => x.status === "PENDING" && x.body.includes("09:00") && x.body.includes("10:00")), "5b. Notifications queued in outbox with old and new times");
  const rsPatient = n1.find((x) => x.userId === patientId)!;
  const rsDoctor = n1.find((x) => x.userId === doctorUserId)!;
  assert(rsPatient.body.includes("Your appointment with Dr. D One has moved to a new time") && rsDoctor.body.includes("P One has rescheduled their appointment with you"), "5c. Patient and doctor emails name the other party and say the appointment moved");
  assert(n1.every((x) => x.body.includes("Previous appointment:") && x.body.includes("New appointment:") && x.body.includes("09:00 to 09:30") && x.body.includes("10:00 to 10:30")), "5d. Both emails show the previous and the new slot with start and end times");
  assert(n1.every((x) => x.body.includes(`Reference: ${a1}`) && x.body.includes("Asia/Kolkata")), "5e. Both emails include the reference and the time zone");
  assert(n1.every((x) => /^Appointment rescheduled: (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} \w{3} \d{4}, 10:00$/.test(x.subject)), "5f. Subject shows the new date and time");
  const symptomAfter = await prisma.symptomSubmission.findUnique({ where: { appointmentId: a1 } });
  const preAfter = await prisma.preVisitSummary.findUnique({ where: { appointmentId: a1 } });
  assert(symptomAfter?.id === symptomBefore?.id && preAfter?.id === preBefore?.id, "6. Symptom submission and pre-visit summary preserved");

  console.log("\n🧪 CALENDAR UPDATE");
  const evQueued = await events(a1);
  assert(evQueued.length === 2 && evQueued.every((e) => e.syncStatus === "PENDING_UPDATE" && remoteIds.includes(e.googleEventId!)), "7. Synced events queued as PENDING_UPDATE, remote ids kept");
  assert(updated.length === 0, "7b. No remote update inside the request");
  const up1 = await processPendingCalendarUpdates(SCOPE);
  assert(up1.updated >= 2, "8. Update pass processed the events");
  const mine = updated.filter((u) => remoteIds.includes(u.id));
  assert(mine.length === 2 && mine.every((u) => u.data.startDateTime === `${d1}T10:00:00` && u.data.endDateTime === `${d1}T10:30:00`), "8b. provider.updateEvent called with new times for both events");
  assert((await events(a1)).every((e) => e.syncStatus === "SYNCED" && remoteIds.includes(e.googleEventId!)), "8c. Events back to SYNCED, remote ids unchanged");
  const upCount = updated.length;
  await processPendingCalendarUpdates(SCOPE);
  assert(updated.length === upCount, "8d. Second pass does nothing (idempotent)");

  console.log("\n🧪 REPEATED REQUEST / STALE EXPECTED SLOT");
  const rRepeat = await resched(patientToken, a1, h1, d1, "09:00");
  assert(rRepeat.statusCode === 409 && code(rRepeat) === "APPOINTMENT_CHANGED", "9. Repeat with consumed hold and old expected slot returns 409 APPOINTMENT_CHANGED");
  assert((await history(a1)).length === 1 && (await notifs(a1)).length === 2, "9b. No duplicate history or notifications");
  const hStale = await hold(patientToken, d1, "10:30");
  const rStale = await resched(patientToken, a1, hStale, d1, "09:00");
  assert(rStale.statusCode === 409 && code(rStale) === "APPOINTMENT_CHANGED", "9c. Wrong expected slot rejected");
  assert((await prisma.slotHold.findUnique({ where: { id: hStale } })) !== null && (await appt(a1))!.slotStartTime === "10:00", "9d. Hold and appointment untouched");

  console.log("\n🧪 EVENTS NOT YET SYNCED");
  const a2 = await book(patientToken, d1, "11:00");
  const h2 = await hold(patientToken, d1, "11:30");
  const r2 = await resched(patientToken, a2, h2, d1, "11:00");
  assert(r2.statusCode === 200, "10. Reschedule with unsynced events succeeds");
  const ev2 = await events(a2);
  assert(ev2.every((e) => e.syncStatus === "PENDING" && e.googleEventId === null), "10b. Unsynced events stay PENDING with no remote id");
  const createdBefore = created.length;
  const updatedBefore = updated.length;
  await processPendingCalendarEvents(SCOPE);
  const newTimed = created.slice(createdBefore).filter((d) => d.startDateTime === `${d1}T11:30:00`);
  const oldTimed = created.slice(createdBefore).filter((d) => d.startDateTime === `${d1}T11:00:00`);
  assert(newTimed.length === 2 && oldTimed.length === 0, "10c. Creation uses the new appointment time");
  assert(updated.length === updatedBefore, "10d. No update call for events never created remotely");
  assert((await events(a2)).every((e) => e.syncStatus === "SYNCED" && e.googleEventId), "10e. Events SYNCED after creation");

  console.log("\n🧪 INVALID HOLDS");
  const a3 = await book(patientToken, d2, "09:00");
  const rBad = await resched(patientToken, a3, "not-a-uuid", d2, "09:00");
  assert(rBad.statusCode === 400, "11. Malformed hold id rejected (400)");
  const rNone = await resched(patientToken, a3, "00000000-0000-4000-8000-000000000099", d2, "09:00");
  assert(rNone.statusCode === 409 && code(rNone) === "HOLD_EXPIRED", "11b. Unknown hold rejected (409 HOLD_EXPIRED)");
  const expired = await prisma.slotHold.create({ data: { doctorProfileId, patientId, slotDate: utc(d2), slotStartTime: "09:30", slotEndTime: "10:00", expiresAt: new Date(Date.now() - 1000) } });
  const rExp = await resched(patientToken, a3, expired.id, d2, "09:00");
  assert(rExp.statusCode === 409 && code(rExp) === "HOLD_EXPIRED", "12. Expired hold rejected");
  const foreignHold = await hold(patient2Token, d2, "10:00");
  const rForeign = await resched(patientToken, a3, foreignHold, d2, "09:00");
  assert(rForeign.statusCode === 409 && code(rForeign) === "HOLD_EXPIRED", "13. Another patient's hold rejected");
  assert((await prisma.slotHold.findUnique({ where: { id: foreignHold } })) !== null, "13b. Foreign hold not consumed");
  const wrongDocHold = await hold(patientToken, d2, "09:00", doctor2ProfileId);
  const rWrongDoc = await resched(patientToken, a3, wrongDocHold, d2, "09:00");
  assert(rWrongDoc.statusCode === 409 && code(rWrongDoc) === "HOLD_DOCTOR_MISMATCH", "14. Hold for a different doctor rejected");
  assert((await prisma.slotHold.findUnique({ where: { id: wrongDocHold } })) !== null, "14b. Wrong-doctor hold not consumed");
  const sameHold = await prisma.slotHold.create({ data: { doctorProfileId, patientId, slotDate: utc(d2), slotStartTime: "09:00", slotEndTime: "09:30", expiresAt: new Date(Date.now() + 5 * 60_000) } });
  const rSame = await resched(patientToken, a3, sameHold.id, d2, "09:00");
  assert(rSame.statusCode === 409 && code(rSame) === "SAME_SLOT", "15. Hold on the current slot rejected (SAME_SLOT)");
  assert((await prisma.slotHold.findUnique({ where: { id: sameHold.id } })) !== null, "15b. Hold not consumed");
  assert(await unchanged(a3, d2, "09:00"), "16. Original appointment preserved after every failure");
  assert((await history(a3)).length === 0 && (await notifs(a3)).length === 0, "16b. No history or notifications from failures");
  assert((await events(a3)).every((e) => e.syncStatus === "PENDING"), "16c. Calendar events untouched by failures");

  console.log("\n🧪 OWNERSHIP AND ROLES");
  const hOwn = await hold(patient2Token, d2, "10:30");
  const rOther = await resched(patient2Token, a3, hOwn, d2, "09:00");
  assert(rOther.statusCode === 404, "17. Different patient gets 404");
  assert((await prisma.slotHold.findUnique({ where: { id: hOwn } })) !== null, "17b. Their hold is not consumed");
  const hMine = await hold(patientToken, d2, "11:00");
  const rDoctor = await resched(doctorToken, a3, hMine, d2, "09:00");
  assert(rDoctor.statusCode === 403, "18. Doctor cannot reschedule (403)");
  const rAdmin = await resched(adminToken, a3, hMine, d2, "09:00");
  assert(rAdmin.statusCode === 403, "18b. Admin cannot reschedule (403)");
  const rAnon = await app.inject({ method: "POST", url: `/api/appointments/${a3}/reschedule`, payload: { holdId: hMine, expectedSlotDate: d2, expectedSlotStartTime: "09:00" } });
  assert(rAnon.statusCode === 401, "18c. Unauthenticated gets 401");
  const rMissing = await resched(patientToken, "00000000-0000-4000-8000-000000000098", hMine, d2, "09:00");
  assert(rMissing.statusCode === 404, "18d. Unknown appointment gets 404");
  assert(await unchanged(a3, d2, "09:00"), "18e. Appointment unchanged");

  console.log("\n🧪 STATUS AND VISIT NOTE");
  const mk = (status: any, start: string) => prisma.appointment.create({ data: { patientId, doctorProfileId, slotDate: utc(d3), slotStartTime: start, slotEndTime: END[start], status } });
  const anyHold = "00000000-0000-4000-8000-000000000097";
  const completed = await mk("COMPLETED", "09:00");
  const rComp = await resched(patientToken, completed.id, anyHold, d3, "09:00");
  assert(rComp.statusCode === 409 && code(rComp) === "INVALID_STATUS", "19. COMPLETED appointment rejected");
  const aCancelled = await book(patientToken, d3, "09:30");
  await app.inject({ method: "POST", url: `/api/appointments/${aCancelled}/cancel`, headers: auth(patientToken) });
  const rCan = await resched(patientToken, aCancelled, anyHold, d3, "09:30");
  assert(rCan.statusCode === 409 && code(rCan) === "INVALID_STATUS", "19b. CANCELLED appointment rejected");
  const withNote = await mk("CONFIRMED", "10:00");
  await prisma.visitNote.create({ data: { appointmentId: withNote.id, doctorNotes: "Seen" } });
  const rNote = await resched(patientToken, withNote.id, anyHold, d3, "10:00");
  assert(rNote.statusCode === 409 && code(rNote) === "VISIT_NOTE_EXISTS", "20. Appointment with visit note rejected");
  assert(await unchanged(withNote.id, d3, "10:00"), "20b. Appointment with note unchanged");

  console.log("\n🧪 NEW SLOT CONFLICTS");
  const a6 = await book(patientToken, d5, "09:30");
  await book(patient2Token, d5, "10:00"); // another CONFIRMED appointment on the target slot
  const conflictHold = await prisma.slotHold.create({ data: { doctorProfileId, patientId, slotDate: utc(d5), slotStartTime: "10:00", slotEndTime: "10:30", expiresAt: new Date(Date.now() + 5 * 60_000) } });
  const rConf = await resched(patientToken, a6, conflictHold.id, d5, "09:30");
  assert(rConf.statusCode === 409 && code(rConf) === "SLOT_ALREADY_BOOKED", "21. Slot held by another CONFIRMED appointment rejected (SLOT_ALREADY_BOOKED)");
  assert(await unchanged(a6, d5, "09:30"), "21b. Original appointment preserved");
  assert((await prisma.slotHold.findUnique({ where: { id: conflictHold.id } })) !== null, "21c. Hold consumption rolled back");
  assert((await history(a6)).length === 0 && (await notifs(a6)).length === 0, "21d. No history or notifications");

  const a7 = await book(patientToken, d3, "11:00");
  const leaveHold = await hold(patientToken, d3, "11:30");
  await prisma.doctorLeave.create({ data: { doctorProfileId, startDate: utc(d3), endDate: utc(d3), reason: "Test", createdBy: adminId } });
  const rLeave = await resched(patientToken, a7, leaveHold, d3, "11:00");
  assert(rLeave.statusCode === 409 && code(rLeave) === "SLOT_UNAVAILABLE", "22. Slot on a leave date rejected");
  assert(await unchanged(a7, d3, "11:00"), "22b. Original appointment preserved");
  assert((await prisma.slotHold.findUnique({ where: { id: leaveHold } })) !== null && (await history(a7)).length === 0, "22c. Hold kept and no history");
  await prisma.doctorLeave.deleteMany({ where: { doctorProfileId } });

  console.log("\n🧪 SCHEDULE CHANGES AFTER A HOLD IS CREATED");
  const d7 = addDays(d1, 42);
  const spec3 = await prisma.specialisation.findFirstOrThrow({ where: { name: { startsWith: P } } });
  const doc3User = await prisma.user.create({ data: { email: `${P}doc3@t.dev`, passwordHash: await hashPassword("ValidPass123"), firstName: "D", lastName: "Three", role: "DOCTOR" } });
  const doc3 = await prisma.doctorProfile.create({ data: { userId: doc3User.id, specialisationId: spec3.id, qualifications: ["MD"], consultationDurationMin: 30 } });
  const hours3 = await prisma.doctorWorkingHour.create({ data: { doctorProfileId: doc3.id, dayOfWeek: "MONDAY", startTime: "09:00", endTime: "12:00", isActive: true } });
  const holdWith = async (start: string, end: string): Promise<string> => {
    const h = await app.inject({ method: "POST", url: "/api/appointments/hold", headers: auth(patientToken), payload: { doctorProfileId: doc3.id, slotDate: d7, slotStartTime: start, slotEndTime: end } });
    if (h.statusCode !== 201) throw new Error(`hold failed ${h.statusCode} ${h.body}`);
    return JSON.parse(h.body).data.id;
  };
  const a11 = (await prisma.appointment.create({ data: { patientId, doctorProfileId: doc3.id, slotDate: utc(d7), slotStartTime: "09:00", slotEndTime: "09:30", status: "CONFIRMED" } })).id;
  // All holds are created while the schedule is still 30-minute slots, 09:00-12:00
  const hDur45 = await holdWith("09:30", "10:00");
  const hDur60 = await holdWith("10:00", "10:30");
  const hShort = await holdWith("11:00", "11:30");
  const hShift = await holdWith("10:30", "11:00");
  const hOff = await holdWith("11:30", "12:00");
  const expectRejected = async (holdId: string, label: string) => {
    const rr = await resched(patientToken, a11, holdId, d7, "09:00");
    assert(rr.statusCode === 409 && code(rr) === "SLOT_UNAVAILABLE", `${label}: rejected with SLOT_UNAVAILABLE`);
    assert(await unchanged(a11, d7, "09:00"), `${label}: original appointment preserved`);
    assert((await prisma.slotHold.findUnique({ where: { id: holdId } })) !== null, `${label}: hold consumption rolled back`);
    assert((await history(a11)).length === 0 && (await notifs(a11)).length === 0, `${label}: no history or notifications`);
  };
  await prisma.doctorProfile.update({ where: { id: doc3.id }, data: { consultationDurationMin: 45 } });
  await expectRejected(hDur45, "28. Duration changed 30 to 45 (slot off the new grid)");
  await prisma.doctorProfile.update({ where: { id: doc3.id }, data: { consultationDurationMin: 60 } });
  await expectRejected(hDur60, "28b. Duration changed to 60 (start aligns, length no longer matches)");
  await prisma.doctorProfile.update({ where: { id: doc3.id }, data: { consultationDurationMin: 30 } });
  await prisma.doctorWorkingHour.update({ where: { id: hours3.id }, data: { endTime: "10:30" } });
  await expectRejected(hShort, "29. Working hours shortened (slot no longer inside)");
  await prisma.doctorWorkingHour.update({ where: { id: hours3.id }, data: { startTime: "09:15", endTime: "12:00" } });
  await expectRejected(hShift, "29b. Working-hour start shifted (slot misaligned with generated grid)");
  await prisma.doctorWorkingHour.update({ where: { id: hours3.id }, data: { startTime: "09:00", endTime: "12:00", isActive: false } });
  await expectRejected(hOff, "29c. Working day deactivated");
  // Positive control: a hold valid under the new schedule succeeds
  await prisma.doctorWorkingHour.update({ where: { id: hours3.id }, data: { isActive: true } });
  await prisma.doctorProfile.update({ where: { id: doc3.id }, data: { consultationDurationMin: 45 } });
  // The rejected holds above are still active and now count as busy ranges
  // (09:30–10:00 and 10:00–10:30 overlap 09:45–10:30), so release them first.
  await prisma.slotHold.deleteMany({ where: { id: { in: [hDur45, hDur60, hShort, hShift, hOff] } } });
  const hNew = await holdWith("09:45", "10:30");
  const rOk = await resched(patientToken, a11, hNew, d7, "09:00");
  assert(rOk.statusCode === 200, "30. Slot valid under the current schedule is accepted");
  const a11After = (await appt(a11))!;
  assert(a11After.slotStartTime === "09:45" && a11After.slotEndTime === "10:30", "30b. Appointment takes the new 45-minute slot");

  console.log("\n🧪 CONCURRENT RESCHEDULES");
  const a4 = await book(patientToken, d4, "09:00");
  const hA = await hold(patientToken, d4, "09:30");
  const hB = await hold(patientToken, d4, "10:00");
  const [c1, c2] = await Promise.all([resched(patientToken, a4, hA, d4, "09:00"), resched(patientToken, a4, hB, d4, "09:00")]);
  const codes = [c1.statusCode, c2.statusCode].sort();
  assert(codes[0] === 200 && codes[1] === 409, "23. Exactly one concurrent reschedule wins");
  const loser = c1.statusCode === 409 ? c1 : c2;
  assert(code(loser) === "APPOINTMENT_CHANGED", "23b. Loser gets APPOINTMENT_CHANGED");
  const finalA4 = (await appt(a4))!;
  const winnerStart = c1.statusCode === 200 ? "09:30" : "10:00";
  assert(finalA4.slotStartTime === winnerStart, "23c. Appointment holds the winner's slot");
  assert((await history(a4)).length === 1 && (await notifs(a4)).length === 2, "23d. One history row and one notification pair");
  const loserHold = c1.statusCode === 409 ? hA : hB;
  assert((await prisma.slotHold.findUnique({ where: { id: loserHold } })) !== null, "23e. Loser's hold not consumed");

  console.log("\n🧪 RESCHEDULE RACING WITH CANCELLATION");
  let raceOk = true;
  let raceDetail = "";
  const raceCases: Array<[string, string, string, string]> = [[d4, "10:30", d4, "11:00"], [d4, "11:30", d5, "11:30"]];
  for (const [date, start, newDate, newStart] of raceCases) {
    const id = await book(patientToken, date, start);
    const hh = await hold(patientToken, newDate, newStart);
    const [rr, rc] = await Promise.all([
      resched(patientToken, id, hh, date, start),
      app.inject({ method: "POST", url: `/api/appointments/${id}/cancel`, headers: auth(patientToken) }),
    ]);
    const final = (await appt(id))!;
    const hist2 = await history(id);
    const evs = await events(id);
    if (rc.statusCode !== 200 || final.status !== "CANCELLED") { raceOk = false; raceDetail += ` cancel=${rc.statusCode}/${final.status}`; }
    if (rr.statusCode === 200) {
      if (hist2.length !== 1 || final.slotStartTime !== newStart) { raceOk = false; raceDetail += " resched-ok-inconsistent"; }
    } else if (rr.statusCode !== 409 || code(rr) !== "INVALID_STATUS" || hist2.length !== 0 || final.slotStartTime !== start) {
      raceOk = false; raceDetail += ` resched=${rr.statusCode}/${code(rr)}`;
    }
    if (evs.some((e) => e.syncStatus === "PENDING_UPDATE")) { raceOk = false; raceDetail += " stale-PENDING_UPDATE"; }
  }
  assert(raceOk, `24. Cancel racing reschedule leaves a consistent state${raceDetail}`);

  console.log("\n🧪 UPDATE FAILURE, RETRY AND STALE-WRITE GUARD");
  const a8 = await book(patientToken, d5, "10:30");
  await processPendingCalendarEvents(SCOPE);
  const h8 = await hold(patientToken, d5, "11:00");
  await resched(patientToken, a8, h8, d5, "10:30");
  failUpdate = true;
  const f1 = await processPendingCalendarUpdates(SCOPE);
  assert(f1.failed >= 2, "25. Failed updates are reported");
  const ev8 = await events(a8);
  assert(ev8.every((e) => e.syncStatus === "PENDING_UPDATE" && e.googleEventId && e.retryCount === 1 && e.errorMessage), "25b. Stays PENDING_UPDATE with error and retryCount recorded");
  const f2 = await processPendingCalendarUpdates(SCOPE);
  assert(f2.failed === 0 && (await events(a8)).every((e) => e.retryCount === 1), "25c. Backoff prevents immediate retry");
  failUpdate = false;
  await prisma.calendarEvent.updateMany({ where: { appointmentId: a8 }, data: { lastSyncAt: new Date(Date.now() - 10 * 60_000) } });
  await processPendingCalendarUpdates(SCOPE);
  assert((await events(a8)).every((e) => e.syncStatus === "SYNCED"), "25d. Retry succeeds after backoff");

  const a9 = await book(patientToken, d6, "09:00");
  await processPendingCalendarEvents(SCOPE);
  const h9 = await hold(patientToken, d6, "09:30");
  await resched(patientToken, a9, h9, d6, "09:00");
  onUpdate = async () => { await prisma.calendarEvent.updateMany({ where: { appointmentId: a9 }, data: { errorMessage: "second reschedule" } }); };
  await processPendingCalendarUpdates(SCOPE);
  assert((await events(a9)).every((e) => e.syncStatus === "PENDING_UPDATE"), "26. Row changed during update is not marked SYNCED (stale write prevented)");
  await processPendingCalendarUpdates(SCOPE);
  assert((await events(a9)).every((e) => e.syncStatus === "SYNCED"), "26b. Next pass syncs the latest data");

  console.log("\n🧪 RESCHEDULE DURING EVENT CREATION");
  const a10 = await book(patientToken, d6, "10:00");
  const h10 = await hold(patientToken, d6, "10:30");
  let fired = false;
  onCreate = async (d) => {
    if (!fired && d.startDateTime === `${d6}T10:00:00`) {
      fired = true;
      const rr = await resched(patientToken, a10, h10, d6, "10:00");
      if (rr.statusCode !== 200) throw new Error("race reschedule failed");
    }
  };
  await processPendingCalendarEvents(SCOPE);
  onCreate = null;
  const ev10 = await events(a10);
  assert(fired && ev10.every((e) => e.syncStatus === "PENDING_UPDATE" && e.googleEventId), "27. Event created with stale times is kept and queued for update");
  const updBefore = updated.length;
  await processPendingCalendarUpdates(SCOPE);
  const newest = updated.slice(updBefore).filter((u) => u.data.startDateTime === `${d6}T10:30:00`);
  assert(newest.length === 2 && (await events(a10)).every((e) => e.syncStatus === "SYNCED"), "27b. Update pass pushes the new time");

  console.log("\n🧪 TEST ISOLATION");
  const bys = await events(bystanderAppt.id);
  const byStatus = (s: string) => bys.find((e) => e.syncStatus === s);
  assert(bys.length === 3 && !!byStatus("PENDING") && byStatus("PENDING")!.googleEventId === null, "31. Other records' PENDING events were not created remotely");
  assert(byStatus("PENDING_UPDATE")?.googleEventId === "bystander-update" && !updated.some((u) => u.id === "bystander-update"), "31b. Other records' PENDING_UPDATE events were not updated");
  assert(byStatus("PENDING_DELETE")?.googleEventId === "bystander-delete" && !deletedIds.includes("bystander-delete"), "31c. Other records' PENDING_DELETE events were not deleted");
  assert(!created.some((d) => d.startDateTime === `${d6}T11:30:00`), "31d. No remote event was created for other records");
}

async function run() {
  console.log("══════════════════════════════════════════════════");
  console.log("  Appointment Rescheduling Tests");
  console.log("══════════════════════════════════════════════════");
  try { await setup(); await runTests(); } catch (e) { console.error("\n💥", e); failed++; } finally {
    await sleep(500);
    await cleanup(); await app.close(); await prisma.$disconnect();
  }
  console.log(`\n══════════════════════════════════════════════════`);
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length) failures.forEach((f) => console.log(`    - ${f}`));
  console.log("══════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}
run();
