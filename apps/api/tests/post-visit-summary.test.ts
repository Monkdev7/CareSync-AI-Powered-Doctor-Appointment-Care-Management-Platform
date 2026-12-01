/**
 * Post-visit summary generation and refresh safety.
 *
 * Calls generatePostVisitSummary directly on synthetic visit notes (created
 * without the route, so nothing runs in the background). The LLM is the in-process
 * mock provider; failures are simulated by replacing its generate() method.
 * No network, no email, no workers.
 *
 * Run: pnpm --filter @healthcare/api test:post-visit-summary
 */
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/auth/password.js";
import { getLLMProvider, resetLLMProvider } from "../src/llm/llm.service.js";
import { generatePostVisitSummary } from "../src/llm/post-visit-summary.js";

const prisma = new PrismaClient();
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.NODE_ENV = "test";
process.env.LLM_PROVIDER = "mock";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) {
  if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); }
}

const P = "m33t_";
const NOTES = "Patient reports chest tightness; examined thoroughly";
const DIAGNOSIS = "Suspected costochondritis";
const MED_NAME = "Naproxenum-XYZ";
const PROVIDER_ERROR = "provider outage with internal detail 12345";

async function cleanup() {
  const own = { appointment: { patient: { email: { startsWith: P } } } };
  await prisma.postVisitSummary.deleteMany({ where: { visitNote: own } });
  await prisma.medication.deleteMany({ where: { prescription: { visitNote: own } } });
  await prisma.prescription.deleteMany({ where: { visitNote: own } });
  await prisma.visitNote.deleteMany({ where: own });
  await prisma.appointment.deleteMany({ where: { patient: { email: { startsWith: P } } } });
  await prisma.doctorProfile.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
  await prisma.specialisation.deleteMany({ where: { name: { startsWith: P } } });
}

let patientId = "";
let doctorProfileId = "";
let seq = 0;

async function setup() {
  await cleanup();
  resetLLMProvider();
  provider = getLLMProvider();
  realGenerate = provider.generate.bind(provider);
  const hash = await hashPassword("ValidPass123");
  const spec = await prisma.specialisation.create({ data: { name: `${P}Spec` } });
  const doc = await prisma.user.create({ data: { email: `${P}doc@t.dev`, passwordHash: hash, firstName: "D", lastName: "T", role: "DOCTOR" } });
  const profile = await prisma.doctorProfile.create({ data: { userId: doc.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } });
  const pat = await prisma.user.create({ data: { email: `${P}pat@t.dev`, passwordHash: hash, firstName: "P", lastName: "T", role: "PATIENT" } });
  patientId = pat.id;
  doctorProfileId = profile.id;
}

async function mkNote() {
  const n = seq++;
  const appt = await prisma.appointment.create({
    data: { patientId, doctorProfileId, slotDate: new Date("2026-12-22T00:00:00.000Z"), slotStartTime: `${String(8 + n).padStart(2, "0")}:00`, slotEndTime: `${String(8 + n).padStart(2, "0")}:30`, status: "COMPLETED" },
  });
  return prisma.visitNote.create({ data: { appointmentId: appt.id, doctorNotes: NOTES, diagnosis: DIAGNOSIS } });
}
const addPrescription = (visitNoteId: string) =>
  prisma.prescription.create({
    data: { visitNoteId, medications: { create: [{ name: MED_NAME, dosage: "250mg", frequency: "TWICE_DAILY", duration: "5 days", startDate: new Date("2026-12-22T00:00:00Z"), endDate: new Date("2026-12-26T00:00:00Z") }] } },
  });
const rowsOf = (visitNoteId: string) => prisma.postVisitSummary.findMany({ where: { visitNoteId } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Taken after setup() resets the singleton, so the stubs patch the instance the generator uses
let provider: ReturnType<typeof getLLMProvider>;
let realGenerate: ReturnType<typeof getLLMProvider>["generate"];
const prompts: string[] = [];
const useReal = () => { provider.generate = async (prompt, o) => { prompts.push(prompt); return realGenerate(prompt, o); }; };
const useThrowing = () => { provider.generate = async () => { throw new Error(PROVIDER_ERROR); }; };
const useGarbage = () => { provider.generate = async () => ({ content: "not json at all", provider: "mock", model: "mock-v1" }); };

/** Capture console.warn output during fn. */
async function captureWarn<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    return { result: await fn(), lines };
  } finally {
    console.warn = original;
  }
}

async function testInitialAndRefresh() {
  console.log("\n🧪 A. INITIAL GENERATION AND REFRESH");
  useReal();
  const note = await mkNote();
  await generatePostVisitSummary(note.id);
  const first = await rowsOf(note.id);
  assert(first.length === 1 && !first[0].isFailure && !!first[0].patientExplanation && !!first[0].medicationSchedule && !!first[0].followUpSteps, "1. Successful initial summary");
  assert(prompts.at(-1)!.includes("No medications prescribed."), "2. A visit without a prescription is summarised as such");

  await sleep(10);
  await generatePostVisitSummary(note.id);
  const rerun = await rowsOf(note.id);
  assert(rerun.length === 1 && rerun[0].generatedAt.getTime() === first[0].generatedAt.getTime() && prompts.length === 1, "3. Normal generation is idempotent (no second LLM call, no change)");

  await addPrescription(note.id);
  await sleep(10);
  await generatePostVisitSummary(note.id, { refresh: true });
  const refreshed = await rowsOf(note.id);
  assert(refreshed.length === 1 && refreshed[0].id === first[0].id, "4. A refresh after a prescription updates the same summary row");
  assert(refreshed[0].generatedAt.getTime() > first[0].generatedAt.getTime() && !refreshed[0].isFailure, "5. The refresh succeeded and is newer");
  assert(prompts.at(-1)!.includes(MED_NAME), "6. The refreshed summary was generated with the new prescription");
}

