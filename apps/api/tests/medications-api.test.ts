/**
 * Patient medication list API tests (GET /api/medications).
 *
 * Fixtures are synthetic local rows under a test-only email prefix, removed at the
 * start and end of the run. No reminder worker runs, no email is sent.
 *
 * Run: pnpm --filter @healthcare/api test:medications-api
 */
import Fastify, { type FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { authRoutes } from "../src/auth/auth.routes.js";
import { medicationRoutes } from "../src/medications/medication.routes.js";
import { hashPassword } from "../src/auth/password.js";
import { FREQUENCY_TIMES, scheduleTimesFor } from "../src/medications/frequency-times.js";
import { FREQUENCY_TIMES as JOB_FREQUENCY_TIMES } from "../src/jobs/medication-reminder.job.js";
import { computeMedicationStatus, listPatientMedications } from "../src/medications/medication.service.js";
import { getClinicDate } from "../src/scheduling/clinic-time.js";

const prisma = new PrismaClient();

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.JWT_SECRET = "dev-only-secret-change-in-production-min16chars";
process.env.JWT_EXPIRES_IN = "1h";
process.env.NODE_ENV = "test";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) {
  if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); }
}

const P = "m30t_";
const SECRET_LLM = "RAW-LLM-SECRET-TEXT";
const SECRET_ERROR = "smtp-secret-failure";
const utcDate = (s: string) => new Date(`${s}T00:00:00.000Z`);
const addDays = (date: string, n: number) => { const d = utcDate(date); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
/** Instant of a Kolkata wall-clock time, computed independently of the code under test (IST = UTC+5:30). */
const ist = (date: string, hhmm: string) => {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mm) - 330 * 60_000);
};

type Frequency = "ONCE_DAILY" | "TWICE_DAILY" | "THREE_TIMES_DAILY" | "EVERY_8_HOURS" | "EVERY_12_HOURS";

async function cleanup() {
  const own = { appointment: { patient: { email: { startsWith: P } } } };
  await prisma.notification.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.medicationReminder.deleteMany({ where: { medication: { prescription: { visitNote: own } } } });
  await prisma.medication.deleteMany({ where: { prescription: { visitNote: own } } });
  await prisma.prescription.deleteMany({ where: { visitNote: own } });
  await prisma.postVisitSummary.deleteMany({ where: { visitNote: own } });
  await prisma.visitNote.deleteMany({ where: own });
  await prisma.appointment.deleteMany({ where: { patient: { email: { startsWith: P } } } });
  await prisma.doctorProfile.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
  await prisma.specialisation.deleteMany({ where: { name: { startsWith: P } } });
}

let app: FastifyInstance;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};
const medIds: Record<string, string> = {};
let TODAY = "";

async function login(email: string): Promise<string> {
  const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: "ValidPass123" } });
  return JSON.parse(r.body).data.token;
}
const get = (url: string, token?: string) => app.inject({ method: "GET", url, headers: token ? { authorization: `Bearer ${token}` } : {} });

async function mkAppointment(patientId: string, doctorProfileId: string, date: string, start: string) {
  const appt = await prisma.appointment.create({ data: { patientId, doctorProfileId, slotDate: utcDate(date), slotStartTime: start, slotEndTime: start.replace(/^(\d\d):(\d\d)$/, (_, h, m) => `${h}:${String(Number(m) + 20).padStart(2, "0")}`), status: "COMPLETED" } });
  const note = await prisma.visitNote.create({ data: { appointmentId: appt.id, doctorNotes: "synthetic clinical note that must never be returned" } });
  return { appt, note };
}
const mkMed = (prescriptionId: string, o: { name: string; frequency: Frequency; start: string; end: string; isActive?: boolean; instructions?: string | null }) =>
  prisma.medication.create({
    data: { prescriptionId, name: o.name, dosage: "10mg", frequency: o.frequency, duration: "7 days", instructions: o.instructions ?? null, startDate: utcDate(o.start), endDate: utcDate(o.end), isActive: o.isActive ?? true },
  });
