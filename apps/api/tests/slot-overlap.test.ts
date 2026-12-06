/**
 * Overlapping slot protection: availability, holds, confirmation, rescheduling
 * and concurrency when appointment ranges have different lengths (for example
 * after the consultation duration changes).
 *
 * Run: pnpm --filter @healthcare/api test:slot-overlap
 *
 * Uses the local PostgreSQL database with its own fixtures only: every row it
 * creates belongs to users whose email starts with PREFIX (and that test
 * doctor), and cleanup deletes only those rows. No other data is touched. No
 * email, LLM or Google calls are made (the service layer never sends anything).
 */
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/auth/password.js";
import { AppError, confirmAppointment, createSlotHold, rescheduleAppointment } from "../src/appointments/appointment.service.js";
import { excludeOverlapping, getAvailableSlots, lockDoctorSlots, rangesOverlap } from "../src/availability/availability.service.js";

const prisma = new PrismaClient();
const PREFIX = "ovl13_";
const DAY = "2099-03-02";
const DATE = new Date(Date.UTC(2099, 2, 2));

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}

let doctorProfileId = "";
const patients: string[] = [];

async function cleanup() {
  const users = await prisma.user.findMany({ where: { email: { startsWith: PREFIX } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  const profiles = await prisma.doctorProfile.findMany({ where: { userId: { in: ids } }, select: { id: true } });
  const profileIds = profiles.map((p) => p.id);
  const appts = await prisma.appointment.findMany({ where: { OR: [{ patientId: { in: ids } }, { doctorProfileId: { in: profileIds } }] }, select: { id: true } });
  const apptIds = appts.map((a) => a.id);
  await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
  await prisma.appointmentReminder.deleteMany({ where: { appointmentId: { in: apptIds } } });
  await prisma.appointmentReschedule.deleteMany({ where: { appointmentId: { in: apptIds } } });
  await prisma.calendarEvent.deleteMany({ where: { appointmentId: { in: apptIds } } });
  await prisma.preVisitSummary.deleteMany({ where: { appointmentId: { in: apptIds } } });
  await prisma.symptomSubmission.deleteMany({ where: { appointmentId: { in: apptIds } } });
  await prisma.appointment.deleteMany({ where: { id: { in: apptIds } } });
  await prisma.slotHold.deleteMany({ where: { OR: [{ patientId: { in: ids } }, { doctorProfileId: { in: profileIds } }] } });
  await prisma.doctorLeave.deleteMany({ where: { doctorProfileId: { in: profileIds } } });
  await prisma.doctorWorkingHour.deleteMany({ where: { doctorProfileId: { in: profileIds } } });
  await prisma.doctorProfile.deleteMany({ where: { id: { in: profileIds } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.specialisation.deleteMany({ where: { name: { startsWith: PREFIX } } });
}

async function setup() {
  await cleanup();
  const hash = await hashPassword("ValidPass123");
  const spec = await prisma.specialisation.create({ data: { name: `${PREFIX}General` } });
  const dUser = await prisma.user.create({ data: { email: `${PREFIX}doc@t.dev`, passwordHash: hash, firstName: "Ov", lastName: "Doc", role: "DOCTOR" } });
  doctorProfileId = (await prisma.doctorProfile.create({ data: { userId: dUser.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } })).id;
  const days = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"] as const;
  await prisma.doctorWorkingHour.createMany({ data: days.map((dayOfWeek) => ({ doctorProfileId, dayOfWeek, startTime: "09:00", endTime: "18:00", isActive: true })) });
  for (const n of ["a", "b", "c", "d", "e"]) {
    patients.push((await prisma.user.create({ data: { email: `${PREFIX}pat-${n}@t.dev`, passwordHash: hash, firstName: "Pat", lastName: n.toUpperCase(), role: "PATIENT" } })).id);
  }
}

const setDuration = (min: number) => prisma.doctorProfile.update({ where: { id: doctorProfileId }, data: { consultationDurationMin: min } });
const confirmed = (patientId: string, start: string, end: string) =>
  prisma.appointment.create({ data: { patientId, doctorProfileId, slotDate: DATE, slotStartTime: start, slotEndTime: end, status: "CONFIRMED" } });
const rawHold = (patientId: string, start: string, end: string, expiresInMs: number) =>
  prisma.slotHold.create({ data: { patientId, doctorProfileId, slotDate: DATE, slotStartTime: start, slotEndTime: end, expiresAt: new Date(Date.now() + expiresInMs) } });
const hold = (patientId: string, start: string, end: string) => createSlotHold(patientId, { doctorProfileId, slotDate: DAY, slotStartTime: start, slotEndTime: end });
async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return "OK"; } catch (e: any) { return e instanceof AppError ? e.code : e?.code ?? String(e?.message ?? e); }
}
const starts = (slots: { startTime: string }[]) => slots.map((s) => s.startTime);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function run() {
  try {
    console.log("\nA. Overlap rule");
    assert(rangesOverlap("09:00", "09:30", "09:20", "09:40"), "09:00–09:30 overlaps 09:20–09:40");
    assert(!rangesOverlap("09:00", "09:30", "09:30", "10:00") && !rangesOverlap("09:30", "10:00", "09:00", "09:30"), "back-to-back ranges do not overlap");
    assert(rangesOverlap("09:00", "10:00", "09:20", "09:40") && rangesOverlap("09:20", "09:40", "09:00", "10:00"), "containment overlaps both ways");
    assert(starts(excludeOverlapping([{ startTime: "09:00", endTime: "09:20" }, { startTime: "09:20", endTime: "09:40" }, { startTime: "09:40", endTime: "10:00" }], [{ id: "x", slotStartTime: "09:00", slotEndTime: "09:30" }])).join() === "09:40", "only non-overlapping candidates survive");

    await setup();
    const [pa, pb, pc, pd, pe] = patients;

    console.log("\n1. Confirmed appointment blocks overlapping slots after a duration change");
    await confirmed(pa, "09:00", "09:30");
    await setDuration(20);
    const s1 = starts(await getAvailableSlots(doctorProfileId, DAY));
    assert(!s1.includes("09:00") && !s1.includes("09:20"), "09:00–09:30 blocks 09:00–09:20 and 09:20–09:40");
    assert(s1.includes("09:40"), "09:40–10:00 stays available");
    assert((await codeOf(hold(pb, "09:20", "09:40"))) === "SLOT_UNAVAILABLE", "a hold on 09:20–09:40 is rejected");

    console.log("\n2. Active overlapping hold blocks candidates");
    await rawHold(pb, "10:10", "10:30", 5 * 60_000);
    const s2 = starts(await getAvailableSlots(doctorProfileId, DAY));
    assert(!s2.includes("10:00") && !s2.includes("10:20") && s2.includes("10:40"), "hold 10:10–10:30 blocks 10:00–10:20 and 10:20–10:40 only");
    assert((await codeOf(hold(pc, "10:20", "10:40"))) === "SLOT_UNAVAILABLE", "an overlapping hold request is rejected");

    console.log("\n3. Expired holds do not block");
    await rawHold(pb, "11:00", "11:20", -60_000);
    await rawHold(pb, "11:20", "11:50", -60_000);
    const s3 = starts(await getAvailableSlots(doctorProfileId, DAY));
    assert(s3.includes("11:00") && s3.includes("11:20") && s3.includes("11:40"), "expired holds leave their slots available");
    const h3 = await hold(pc, "11:00", "11:20");
    assert(h3.slotStartTime === "11:00" && (await prisma.slotHold.findUnique({ where: { id: h3.id } }))?.patientId === pc, "a new hold succeeds over an expired hold with the same start time");
    assert((await prisma.slotHold.count({ where: { doctorProfileId, slotDate: DATE, slotStartTime: "11:00" } })) === 1, "the expired same-start hold was replaced, not duplicated");

    console.log("\n4. Adjacent slots stay bookable");
    await setDuration(30);
    const s4 = starts(await getAvailableSlots(doctorProfileId, DAY));
    assert(!s4.includes("09:00") && s4.includes("09:30"), "09:30–10:00 directly after 09:00–09:30 is available");
    const h4 = await hold(pc, "09:30", "10:00");
    assert(h4.slotStartTime === "09:30", "and can be held");

    console.log("\n5. Confirmation rechecks the range");
    const h5 = await hold(pd, "13:00", "13:30");
    await confirmed(pe, "13:15", "13:45"); // appeared after the hold (e.g. created under a different duration)
    assert((await codeOf(confirmAppointment(pd, { holdId: h5.id, symptoms: "Overlap regression test" }))) === "SLOT_ALREADY_BOOKED", "confirming a hold that now overlaps a booking is rejected");
    assert((await prisma.slotHold.count({ where: { id: h5.id } })) === 1, "the rejected confirmation rolled back (hold not consumed)");
    assert((await prisma.appointment.count({ where: { doctorProfileId, slotStartTime: "13:00", status: "CONFIRMED" } })) === 0, "no overlapping appointment was created");
    const h5b = await hold(pd, "14:00", "14:30");
    const ok5 = await confirmAppointment(pd, { holdId: h5b.id, symptoms: "Overlap regression test" });
    assert(ok5?.status === "CONFIRMED" && ok5.slotStartTime === "14:00", "a free range still confirms normally");

    console.log("\n6. Rescheduling rejects overlaps");
    const moving = await confirmed(pb, "15:00", "15:30");
    await confirmed(pe, "16:10", "16:40");
    const h6 = await rawHold(pb, "16:00", "16:30", 5 * 60_000); // held before 16:10–16:40 existed
    const r6 = await codeOf(rescheduleAppointment({ id: pb, role: "PATIENT" }, moving.id, h6.id, { slotDate: DAY, slotStartTime: "15:00" }));
    assert(r6 === "SLOT_ALREADY_BOOKED", "moving into a range that overlaps another booking is rejected");
    const after6 = await prisma.appointment.findUnique({ where: { id: moving.id } });
    assert(after6?.slotStartTime === "15:00" && (await prisma.slotHold.count({ where: { id: h6.id } })) === 1, "the appointment and its hold are unchanged");
    const h6b = await hold(pb, "15:30", "16:00");
    const r6b = await codeOf(rescheduleAppointment({ id: pb, role: "PATIENT" }, moving.id, h6b.id, { slotDate: DAY, slotStartTime: "15:00" }));
    const moved = await prisma.appointment.findUnique({ where: { id: moving.id } });
    assert(r6b === "OK" && moved?.slotStartTime === "15:30", "moving into the adjacent free slot succeeds (the appointment's own range is excluded)");

    console.log("\n7. Concurrent overlapping attempts cannot both succeed");
    let releaseFirst = () => {};
    let signalLocked = () => {};
    const firstHasLock = new Promise<void>((r) => { signalLocked = r; });
    const firstTx = prisma.$transaction(async (tx) => {
      await lockDoctorSlots(tx, doctorProfileId);
      await tx.slotHold.create({ data: { patientId: pa, doctorProfileId, slotDate: DATE, slotStartTime: "17:10", slotEndTime: "17:40", expiresAt: new Date(Date.now() + 300_000) } });
      signalLocked();
      await new Promise<void>((r) => { releaseFirst = r; });
    }, { timeout: 15_000 });
    await firstHasLock;
    let racingDone = false;
    const racing = codeOf(hold(pc, "17:00", "17:30")).finally(() => { racingDone = true; }); // must wait for the lock
    await sleep(400);
    assert(!racingDone, "the second request waits while the first holds the doctor's slot lock");
    releaseFirst();
    await firstTx;
    assert((await racing) === "SLOT_UNAVAILABLE", "after the first commits, the overlapping request sees 17:10–17:40 and is rejected");
    const same = await Promise.all([hold(pc, "12:00", "12:30"), hold(pd, "12:00", "12:30"), hold(pe, "12:00", "12:30")].map(codeOf));
    assert(same.filter((c) => c === "OK").length === 1 && same.filter((c) => c === "SLOT_UNAVAILABLE").length === 2, "three simultaneous requests for one slot: exactly one wins");

    console.log("\n8. Same-start double booking is still prevented");
    await confirmed(pa, "16:00", "16:30").catch(() => null); // may already be blocked by the index
    const dup = await codeOf(confirmed(pb, "16:00", "16:30"));
    assert(dup === "P2002", "the partial unique index still rejects a second CONFIRMED appointment at the same start");
    assert((await codeOf(hold(pc, "16:00", "16:30"))) === "SLOT_UNAVAILABLE", "and the slot cannot be held");
  } catch (error) {
    console.error("\n💥 Unexpected error:", error);
    failed++;
  } finally {
    await cleanup().catch((e) => { console.error("cleanup failed:", e); failed++; });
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