async function testFailures() {
  console.log("\n🧪 B. FAILURES");
  // Failed initial generation: a failure record, as before
  useThrowing();
  const a = await mkNote();
  const { lines: initialWarn } = await captureWarn(() => generatePostVisitSummary(a.id));
  const fa = await rowsOf(a.id);
  assert(fa.length === 1 && fa[0].isFailure && fa[0].patientExplanation === null && fa[0].errorMessage === PROVIDER_ERROR, "1. A failed initial generation is stored as a failure record");
  assert(initialWarn.length === 0, "2. (no 'kept' warning when there was no successful summary)");

  // Refresh while only a failure exists: the failure may be replaced (by a newer failure or a success)
  await sleep(10);
  await generatePostVisitSummary(a.id, { refresh: true });
  const fa2 = await rowsOf(a.id);
  assert(fa2.length === 1 && fa2[0].isFailure && fa2[0].generatedAt.getTime() > fa[0].generatedAt.getTime(), "3. A failed refresh may replace an earlier failure record");
  useReal();
  await generatePostVisitSummary(a.id, { refresh: true });
  const fa3 = await rowsOf(a.id);
  assert(fa3.length === 1 && !fa3[0].isFailure && !!fa3[0].patientExplanation && fa3[0].errorMessage === null, "4. A successful refresh replaces a failure record (and clears its error)");

  // Failed refresh with a successful summary: the successful summary is kept unchanged
  const b = await mkNote();
  await generatePostVisitSummary(b.id);
  const good = (await rowsOf(b.id))[0];
  await addPrescription(b.id);
  for (const [label, simulate] of [["provider error", useThrowing], ["unparseable output", useGarbage]] as const) {
    simulate();
    const { lines } = await captureWarn(() => generatePostVisitSummary(b.id, { refresh: true }));
    const after = await rowsOf(b.id);
    const same = after.length === 1 && after[0].id === good.id && !after[0].isFailure &&
      after[0].patientExplanation === good.patientExplanation && after[0].medicationSchedule === good.medicationSchedule &&
      after[0].followUpSteps === good.followUpSteps && after[0].rawLlmResponse === good.rawLlmResponse &&
      after[0].generatedAt.getTime() === good.generatedAt.getTime() && after[0].errorMessage === null;
    assert(same, `5. A failed refresh (${label}) keeps the previous successful summary exactly`);
    assert(lines.length === 1 && lines[0].includes("refresh failed") && lines[0].includes(b.id), `6. The failed refresh (${label}) is logged once with the visit note id`);
    const text = lines.join("\n");
    assert(!text.includes(NOTES) && !text.includes(DIAGNOSIS) && !text.includes(MED_NAME) && !text.includes(PROVIDER_ERROR) && !text.includes("not json"), `7. The log line (${label}) has no clinical text and no provider error text`);
  }
  useReal();

  // Even storage failures never throw out of the generator
  let threw = false;
  try { await generatePostVisitSummary("00000000-0000-0000-0000-000000000000", { refresh: true }); } catch { threw = true; }
  assert(!threw, "8. A missing visit note never throws (normal or refresh)");
}

async function testConcurrency() {
  console.log("\n🧪 C. CONCURRENT TRIGGERS");
  useReal();
  const a = await mkNote();
  await Promise.all([
    generatePostVisitSummary(a.id), generatePostVisitSummary(a.id), generatePostVisitSummary(a.id),
    generatePostVisitSummary(a.id, { refresh: true }), generatePostVisitSummary(a.id, { refresh: true }),
  ]);
  const ra = await rowsOf(a.id);
  assert(ra.length === 1 && !ra[0].isFailure, "1. Five concurrent triggers on a fresh note leave exactly one successful summary");

  // A failing refresh racing successful ones never leaves a failure over a success
  const b = await mkNote();
  await generatePostVisitSummary(b.id);
  let calls = 0;
  provider.generate = async (prompt, o) => {
    calls++;
    await sleep(calls % 2 ? 5 : 15);
    if (calls % 2) throw new Error(PROVIDER_ERROR);
    return realGenerate(prompt, o);
  };
  await captureWarn(() => Promise.all([1, 2, 3, 4].map(() => generatePostVisitSummary(b.id, { refresh: true }))));
  const rb = await rowsOf(b.id);
  assert(rb.length === 1 && !rb[0].isFailure, "2. Concurrent failing and succeeding refreshes leave one successful summary");

  // Concurrent first generation where every attempt fails: still a single (failure) row
  useThrowing();
  const c = await mkNote();
  await Promise.all([generatePostVisitSummary(c.id), generatePostVisitSummary(c.id, { refresh: true }), generatePostVisitSummary(c.id, { refresh: true })]);
  const rc = await rowsOf(c.id);
  assert(rc.length === 1 && rc[0].isFailure, "3. Concurrent failing triggers on a fresh note leave exactly one failure record");
  useReal();
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Post-Visit Summary Generation and Refresh Safety");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    await setup();
    await testInitialAndRefresh();
    await testFailures();
    await testConcurrency();
  } catch (error) {
    console.error("\n💥 Unexpected error:", error);
    failed++;
  } finally {
    if (provider && realGenerate) provider.generate = realGenerate;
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