const mkReminder = async (o: { medicationId: string; patientId: string; date: string; time: string; notification?: { userId: string; status: "PENDING" | "SENT" | "FAILED"; sentAt?: Date; readAt?: Date; errorMessage?: string; attempts?: number } | null; notificationId?: string | null }) => {
  let notificationId: string | null = o.notificationId ?? null;
  if (o.notification) {
    const n = await prisma.notification.create({
      data: { userId: o.notification.userId, type: "MEDICATION_REMINDER", subject: "CareSync — Medication Reminder", body: "You have a medication reminder due now.", status: o.notification.status, sentAt: o.notification.sentAt ?? null, readAt: o.notification.readAt ?? null, errorMessage: o.notification.errorMessage ?? null, attempts: o.notification.attempts ?? 0 },
    });
    notificationId = n.id;
  }
  const r = await prisma.medicationReminder.create({ data: { medicationId: o.medicationId, patientId: o.patientId, scheduledDate: utcDate(o.date), scheduledTime: o.time, notificationId } });
  return { reminder: r, notificationId };
};

async function setup() {
  await cleanup();
  TODAY = getClinicDate();
  const hash = await hashPassword("ValidPass123");
  const mkUser = (name: string, role: "PATIENT" | "DOCTOR" | "ADMIN", first = name, last = "T") =>
    prisma.user.create({ data: { email: `${P}${name}@t.dev`, passwordHash: hash, firstName: first, lastName: last, role } });

  const spec = await prisma.specialisation.create({ data: { name: `${P}Spec` } });
  const doctor = await mkUser("doc", "DOCTOR", "Dana", "Doc");
  const profile = await prisma.doctorProfile.create({ data: { userId: doctor.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } });
  const patientA = await mkUser("pata", "PATIENT");
  const patientB = await mkUser("patb", "PATIENT");
  const patientEmpty = await mkUser("empty", "PATIENT");
  const patientTz = await mkUser("tz", "PATIENT");
  await mkUser("admin", "ADMIN");
  ids.patientA = patientA.id;
  ids.patientB = patientB.id;

  // Patient A: appointment 1 with TWO prescriptions, appointment 2 with one
  const a1 = await mkAppointment(patientA.id, profile.id, "2026-01-05", "09:00");
  await prisma.postVisitSummary.create({ data: { visitNoteId: a1.note.id, patientExplanation: "ok", rawLlmResponse: SECRET_LLM, llmProvider: "mock" } });
  const rx1 = await prisma.prescription.create({ data: { visitNoteId: a1.note.id, instructions: "Take with water" } });
  const rx2 = await prisma.prescription.create({ data: { visitNoteId: a1.note.id, instructions: null } });
  const a2 = await mkAppointment(patientA.id, profile.id, "2026-01-06", "09:00");
  const rx3 = await prisma.prescription.create({ data: { visitNoteId: a2.note.id, instructions: "Second visit plan" } });

  const m = async (key: string, prescriptionId: string, o: Parameters<typeof mkMed>[1]) => { medIds[key] = (await mkMed(prescriptionId, o)).id; };
  await m("active", rx1.id, { name: "A-Active", frequency: "TWICE_DAILY", start: addDays(TODAY, -2), end: addDays(TODAY, 5), instructions: "after food" });
  await m("startToday", rx1.id, { name: "A-StartsToday", frequency: "ONCE_DAILY", start: TODAY, end: addDays(TODAY, 1) });
  await m("endToday", rx1.id, { name: "A-EndsToday", frequency: "THREE_TIMES_DAILY", start: addDays(TODAY, -3), end: TODAY });
  await m("upcoming", rx1.id, { name: "A-Upcoming", frequency: "EVERY_8_HOURS", start: addDays(TODAY, 1), end: addDays(TODAY, 8) });
  await m("completed", rx2.id, { name: "A-Completed", frequency: "EVERY_12_HOURS", start: addDays(TODAY, -10), end: addDays(TODAY, -1) });
  await m("inactive", rx2.id, { name: "A-Inactive", frequency: "ONCE_DAILY", start: addDays(TODAY, -1), end: addDays(TODAY, 3), isActive: false });
  await m("otherVisit", rx3.id, { name: "A-OtherVisit", frequency: "ONCE_DAILY", start: addDays(TODAY, -1), end: addDays(TODAY, 2) });

  // Patient B: one private medication with its own reminder
  const b1 = await mkAppointment(patientB.id, profile.id, "2026-01-05", "10:00");
  const rxB = await prisma.prescription.create({ data: { visitNoteId: b1.note.id, instructions: "B private prescription note" } });
  await m("bMed", rxB.id, { name: "B-PrivateMed", frequency: "ONCE_DAILY", start: addDays(TODAY, -1), end: addDays(TODAY, 5) });
  const bRem = await mkReminder({ medicationId: medIds.bMed, patientId: patientB.id, date: TODAY, time: "08:00", notification: { userId: patientB.id, status: "SENT", sentAt: new Date() } });
  ids.bNotification = bRem.notificationId!;

  // Reminder fixtures for A
  const t = Date.now();
  // active: older SENT, newer FAILED -> latest is FAILED
  await mkReminder({ medicationId: medIds.active, patientId: patientA.id, date: addDays(TODAY, -1), time: "08:00", notification: { userId: patientA.id, status: "SENT", sentAt: new Date(t - 86_400_000) } });
  const failed = await mkReminder({ medicationId: medIds.active, patientId: patientA.id, date: TODAY, time: "20:00", notification: { userId: patientA.id, status: "FAILED", errorMessage: SECRET_ERROR, attempts: 3 } });
  ids.failedNotification = failed.notificationId!;
  // startToday: PENDING
  const pending = await mkReminder({ medicationId: medIds.startToday, patientId: patientA.id, date: TODAY, time: "08:00", notification: { userId: patientA.id, status: "PENDING" } });
  ids.pendingNotification = pending.notificationId!;
  // endToday: SENT and read, two reminders on the same day (latest time wins)
  await mkReminder({ medicationId: medIds.endToday, patientId: patientA.id, date: TODAY, time: "08:00", notification: { userId: patientA.id, status: "FAILED", errorMessage: SECRET_ERROR } });
  const sent = await mkReminder({ medicationId: medIds.endToday, patientId: patientA.id, date: TODAY, time: "14:00", notification: { userId: patientA.id, status: "SENT", sentAt: new Date(t - 3_600_000), readAt: new Date(t - 1_800_000) } });
  ids.sentNotification = sent.notificationId!;
  // inactive: reminder whose notification belongs to ANOTHER patient -> must not be reported
  await mkReminder({ medicationId: medIds.inactive, patientId: patientA.id, date: TODAY, time: "08:00", notificationId: ids.bNotification });
  // upcoming: reminder row without a notification link -> nothing to report
  await mkReminder({ medicationId: medIds.upcoming, patientId: patientA.id, date: TODAY, time: "06:00", notificationId: null });
  // completed and otherVisit: no reminder rows at all

  // Patient with a medication that begins on a fixed clinic date (for the time-zone tests)
  const tz = await mkAppointment(patientTz.id, profile.id, "2026-01-07", "09:00");
  const rxTz = await prisma.prescription.create({ data: { visitNoteId: tz.note.id } });
  await m("tzMed", rxTz.id, { name: "TZ-OneDay", frequency: "ONCE_DAILY", start: "2026-06-11", end: "2026-06-11" });
  ids.patientTz = patientTz.id;
  ids.patientEmpty = patientEmpty.id;

  app = Fastify({ logger: false });
  await app.register(authRoutes);
  await app.register(medicationRoutes);
  await app.ready();
  for (const name of ["pata", "patb", "empty", "tz", "doc", "admin"]) tokens[name] = await login(`${P}${name}@t.dev`);
}

