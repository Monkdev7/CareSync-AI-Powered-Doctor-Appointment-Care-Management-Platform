/**
 * Visit completion and post-visit summary workflow tests.
 *
 * - Creating a visit note marks a CONFIRMED appointment COMPLETED in the same transaction.
 * - Cancelled appointments and duplicate notes are refused without side effects.
 * - The post-visit summary is generated after a note (even with no prescription),
 *   refreshed in place when a prescription is added, and its failures never affect
 *   the note or the appointment.
 *
 * Fixtures are synthetic rows under a test-only prefix, removed before and after.
 * The LLM is the in-process mock provider (no network). No email, no workers.
 *
 * Run: pnpm --filter @healthcare/api test:visit-completion
 */
import Fastify, { type FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { authRoutes } from "../src/auth/auth.routes.js";
import { visitRoutes } from "../src/visits/visit.routes.js";
import { appointmentRoutes } from "../src/appointments/appointment.routes.js";
import { hashPassword } from "../src/auth/password.js";
import { getLLMProvider, resetLLMProvider } from "../src/llm/llm.service.js";
import { generatePostVisitSummary } from "../src/llm/post-visit-summary.js";

const prisma = new PrismaClient();

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.JWT_SECRET = "dev-only-secret-change-in-production-min16chars";
process.env.JWT_EXPIRES_IN = "1h";
process.env.NODE_ENV = "test";
process.env.LLM_PROVIDER = "mock"; // never a network provider in this test

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) {
  if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); }
}

let unhandled = 0;
process.on("unhandledRejection", () => { unhandled++; });

const P = "m31t_";
const TRIGGERS = ["m31_fail_appt_trg ON \"Appointment\"", "m31_fail_summary_trg ON \"PostVisitSummary\""];
const FUNCTIONS = ["m31_fail_appt()", "m31_fail_summary()"];
const utcDate = (s: string) => new Date(`${s}T00:00:00.000Z`);

async function dropTriggers() {
  for (const t of TRIGGERS) await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${t}`);
  for (const f of FUNCTIONS) await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${f}`);
}

async function cleanup() {
  await dropTriggers();
  const own = { appointment: { patient: { email: { startsWith: P } } } };
  await prisma.postVisitSummary.deleteMany({ where: { visitNote: own } });
  await prisma.medication.deleteMany({ where: { prescription: { visitNote: own } } });
  await prisma.prescription.deleteMany({ where: { visitNote: own } });
  await prisma.visitNote.deleteMany({ where: own });
  await prisma.preVisitSummary.deleteMany({ where: own });
  await prisma.notification.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.calendarEvent.deleteMany({ where: own });
  await prisma.appointment.deleteMany({ where: { patient: { email: { startsWith: P } } } });
  await prisma.doctorProfile.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
  await prisma.specialisation.deleteMany({ where: { name: { startsWith: P } } });
}

let app: FastifyInstance;
let doctorToken = "";
let otherDoctorToken = "";
let patientId = "";
let doctorProfileId = "";
let seq = 0;

async function login(email: string) {
  const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: "ValidPass123" } });
  return JSON.parse(r.body).data.token as string;
}

async function setup() {
  await cleanup();
  resetLLMProvider();
  const hash = await hashPassword("ValidPass123");
  const spec = await prisma.specialisation.create({ data: { name: `${P}Spec` } });
  const doc = await prisma.user.create({ data: { email: `${P}doc@t.dev`, passwordHash: hash, firstName: "D", lastName: "Doc", role: "DOCTOR" } });
  const profile = await prisma.doctorProfile.create({ data: { userId: doc.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } });
  const other = await prisma.user.create({ data: { email: `${P}doc2@t.dev`, passwordHash: hash, firstName: "O", lastName: "Doc", role: "DOCTOR" } });
  await prisma.doctorProfile.create({ data: { userId: other.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } });
  const patient = await prisma.user.create({ data: { email: `${P}pat@t.dev`, passwordHash: hash, firstName: "P", lastName: "T", role: "PATIENT" } });
  patientId = patient.id;
  doctorProfileId = profile.id;

  app = Fastify({ logger: false });
  await app.register(authRoutes);
  await app.register(appointmentRoutes);
  await app.register(visitRoutes);
  await app.ready();
  doctorToken = await login(`${P}doc@t.dev`);
  otherDoctorToken = await login(`${P}doc2@t.dev`);
}

