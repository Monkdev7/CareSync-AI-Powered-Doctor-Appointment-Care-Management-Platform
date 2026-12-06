/**
 * Booking is never blocked by the LLM, and a failed pre-visit summary can be
 * regenerated explicitly.
 *
 * Run: pnpm --filter @healthcare/api test:llm-booking
 *
 * Uses the local PostgreSQL database with this suite's own fixtures only
 * (users whose email starts with PREFIX and their doctor); cleanup deletes only
 * those rows. The LLM is the in-process mock provider, made to fail on purpose:
 * no network, no email, no Google calls.
 */
export {}; // module scope (this file has only dynamic imports)

process.env.NODE_ENV = "test";
process.env.LLM_PROVIDER = "mock";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-only-secret-min-16-chars";
process.env.JWT_EXPIRES_IN = "1h";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}

const PREFIX = "llmb18_";
const DAY = "2099-04-06";

async function run() {
  const { PrismaClient } = await import("@prisma/client");
  const Fastify = (await import("fastify")).default;
  const { authRoutes } = await import("../src/auth/auth.routes.js");
  const { appointmentRoutes } = await import("../src/appointments/appointment.routes.js");
  const { hashPassword } = await import("../src/auth/password.js");
  const { createSlotHold } = await import("../src/appointments/appointment.service.js");
  const { getLLMProvider, resetLLMProvider } = await import("../src/llm/llm.service.js");
  const { generatePreVisitSummary } = await import("../src/llm/pre-visit-summary.js");
  const prisma = new PrismaClient();
  const app = Fastify({ logger: false });

  async function cleanup() {
    const users = await prisma.user.findMany({ where: { email: { startsWith: PREFIX } }, select: { id: true } });
    const ids = users.map((u) => u.id);
    const profiles = (await prisma.doctorProfile.findMany({ where: { userId: { in: ids } }, select: { id: true } })).map((p) => p.id);
    const appts = (await prisma.appointment.findMany({ where: { OR: [{ patientId: { in: ids } }, { doctorProfileId: { in: profiles } }] }, select: { id: true } })).map((a) => a.id);
    await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.calendarEvent.deleteMany({ where: { appointmentId: { in: appts } } });
    await prisma.preVisitSummary.deleteMany({ where: { appointmentId: { in: appts } } });
    await prisma.symptomSubmission.deleteMany({ where: { appointmentId: { in: appts } } });
    await prisma.appointment.deleteMany({ where: { id: { in: appts } } });
    await prisma.slotHold.deleteMany({ where: { OR: [{ patientId: { in: ids } }, { doctorProfileId: { in: profiles } }] } });
    await prisma.doctorWorkingHour.deleteMany({ where: { doctorProfileId: { in: profiles } } });
    await prisma.doctorProfile.deleteMany({ where: { id: { in: profiles } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.specialisation.deleteMany({ where: { name: { startsWith: PREFIX } } });
  }
  const summaryOf = async (appointmentId: string) => {
    for (let i = 0; i < 100; i++) { // the route starts generation without awaiting it
      const s = await prisma.preVisitSummary.findUnique({ where: { appointmentId } });
      if (s) return s;
      await new Promise((r) => setTimeout(r, 20));
    }
    return null;
  };

  try {
    await cleanup();
    const hash = await hashPassword("ValidPass123");
    const spec = await prisma.specialisation.create({ data: { name: `${PREFIX}General` } });
    const dUser = await prisma.user.create({ data: { email: `${PREFIX}doc@t.dev`, passwordHash: hash, firstName: "L", lastName: "Doc", role: "DOCTOR" } });
    const doctorProfileId = (await prisma.doctorProfile.create({ data: { userId: dUser.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } })).id;
    const days = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"] as const;
    await prisma.doctorWorkingHour.createMany({ data: days.map((dayOfWeek) => ({ doctorProfileId, dayOfWeek, startTime: "09:00", endTime: "12:00", isActive: true })) });
    const patient = await prisma.user.create({ data: { email: `${PREFIX}pat@t.dev`, passwordHash: hash, firstName: "L", lastName: "Pat", role: "PATIENT" } });
    await app.register(authRoutes);
    await app.register(appointmentRoutes);
    await app.ready();
    const token = JSON.parse((await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: `${PREFIX}pat@t.dev`, password: "ValidPass123" } })).body).data.token;
    const book = async (start: string, end: string) => {
      const hold = await createSlotHold(patient.id, { doctorProfileId, slotDate: DAY, slotStartTime: start, slotEndTime: end });
      return app.inject({ method: "POST", url: "/api/appointments/confirm", headers: { authorization: `Bearer ${token}` }, payload: { holdId: hold.id, symptoms: "Synthetic LLM failure test" } });
    };

    console.log("\n12. Booking succeeds while the LLM fails");
    resetLLMProvider();
    const provider = getLLMProvider();
    const original = provider.generate.bind(provider);
    provider.generate = async () => { throw new Error("simulated LLM outage"); };
    const r1 = await book("09:00", "09:30");
    assert(r1.statusCode === 201 && JSON.parse(r1.body).data.status === "CONFIRMED", "confirmation returns 201 CONFIRMED during an LLM outage");
    const a1 = JSON.parse(r1.body).data.id;
    const s1 = await summaryOf(a1);
    assert(!!s1 && s1.isFailure && s1.errorMessage === "simulated LLM outage" && s1.urgencyLevel === null, "the failed summary is recorded as a failure");

    console.log("\n14. Explicit regeneration of the failed summary");
    provider.generate = original;
    await generatePreVisitSummary(a1);
    assert((await prisma.preVisitSummary.findUnique({ where: { appointmentId: a1 } }))!.isFailure, "a normal call leaves the failure alone");
    await generatePreVisitSummary(a1, { retryFailed: true });
    const s1b = await prisma.preVisitSummary.findUnique({ where: { appointmentId: a1 } });
    assert(!!s1b && !s1b.isFailure && s1b.urgencyLevel === "MEDIUM" && s1b.suggestedQuestions.length === 3 && s1b.errorMessage === null && s1b.llmProvider === "mock", "an explicit retry replaces it with a validated summary");
    assert((await prisma.preVisitSummary.count({ where: { appointmentId: a1 } })) === 1, "still exactly one summary row");

    console.log("\n12b. Booking succeeds with an invalid LLM configuration");
    process.env.LLM_PROVIDER = "anthropic";
    resetLLMProvider();
    const r2 = await book("10:00", "10:30");
    assert(r2.statusCode === 201, "confirmation returns 201 even when LLM_PROVIDER is unsupported");
    const s2 = await summaryOf(JSON.parse(r2.body).data.id);
    assert(!!s2 && s2.isFailure && /Unsupported LLM_PROVIDER "anthropic"/.test(s2.errorMessage ?? ""), "the configuration error is recorded, not replaced by mock output");
    process.env.LLM_PROVIDER = "mock";
    resetLLMProvider();
  } catch (error) {
    console.error("\n💥 Unexpected error:", error);
    failed++;
  } finally {
    await new Promise((r) => setTimeout(r, 100)); // let fire-and-forget generations finish before cleanup
    await cleanup().catch((e) => { console.error("cleanup failed:", e); failed++; });
    await app.close();
    await prisma.$disconnect();
  }
  console.log("\n═══════════════════════════════════════════════════════════");
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length > 0) {
    console.log("  Failures:");
    failures.forEach((f) => console.log(`    - ${f}`));
  }
  console.log("═══════════════════════════════════════════════════════════\n");
  process.exit(failed > 0 ? 1 : 0);
}
run();