const listOf = async (token: string, url = "/api/medications") => {
  const res = await get(url, token);
  return { status: res.statusCode, body: res.body, data: res.statusCode === 200 ? (JSON.parse(res.body).data as any) : null };
};
const byName = (data: any, name: string) => data.medications.find((x: any) => x.name === name);

function collectKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => collectKeys(v, out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) { out.add(k); collectKeys(v, out); }
  return out;
}

async function testAccess() {
  console.log("\n🧪 A. AUTHENTICATION AND OWNERSHIP");
  assert((await get("/api/medications")).statusCode === 401, "1. Unauthenticated request is rejected (401)");
  assert((await get("/api/medications", tokens.doc)).statusCode === 403, "2. A doctor cannot use the patient endpoint (403)");
  assert((await get("/api/medications", tokens.admin)).statusCode === 403, "3. An admin cannot use the patient endpoint (403)");
  const a = await listOf(tokens.pata);
  assert(a.status === 200, "4. A patient gets their medications (200)");
  const names = a.data.medications.map((x: any) => x.name).sort();
  assert(names.join() === ["A-Active", "A-Completed", "A-EndsToday", "A-Inactive", "A-OtherVisit", "A-StartsToday", "A-Upcoming"].join(), "5. Patient A sees exactly their seven medications");
  assert(!a.body.includes("B-PrivateMed") && !a.body.includes("B private prescription note"), "6. Patient A sees nothing of patient B");
  const b = await listOf(tokens.patb);
  assert(b.data.medications.length === 1 && b.data.medications[0].name === "B-PrivateMed", "7. Patient B sees only their own medication");
  assert(!b.body.includes("A-Active") && !b.body.includes("Take with water"), "8. Patient B sees nothing of patient A");
  const spoof = await listOf(tokens.pata, `/api/medications?patientId=${ids.patientB}&userId=${ids.patientB}`);
  assert(spoof.status === 200 && spoof.data.medications.length === 7 && !spoof.body.includes("B-PrivateMed"), "9. A patient id sent in the request is ignored");
  const empty = await listOf(tokens.empty);
  assert(empty.status === 200 && Array.isArray(empty.data.medications) && empty.data.medications.length === 0, "10. A patient with no prescriptions gets an empty list");
  assert(typeof empty.data.clinicDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(empty.data.clinicDate) && typeof empty.data.timeZone === "string", "11. The empty response still carries the clinic date and time zone");
}