/** A synthetic appointment on a distinct slot (the partial unique index needs unique CONFIRMED slots). */
async function mkAppt(status: "CONFIRMED" | "CANCELLED" | "NO_SHOW" | "COMPLETED" = "CONFIRMED") {
  const n = seq++;
  const start = `${String(8 + Math.floor(n / 2)).padStart(2, "0")}:${n % 2 ? "30" : "00"}`;
  const end = `${String(8 + Math.floor(n / 2) + (n % 2)).padStart(2, "0")}:${n % 2 ? "00" : "30"}`;
  return prisma.appointment.create({ data: { patientId, doctorProfileId, slotDate: utcDate("2026-12-14"), slotStartTime: start, slotEndTime: end, status } });
}
const postNote = (id: string, payload: Record<string, unknown>, token = doctorToken) =>
  app.inject({ method: "POST", url: `/api/appointments/${id}/visit-note`, headers: { authorization: `Bearer ${token}` }, payload });
const postRx = (id: string, payload: Record<string, unknown>) =>
  app.inject({ method: "POST", url: `/api/appointments/${id}/prescription`, headers: { authorization: `Bearer ${doctorToken}` }, payload });
const statusOf = async (id: string) => (await prisma.appointment.findUniqueOrThrow({ where: { id } })).status;
const notesOf = (id: string) => prisma.visitNote.count({ where: { appointmentId: id } });
const summariesOf = (id: string) => prisma.postVisitSummary.findMany({ where: { visitNote: { appointmentId: id } } });
async function waitFor<T>(fn: () => Promise<T>, done: (v: T) => boolean, ms = 3000): Promise<T> {
  const start = Date.now();
  let v = await fn();
  while (!done(v) && Date.now() - start < ms) { await new Promise((r) => setTimeout(r, 25)); v = await fn(); }
  return v;
}
const MED = { name: "Amoxicillin", dosage: "500mg", frequency: "TWICE_DAILY", duration: "7 days", startDate: "2026-12-14", endDate: "2026-12-20" };