async function testTraversal() {
  console.log("\n🧪 B. RELATIONSHIP TRAVERSAL");
  const a = (await listOf(tokens.pata)).data;
  const active = byName(a, "A-Active");
  assert(active.prescription.instructions === "Take with water", "1. Medication carries its prescription instructions");
  assert(byName(a, "A-Completed") !== undefined && byName(a, "A-Completed").prescription.instructions === null, "2. A second prescription on the same visit is included (null instructions)");
  assert(byName(a, "A-OtherVisit").prescription.instructions === "Second visit plan", "3. A prescription from a different appointment is included");
  assert(active.appointment.date === "2026-01-05" && byName(a, "A-OtherVisit").appointment.date === "2026-01-06", "4. Each medication shows its own appointment date");
  assert(active.appointment.doctorName === "Dr. Dana Doc", "5. The doctor display name is returned");
  assert(active.instructions === "after food" && byName(a, "A-StartsToday").instructions === null, "6. Medication instructions are returned (null when absent)");
  assert(active.dosage === "10mg" && active.duration === "7 days" && active.frequency === "TWICE_DAILY", "7. Name, dosage, frequency and duration are returned");
  assert(active.startDate === addDays(TODAY, -2) && active.endDate === addDays(TODAY, 5), "8. Start and end dates are plain clinic dates (YYYY-MM-DD)");
  assert(typeof active.prescription.createdAt === "string" && !Number.isNaN(Date.parse(active.prescription.createdAt)), "9. The prescription creation time is an ISO timestamp");
}

async function testStatus() {
  console.log("\n🧪 C. STATUS CALCULATION");
  const a = (await listOf(tokens.pata)).data;
  assert(a.clinicDate === TODAY, "1. The response reports the clinic date it used");
  assert(byName(a, "A-Active").status === "ACTIVE", "2. A medication inside its range is ACTIVE");
  assert(byName(a, "A-StartsToday").status === "ACTIVE", "3. A medication starting today is ACTIVE (inclusive start)");
  assert(byName(a, "A-EndsToday").status === "ACTIVE", "4. A medication ending today is ACTIVE (inclusive end)");
  assert(byName(a, "A-Upcoming").status === "UPCOMING", "5. A medication starting tomorrow is UPCOMING");
  assert(byName(a, "A-Completed").status === "COMPLETED", "6. A medication that ended yesterday is COMPLETED");
  assert(byName(a, "A-Inactive").status === "INACTIVE", "7. A medication switched off is INACTIVE even inside its dates");
  const order = a.medications.map((x: any) => x.status);
  const rank: Record<string, number> = { ACTIVE: 0, UPCOMING: 1, COMPLETED: 2, INACTIVE: 3 };
  assert(order.every((s: string, i: number) => i === 0 || rank[order[i - 1]] <= rank[s]), "8. The list is ordered Active, Upcoming, Completed, Inactive");

  // Clinic date versus UTC date: Kolkata is 5h30 ahead of UTC
  const day = "2026-06-11";
  const justAfterMidnight = ist(day, "00:30"); // still 2026-06-10 in UTC
  assert(justAfterMidnight.toISOString().slice(0, 10) === "2026-06-10", "9. (setup) 00:30 IST on the 11th is still the 10th in UTC");
  const s1 = await listPatientMedications(ids.patientTz, { now: justAfterMidnight, timeZone: "Asia/Kolkata" });
  assert(s1.clinicDate === day && s1.medications[0].status === "ACTIVE", "10. Just after clinic midnight the medication is ACTIVE (a UTC date would say UPCOMING)");
  const s2 = await listPatientMedications(ids.patientTz, { now: ist("2026-06-10", "23:59"), timeZone: "Asia/Kolkata" });
  assert(s2.medications[0].status === "UPCOMING", "11. One minute before clinic midnight it is still UPCOMING");
  const s3 = await listPatientMedications(ids.patientTz, { now: ist("2026-06-12", "00:05"), timeZone: "Asia/Kolkata" });
  assert(s3.clinicDate === "2026-06-12" && s3.medications[0].status === "COMPLETED", "12. Just after the next clinic midnight it is COMPLETED (a UTC date would still say ACTIVE)");
  const s4 = await listPatientMedications(ids.patientTz, { now: new Date("2026-06-11T12:00:00Z"), timeZone: "America/Los_Angeles" });
  assert(s4.clinicDate === "2026-06-11" && s4.timeZone === "America/Los_Angeles" && s4.medications[0].status === "ACTIVE", "13. The status follows whichever clinic time zone is configured");
  assert(computeMedicationStatus({ isActive: true, startDate: "2026-06-11", endDate: "2026-06-11" }, "2026-06-11") === "ACTIVE", "14. A one-day medication is ACTIVE on its day");
  assert(computeMedicationStatus({ isActive: false, startDate: "2026-06-01", endDate: "2026-06-30" }, "2026-06-11") === "INACTIVE", "15. INACTIVE overrides the date range");
}

async function testSchedule() {
  console.log("\n🧪 D. SCHEDULE TIMES");
  const a = (await listOf(tokens.pata)).data;
  const expected: Record<string, string[]> = {
    "A-StartsToday": ["08:00"],
    "A-Active": ["08:00", "20:00"],
    "A-EndsToday": ["08:00", "14:00", "20:00"],
    "A-Upcoming": ["06:00", "14:00", "22:00"],
    "A-Completed": ["08:00", "20:00"],
  };
  for (const [name, times] of Object.entries(expected)) {
    assert(JSON.stringify(byName(a, name).scheduleTimes) === JSON.stringify(times), `1. ${byName(a, name).frequency} gives ${times.join(", ")}`);
  }
  assert(Object.keys(FREQUENCY_TIMES).every((f) => JSON.stringify(scheduleTimesFor(f)) === JSON.stringify(FREQUENCY_TIMES[f])), "2. scheduleTimesFor matches the shared mapping for every frequency");
  assert(JOB_FREQUENCY_TIMES === FREQUENCY_TIMES, "3. The reminder job and the API use the very same mapping (not a copy)");
  const copy = scheduleTimesFor("ONCE_DAILY");
  copy.push("23:59");
  assert(FREQUENCY_TIMES.ONCE_DAILY.length === 1, "4. Callers cannot change the shared mapping");
  assert(JSON.stringify(scheduleTimesFor("SOMETHING_NEW")) === JSON.stringify(["08:00"]), "5. An unknown frequency falls back to 08:00 like the job");
}