async function testCompletion() {
  console.log("\n🧪 A. COMPLETION TRANSACTION");
  const a = await mkAppt();
  const r = await postNote(a.id, { doctorNotes: "Examined. Mild symptoms.", diagnosis: "Common cold", followUpDate: "2026-12-28" });
  assert(r.statusCode === 201, "1. A visit note is created (201)");
  assert((await statusOf(a.id)) === "COMPLETED", "2. The CONFIRMED appointment becomes COMPLETED");
  const note = await prisma.visitNote.findUniqueOrThrow({ where: { appointmentId: a.id } });
  assert(note.followUpDate?.toISOString().slice(0, 10) === "2026-12-28", "3. The follow-up date is stored");
  assert(note.diagnosis === "Common cold" && note.doctorNotes === "Examined. Mild symptoms.", "4. Notes and diagnosis are stored");

  const noFollow = await mkAppt();
  const r2 = await postNote(noFollow.id, { doctorNotes: "No follow-up needed" });
  const note2 = await prisma.visitNote.findUniqueOrThrow({ where: { appointmentId: noFollow.id } });
  assert(r2.statusCode === 201 && note2.followUpDate === null && (await statusOf(noFollow.id)) === "COMPLETED", "5. A note without a follow-up date also completes the appointment");
  assert((await postNote((await mkAppt()).id, { doctorNotes: "x", followUpDate: "28/12/2026" })).statusCode === 400, "6. A malformed follow-up date is rejected (400)");

  const noShow = await mkAppt("NO_SHOW");
  const r3 = await postNote(noShow.id, { doctorNotes: "Late note" });
  assert(r3.statusCode === 201 && (await statusOf(noShow.id)) === "NO_SHOW", "7. Only CONFIRMED appointments are completed (NO_SHOW is left as it is)");

  // The status change and the note commit together: make the status change fail
  const atomic = await mkAppt();
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION m31_fail_appt() RETURNS trigger AS $$ BEGIN IF NEW.status = 'COMPLETED' AND NEW.id = '${atomic.id}' THEN RAISE EXCEPTION 'm31 forced failure'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER m31_fail_appt_trg BEFORE UPDATE ON "Appointment" FOR EACH ROW EXECUTE FUNCTION m31_fail_appt()`);
  const r4 = await postNote(atomic.id, { doctorNotes: "Should roll back" });
  await dropTriggers();
  assert(r4.statusCode === 500, "8. A failure while completing the appointment fails the request");
  assert((await notesOf(atomic.id)) === 0 && (await statusOf(atomic.id)) === "CONFIRMED", "9. Nothing is left behind: no note and the appointment is still CONFIRMED");
  assert((await postNote(atomic.id, { doctorNotes: "Retry works" })).statusCode === 201 && (await statusOf(atomic.id)) === "COMPLETED", "10. A retry after the failure succeeds");
}

async function testProtection() {
  console.log("\n🧪 B. CANCELLED AND DUPLICATE PROTECTION");
  const cancelled = await mkAppt("CANCELLED");
  const r1 = await postNote(cancelled.id, { doctorNotes: "Should not be stored" });
  assert(r1.statusCode === 409 && JSON.parse(r1.body).error.code === "APPOINTMENT_CANCELLED", "1. A cancelled appointment refuses a visit note (409)");
  assert((await notesOf(cancelled.id)) === 0 && (await statusOf(cancelled.id)) === "CANCELLED", "2. It stays CANCELLED with no note");

  const a = await mkAppt();
  await postNote(a.id, { doctorNotes: "First note" });
  const r2 = await postNote(a.id, { doctorNotes: "Second note" });
  assert(r2.statusCode === 409 && JSON.parse(r2.body).error.code === "DUPLICATE", "3. A second visit note is refused (409)");
  const notes = await prisma.visitNote.findMany({ where: { appointmentId: a.id } });
  assert(notes.length === 1 && notes[0].doctorNotes === "First note" && (await statusOf(a.id)) === "COMPLETED", "4. The first note and the COMPLETED status are unchanged");

  const both = await Promise.all([postNote((await mkAppt()).id, { doctorNotes: "solo" })]);
  assert(both[0].statusCode === 201, "5. (sanity) an untouched appointment still accepts a note");
  const race = await mkAppt();
  const [x, y] = await Promise.all([postNote(race.id, { doctorNotes: "Race A" }), postNote(race.id, { doctorNotes: "Race B" })]);
  assert([x.statusCode, y.statusCode].sort().join() === "201,409" && (await notesOf(race.id)) === 1, "6. Two simultaneous notes: one succeeds, one is refused, one note stored");

  const other = await mkAppt();
  assert((await postNote(other.id, { doctorNotes: "Not mine" }, otherDoctorToken)).statusCode === 404 && (await statusOf(other.id)) === "CONFIRMED", "7. Another doctor cannot complete the appointment (404)");

  // Cancel / reschedule after the visit keep their specific refusal
  const patientToken = await login(`${P}pat@t.dev`);
  const done = await mkAppt();
  await postNote(done.id, { doctorNotes: "Seen" });
  const c = await app.inject({ method: "POST", url: `/api/appointments/${done.id}/cancel`, headers: { authorization: `Bearer ${patientToken}` }, payload: {} });
  assert(c.statusCode === 409 && JSON.parse(c.body).error.code === "VISIT_NOTE_EXISTS" && (await statusOf(done.id)) === "COMPLETED", "8. Cancelling a completed visit is refused with VISIT_NOTE_EXISTS");
}

async function testSummary() {
  console.log("\n🧪 C. POST-VISIT SUMMARY");
  const a = await mkAppt();
  const r = await postNote(a.id, { doctorNotes: "Rest and fluids. No medication needed." });
  assert(r.statusCode === 201, "1. A visit note without a prescription is created");
  const s1 = await waitFor(() => summariesOf(a.id), (v) => v.length > 0);
  assert(s1.length === 1 && !s1[0].isFailure && !!s1[0].patientExplanation && !!s1[0].followUpSteps, "2. A summary is generated without any prescription");
  const firstGeneratedAt = s1[0].generatedAt.getTime();

  await new Promise((r) => setTimeout(r, 20));
  const rx = await postRx(a.id, { instructions: "Finish the course", medications: [MED, { ...MED, name: "Ibuprofen", dosage: "200mg", frequency: "THREE_TIMES_DAILY" }] });
  assert(rx.statusCode === 201 && JSON.parse(rx.body).data.medications.length === 2, "3. A prescription with two medications is added afterwards");
  const s2 = await waitFor(() => summariesOf(a.id), (v) => v.length === 1 && v[0].generatedAt.getTime() > firstGeneratedAt);
  assert(s2.length === 1, "4. Still exactly one summary for the visit (no duplicate)");
  assert(s2[0].generatedAt.getTime() > firstGeneratedAt && !s2[0].isFailure, "5. The summary was refreshed in place to include the prescription");
  await postRx(a.id, { medications: [{ ...MED, name: "Vitamin D" }] });
  await new Promise((r) => setTimeout(r, 200));
  assert((await summariesOf(a.id)).length === 1, "6. A second prescription still leaves one summary");

  // Re-running normal generation never replaces an existing summary
  const before = (await summariesOf(a.id))[0];
  await generatePostVisitSummary(before.visitNoteId);
  const after = (await summariesOf(a.id))[0];
  assert(after.id === before.id && after.generatedAt.getTime() === before.generatedAt.getTime(), "7. Normal generation is idempotent (an existing summary is kept)");
  await Promise.all([generatePostVisitSummary(before.visitNoteId, { refresh: true }), generatePostVisitSummary(before.visitNoteId, { refresh: true })]);
  assert((await summariesOf(a.id)).length === 1, "8. Concurrent refreshes still leave one summary");
}

async function testSummaryFailures() {
  console.log("\n🧪 D. SUMMARY FAILURES NEVER AFFECT THE VISIT");
  const provider = getLLMProvider();
  const original = provider.generate.bind(provider);
  try {
    provider.generate = async () => { throw new Error("simulated provider outage"); };
    const a = await mkAppt();
    const r = await postNote(a.id, { doctorNotes: "Seen during outage" });
    assert(r.statusCode === 201 && (await notesOf(a.id)) === 1 && (await statusOf(a.id)) === "COMPLETED", "1. An LLM failure does not affect the note or the completion");
    const s = await waitFor(() => summariesOf(a.id), (v) => v.length > 0);
    assert(s.length === 1 && s[0].isFailure && s[0].errorMessage === "simulated provider outage" && s[0].patientExplanation === null, "2. The failure is recorded as a failed summary");

    provider.generate = async () => ({ content: "this is not json", provider: "mock", model: "mock-v1" });
    const b = await mkAppt();
    await postNote(b.id, { doctorNotes: "Garbled output" });
    const sb = await waitFor(() => summariesOf(b.id), (v) => v.length > 0);
    assert(sb.length === 1 && sb[0].isFailure && (await statusOf(b.id)) === "COMPLETED", "3. Unparseable LLM output is recorded as a failure; the visit is unaffected");

    // A failed refresh keeps the last successful summary (it is never replaced by a failure)
    provider.generate = original;
    const c = await mkAppt();
    await postNote(c.id, { doctorNotes: "Good first summary" });
    const good = await waitFor(() => summariesOf(c.id), (v) => v.length > 0 && !v[0].isFailure);
    provider.generate = async () => { throw new Error("refresh outage"); };
    const warn = console.warn;
    console.warn = () => {};
    try {
      await postRx(c.id, { medications: [MED] });
      await new Promise((res) => setTimeout(res, 300));
    } finally {
      console.warn = warn;
    }
    const kept = await summariesOf(c.id);
    assert(good.length === 1 && kept.length === 1 && !kept[0].isFailure && kept[0].id === good[0].id && kept[0].generatedAt.getTime() === good[0].generatedAt.getTime(), "4. A failed refresh keeps the previous successful summary");
    const rxCount = await prisma.prescription.count({ where: { visitNote: { appointmentId: c.id } } });
    assert(rxCount === 1 && (await statusOf(c.id)) === "COMPLETED", "5. The prescription is kept even though the summary refresh failed");
  } finally {
    provider.generate = original;
  }

  // The summary row cannot even be written: the note must still stand
  const d = await mkAppt();
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION m31_fail_summary() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'm31 summary storage failure'; END; $$ LANGUAGE plpgsql`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER m31_fail_summary_trg BEFORE INSERT OR UPDATE ON "PostVisitSummary" FOR EACH ROW EXECUTE FUNCTION m31_fail_summary()`);
  const r = await postNote(d.id, { doctorNotes: "Storage outage" });
  await new Promise((res) => setTimeout(res, 300));
  await dropTriggers();
  assert(r.statusCode === 201 && (await notesOf(d.id)) === 1 && (await statusOf(d.id)) === "COMPLETED", "6. Even if the summary cannot be stored, the note and completion stand");
  assert((await summariesOf(d.id)).length === 0, "7. No partial summary is left behind");
  let threw = false;
  try { await generatePostVisitSummary("00000000-0000-0000-0000-000000000000"); } catch { threw = true; }
  assert(!threw, "8. Generation for a missing visit note does not throw");
  assert(unhandled === 0, "9. No unhandled promise rejections from background summary work");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Visit Completion and Post-Visit Summary Tests");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    await setup();
    await testCompletion();
    await testProtection();
    await testSummary();
    await testSummaryFailures();
  } catch (error) {
    console.error("\n💥 Unexpected error:", error);
    failed++;
  } finally {
    console.log("\n📋 Cleaning up...");
    await new Promise((r) => setTimeout(r, 300)); // let background summary work settle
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