async function testReminders() {
  console.log("\n🧪 E. REMINDER DELIVERY STATE");
  const a = (await listOf(tokens.pata)).data;
  const failedRem = byName(a, "A-Active").latestReminder;
  assert(failedRem && failedRem.deliveryStatus === "FAILED", "1. The latest reminder wins: an older SENT one is superseded by a newer FAILED one");
  assert(failedRem.scheduledDate === TODAY && failedRem.scheduledTime === "20:00" && failedRem.sentAt === null, "2. The reminder shows its clinic date and time, and no sent time when it failed");
  assert(byName(a, "A-StartsToday").latestReminder?.deliveryStatus === "PENDING", "3. A queued reminder is PENDING");
  const sent = byName(a, "A-EndsToday").latestReminder;
  assert(sent && sent.deliveryStatus === "SENT" && sent.scheduledTime === "14:00", "4. Of two reminders on one day, the later time wins, and it is SENT");
  assert(typeof sent.sentAt === "string" && typeof sent.readAt === "string", "5. A sent reminder carries its sent and read timestamps");
  assert(byName(a, "A-Completed").latestReminder === null && byName(a, "A-OtherVisit").latestReminder === null, "6. A medication with no reminder record has latestReminder null");
  assert(byName(a, "A-Upcoming").latestReminder === null, "7. A reminder row without a notification link reports null");
  assert(byName(a, "A-Inactive").latestReminder === null, "8. A reminder pointing at another patient's notification reports null");
  const b = (await listOf(tokens.patb)).data;
  assert(b.medications[0].latestReminder?.deliveryStatus === "SENT", "9. Patient B's own reminder is reported to patient B");
  assert(!JSON.stringify(a).includes(ids.bNotification), "10. Patient B's notification never appears in patient A's data");
}

async function testPrivacy() {
  console.log("\n🧪 F. NO SENSITIVE OR INTERNAL FIELDS");
  const a = await listOf(tokens.pata);
  const keys = collectKeys(a.data);
  for (const forbidden of ["patientId", "userId", "notificationId", "prescriptionId", "visitNoteId", "rawLlmResponse", "errorMessage", "attempts", "maxAttempts", "lastAttemptAt", "doctorNotes", "diagnosis", "passwordHash", "email"]) {
    assert(!keys.has(forbidden), `1. The response has no '${forbidden}' field`);
  }
  assert(!a.body.includes(ids.patientA) && !a.body.includes(ids.patientB), "2. No patient id appears in the response");
  for (const id of [ids.failedNotification, ids.pendingNotification, ids.sentNotification]) assert(!a.body.includes(id), "3. No notification id appears in the response");
  assert(!a.body.includes(SECRET_LLM), "4. The raw LLM response is never returned");
  assert(!a.body.includes(SECRET_ERROR), "5. Notification delivery errors are never returned");
  assert(!a.body.includes("must never be returned"), "6. Visit notes are never returned");
  const med = a.data.medications[0];
  const expectedKeys = ["appointment", "dosage", "duration", "endDate", "frequency", "id", "instructions", "isActive", "latestReminder", "name", "prescription", "scheduleTimes", "startDate", "status"];
  assert(Object.keys(med).sort().join() === expectedKeys.join(), "7. A medication has exactly the documented fields");
  assert(Object.keys(a.data).sort().join() === "clinicDate,medications,timeZone", "8. The response has exactly clinicDate, timeZone and medications");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Patient Medication API Tests");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    await setup();
    await testAccess();
    await testTraversal();
    await testStatus();
    await testSchedule();
    await testReminders();
    await testPrivacy();
  } catch (error) {
    console.error("\n💥 Unexpected error:", error);
    failed++;
  } finally {
    console.log("\n📋 Cleaning up...");
    await cleanup();
    await app?.close();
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
