/**
 * Medication reminder job tests. Uses an injected clock and a scoped worker; no
 * real email is sent and no global background job runs.
 * Run: pnpm --filter @healthcare/api test:medication-reminders
 */
import { PrismaClient, type Prisma } from "@prisma/client";
import { hashPassword } from "../src/auth/password.js";
import {
  generateDueMedicationReminders,
  runMedicationReminderJob,
  FREQUENCY_TIMES,
} from "../src/jobs/medication-reminder.job.js";
import { processPendingNotifications } from "../src/notifications/notification.sender.js";
import { setEmailSender, resetEmailSender, type EmailPayload } from "../src/notifications/email.sender.js";

const prisma = new PrismaClient();

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.NODE_ENV = "test";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const P = "m15t_";
const BY = "m15x_"; // fixtures outside the worker scope (stand-in for other local records)
const OWN_SCOPE: Prisma.MedicationWhereInput = { prescription: { visitNote: { appointment: { patient: { email: { startsWith: P } } } } } };

const D = "2026-09-07"; // a Monday
const addDays = (date: string, n: number) => { const dt = new Date(`${date}T00:00:00Z`); dt.setUTCDate(dt.getUTCDate() + n); return dt.toISOString().slice(0, 10); };
/** Instant of a Kolkata wall-clock time, computed independently of the helper under test (IST = UTC+5:30). */
const ist = (date: string, hhmm: string, plusMs = 0) => {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mm) - 330 * 60_000 + plusMs);
};
const utcDate = (s: string) => new Date(`${s}T00:00:00.000Z`);
const MIN = 60_000;

async function cleanupPrefix(prefix: string) {
  const patient = { appointment: { patient: { email: { startsWith: prefix } } } };
  await prisma.notification.deleteMany({ where: { user: { email: { startsWith: prefix } } } });
  await prisma.medicationReminder.deleteMany({ where: { medication: { prescription: { visitNote: patient } } } });
  await prisma.medication.deleteMany({ where: { prescription: { visitNote: patient } } });
  await prisma.prescription.deleteMany({ where: { visitNote: patient } });
  await prisma.visitNote.deleteMany({ where: patient });
  await prisma.appointment.deleteMany({ where: { patient: { email: { startsWith: prefix } } } });
  await prisma.doctorProfile.deleteMany({ where: { user: { email: { startsWith: prefix } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: prefix } } });
  await prisma.specialisation.deleteMany({ where: { name: { startsWith: prefix } } });
}
async function dropFailureTrigger() {
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS m15_fail_med_notification_trg ON "Notification"`);
  await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS m15_fail_med_notification()`);
}
async function cleanup() {
  await dropFailureTrigger();
  await cleanupPrefix(P);
  await cleanupPrefix(BY);
}

/** Patient + doctor + completed appointment + visit note + prescription. */
async function mkFixture(prefix: string) {
  const hash = await hashPassword("ValidPass123");
  const spec = await prisma.specialisation.create({ data: { name: `${prefix}Spec` } });
  const doctor = await prisma.user.create({ data: { email: `${prefix}doc@t.dev`, passwordHash: hash, firstName: "D", lastName: "T", role: "DOCTOR" } });
  const profile = await prisma.doctorProfile.create({ data: { userId: doctor.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } });
  const patient = await prisma.user.create({ data: { email: `${prefix}pat@t.dev`, passwordHash: hash, firstName: "P", lastName: "T", role: "PATIENT" } });
  const appt = await prisma.appointment.create({ data: { patientId: patient.id, doctorProfileId: profile.id, slotDate: utcDate("2026-01-05"), slotStartTime: "09:00", slotEndTime: "09:30", status: "COMPLETED" } });
  const note = await prisma.visitNote.create({ data: { appointmentId: appt.id, doctorNotes: "synthetic" } });
  const prescription = await prisma.prescription.create({ data: { visitNoteId: note.id } });
  return { patientId: patient.id, prescriptionId: prescription.id };
}

type Frequency = "ONCE_DAILY" | "TWICE_DAILY" | "THREE_TIMES_DAILY" | "EVERY_8_HOURS" | "EVERY_12_HOURS";
let prescriptionId = "";
let bystanderPrescriptionId = "";
let patientId = "";
let seq = 0;
const mkMed = (o: { frequency?: Frequency; start?: string; end?: string; isActive?: boolean; name?: string; dosage?: string; instructions?: string | null; presc?: string } = {}) =>
  prisma.medication.create({
    data: {
      prescriptionId: o.presc ?? prescriptionId,
      name: o.name ?? `Med${++seq}`,
      dosage: o.dosage ?? "10mg",
      frequency: o.frequency ?? "ONCE_DAILY",
      duration: "7 days",
      instructions: o.instructions === undefined ? null : o.instructions,
      startDate: utcDate(o.start ?? D),
      endDate: utcDate(o.end ?? D),
      isActive: o.isActive ?? true,
    },
  });
const scopeFor = (...ids: string[]): Prisma.MedicationWhereInput => ({ id: { in: ids } });
const run = (now: Date, ids: string[], timeZone = "Asia/Kolkata") => generateDueMedicationReminders({ now, timeZone, scope: scopeFor(...ids) });
const remindersOf = (medId: string) => prisma.medicationReminder.findMany({ where: { medicationId: medId }, orderBy: { scheduledTime: "asc" } });
const times = async (medId: string) => (await remindersOf(medId)).map((r) => r.scheduledTime);

async function runTests() {
  console.log("\n🧪 FREQUENCY SCHEDULES (each dose created when it becomes due)");
  assert(JSON.stringify(FREQUENCY_TIMES) === JSON.stringify({
    ONCE_DAILY: ["08:00"], TWICE_DAILY: ["08:00", "20:00"], THREE_TIMES_DAILY: ["08:00", "14:00", "20:00"],
    EVERY_8_HOURS: ["06:00", "14:00", "22:00"], EVERY_12_HOURS: ["08:00", "20:00"],
  }), "1. The five frequency schedules are unchanged");
  for (const freq of Object.keys(FREQUENCY_TIMES) as Frequency[]) {
    const med = await mkMed({ frequency: freq });
    let total = 0;
    for (const t of FREQUENCY_TIMES[freq]) total += await run(ist(D, t), [med.id]);
    assert(total === FREQUENCY_TIMES[freq].length && JSON.stringify(await times(med.id)) === JSON.stringify(FREQUENCY_TIMES[freq]), `1b. ${freq}: ${FREQUENCY_TIMES[freq].join(", ")} each created exactly at its time`);
  }

  console.log("\n🧪 NOT BEFORE THE SCHEDULED TIME");
  const early = await mkMed({ frequency: "THREE_TIMES_DAILY" });
  assert((await run(ist(D, "00:00"), [early.id])) === 0, "2. Nothing at the start of the day");
  assert((await run(ist(D, "07:59", 59_999), [early.id])) === 0 && (await remindersOf(early.id)).length === 0, "2b. Nothing one millisecond before 08:00");
  assert((await run(ist(D, "08:00"), [early.id])) === 1 && (await times(early.id)).join() === "08:00", "2c. Created at exactly 08:00, and only the 08:00 reminder (14:00 and 20:00 stay in the future)");
  assert((await run(ist(D, "13:59", 59_999), [early.id])) === 0, "2d. Still nothing before 14:00");

  console.log("\n🧪 60-MINUTE GRACE WINDOW");
  const g1 = await mkMed();
  assert((await run(ist(D, "08:00", 30 * MIN), [g1.id])) === 1, "3. 30 minutes late: still created");
  const g2 = await mkMed();
  assert((await run(ist(D, "08:00", 60 * MIN), [g2.id])) === 1, "3b. Exactly 60 minutes late: created");
  const g3 = await mkMed();
  assert((await run(ist(D, "08:00", 60 * MIN + 1), [g3.id])) === 0 && (await remindersOf(g3.id)).length === 0, "3c. 60 minutes and 1 ms late: skipped");
  const g4 = await mkMed({ frequency: "TWICE_DAILY" });
  assert((await run(ist(D, "19:00"), [g4.id])) === 0, "3d. Missed 08:00 dose is not created later in the day");
  assert((await run(ist(D, "20:10"), [g4.id])) === 1 && (await times(g4.id)).join() === "20:00", "3e. The 20:00 dose is created at 20:10; the missed 08:00 dose never is");

  console.log("\n🧪 MULTIPLE REMINDERS DUE AT DIFFERENT TIMES");
  const once = await mkMed({ frequency: "ONCE_DAILY" });
  const twice = await mkMed({ frequency: "TWICE_DAILY" });
  const three = await mkMed({ frequency: "THREE_TIMES_DAILY" });
  assert((await run(ist(D, "08:10"), [once.id, twice.id, three.id])) === 3, "4. Three medications due at 08:00 produce three reminders at 08:10");
  assert((await run(ist(D, "14:20"), [once.id, twice.id, three.id])) === 1 && (await times(three.id)).join() === "08:00,14:00", "4b. At 14:20 only the three-times-daily 14:00 dose is due");
  assert((await run(ist(D, "20:30"), [once.id, twice.id, three.id])) === 2, "4c. At 20:30 the twice-daily and three-times-daily 20:00 doses are due");
  assert((await times(once.id)).length === 1 && (await times(twice.id)).join() === "08:00,20:00" && (await times(three.id)).join() === "08:00,14:00,20:00", "4d. Each medication ends with exactly its own doses");

  console.log("\n🧪 INCLUSIVE START AND END DATES, INACTIVE MEDICATIONS");
  const sameDay = await mkMed({ start: D, end: D });
  assert((await run(ist(D, "08:00"), [sameDay.id])) === 1, "5. Start date = end date = today: created");
  const lastDay = await mkMed({ start: addDays(D, -3), end: D });
  assert((await run(ist(D, "08:00"), [lastDay.id])) === 1, "5b. The end date itself is included");
  const firstDay = await mkMed({ start: D, end: addDays(D, 5) });
  assert((await run(ist(D, "08:00"), [firstDay.id])) === 1, "5c. The start date itself is included");
  const notStarted = await mkMed({ start: addDays(D, 1), end: addDays(D, 5) });
  assert((await run(ist(D, "08:00"), [notStarted.id])) === 0, "5d. Not started yet: skipped");
  const ended = await mkMed({ start: addDays(D, -5), end: addDays(D, -1) });
  assert((await run(ist(D, "08:00"), [ended.id])) === 0, "5e. Already ended: skipped");
  const span = await mkMed({ start: D, end: addDays(D, 2) });
  assert((await run(ist(addDays(D, 2), "08:00"), [span.id])) === 1 && (await remindersOf(span.id))[0].scheduledDate.toISOString().startsWith(addDays(D, 2)), "5f. A later day inside the range is reminded for that day");
  assert((await run(ist(addDays(D, 3), "08:00"), [span.id])) === 0, "5g. The day after the end date: skipped");
  const inactive = await mkMed({ isActive: false });
  assert((await run(ist(D, "08:00"), [inactive.id])) === 0 && (await remindersOf(inactive.id)).length === 0, "5h. Inactive medication is skipped");

  console.log("\n🧪 CLINIC TIME ZONE: MIDNIGHT BOUNDARIES");
  const lateIst = await mkMed({ frequency: "EVERY_8_HOURS", start: "2026-09-06", end: "2026-09-06" });
  assert((await run(ist("2026-09-06", "22:30"), [lateIst.id])) === 1, "6. Kolkata 22:30 on 6 Sep: the 22:00 dose (30 minutes late) is created");
  const lateRow = (await remindersOf(lateIst.id))[0];
  assert(lateRow.scheduledTime === "22:00" && lateRow.scheduledDate.toISOString().startsWith("2026-09-06"), "6b. It is recorded against the clinic date 6 Sep, time 22:00");
  const afterMidnight = await mkMed({ frequency: "EVERY_8_HOURS", start: "2026-09-06", end: "2026-09-06" });
  assert((await run(new Date("2026-09-06T19:00:00Z"), [afterMidnight.id])) === 0, "6c. 00:30 IST on 7 Sep (still 6 Sep in UTC): the clinic date is 7 Sep, so a medication that ended 6 Sep is inactive");
  const nextDay = await mkMed({ frequency: "EVERY_8_HOURS", start: "2026-09-07", end: "2026-09-07" });
  assert((await run(new Date("2026-09-06T19:00:00Z"), [nextDay.id])) === 0, "6d. Nothing is due at 00:30 IST");
  assert((await run(ist("2026-09-07", "06:00"), [nextDay.id])) === 1, "6e. The 06:00 dose is created at 06:00 IST");

  const kiritimati = await mkMed({ start: "2026-09-07", end: "2026-09-07" });
  const kiriUtcDay = await mkMed({ start: "2026-09-06", end: "2026-09-06" });
  const kNow = new Date("2026-09-06T18:00:00Z"); // 08:00 on 7 Sep in UTC+14, but 6 Sep in UTC
  assert((await run(kNow, [kiritimati.id], "Pacific/Kiritimati")) === 1 && (await remindersOf(kiritimati.id))[0].scheduledDate.toISOString().startsWith("2026-09-07"), "7. UTC+14: the dose is created for the clinic date (7 Sep) even though the UTC date is 6 Sep");
  assert((await run(kNow, [kiriUtcDay.id], "Pacific/Kiritimati")) === 0, "7b. A medication only valid on the UTC date is not reminded");
  const la = await mkMed({ frequency: "TWICE_DAILY", start: "2026-09-07", end: "2026-09-07" });
  assert((await run(new Date("2026-09-08T03:00:00Z"), [la.id], "America/Los_Angeles")) === 1 && (await times(la.id)).join() === "20:00", "7c. UTC-7: 20:00 on the clinic date 7 Sep (8 Sep in UTC) is created");

  console.log("\n🧪 SERVER TIME ZONE DOES NOT AFFECT SCHEDULING");
  const originalTz = process.env.TZ;
  let allSame = true;
  for (const tz of ["UTC", "Asia/Kolkata", "America/Los_Angeles", "Pacific/Kiritimati"]) {
    process.env.TZ = tz;
    const m = await mkMed({ frequency: "EVERY_8_HOURS", start: "2026-09-06", end: "2026-09-07" });
    const a = await run(ist("2026-09-06", "22:30"), [m.id]);
    const b = await run(ist("2026-09-07", "06:05"), [m.id]);
    const rows = await remindersOf(m.id);
    if (a !== 1 || b !== 1 || rows.map((r) => `${r.scheduledDate.toISOString().slice(0, 10)} ${r.scheduledTime}`).join() !== "2026-09-07 06:00,2026-09-06 22:00") allSame = false;
  }
  if (originalTz === undefined) delete process.env.TZ; else process.env.TZ = originalTz;
  assert(allSame, "8. Identical reminders under server time zones UTC, Asia/Kolkata, America/Los_Angeles and Pacific/Kiritimati");

  console.log("\n🧪 DAYLIGHT SAVING (America/New_York)");
  const spring = await mkMed({ frequency: "EVERY_8_HOURS", start: "2026-03-08", end: "2026-03-08" });
  assert((await run(new Date("2026-03-08T09:59:59Z"), [spring.id], "America/New_York")) === 0, "9. Spring-forward day: 05:59:59 EDT is before the 06:00 dose");
  assert((await run(new Date("2026-03-08T10:00:00Z"), [spring.id], "America/New_York")) === 1 && (await times(spring.id)).join() === "06:00", "9b. The 06:00 dose is due at 10:00 UTC (EDT), not 11:00 UTC");
  const autumn = await mkMed({ frequency: "EVERY_8_HOURS", start: "2026-11-01", end: "2026-11-01" });
  assert((await run(new Date("2026-11-01T10:59:59Z"), [autumn.id], "America/New_York")) === 0, "9c. Autumn-repeat day: 10:59:59 UTC is before the 06:00 dose");
  assert((await run(new Date("2026-11-01T11:00:00Z"), [autumn.id], "America/New_York")) === 1, "9d. The 06:00 dose is due at 11:00 UTC (EST)");

  console.log("\n🧪 DUPLICATE PREVENTION");
  const dup = await mkMed();
  const now = ist(D, "08:05");
  assert((await run(now, [dup.id])) === 1 && (await run(now, [dup.id])) === 0 && (await run(ist(D, "08:20"), [dup.id])) === 0, "10. Repeated executions create nothing more");
  assert((await remindersOf(dup.id)).length === 1 && (await prisma.notification.count({ where: { type: "MEDICATION_REMINDER", referenceId: (await remindersOf(dup.id))[0].id } })) === 1, "10b. One reminder and one notification");
  const race = await mkMed();
  const counts = await Promise.all([run(now, [race.id]), run(now, [race.id]), run(now, [race.id])]);
  assert(counts.reduce((a, b) => a + b, 0) === 1 && (await remindersOf(race.id)).length === 1, "10c. Three simultaneous executions create exactly one reminder (unique key)");
  const raceReminder = (await remindersOf(race.id))[0];
  assert((await prisma.notification.count({ where: { type: "MEDICATION_REMINDER", referenceId: raceReminder.id } })) === 1 && raceReminder.notificationId !== null, "10d. Losing executions left no orphan notification and the winner is linked");
  const pre = await mkMed();
  await prisma.medicationReminder.create({ data: { medicationId: pre.id, patientId, scheduledDate: utcDate(D), scheduledTime: "08:00" } });
  assert((await run(now, [pre.id])) === 0 && (await prisma.notification.count({ where: { userId: patientId, type: "MEDICATION_REMINDER", referenceType: "medication_reminder", referenceId: (await remindersOf(pre.id))[0].id } })) === 0, "10e. An existing reminder row for the same dose is respected (no new reminder or notification)");

  console.log("\n🧪 OVERLAP GUARD AND SCHEDULED ENTRY POINT");
  const guarded = await mkMed();
  const g = await Promise.all([
    runMedicationReminderJob({ now, timeZone: "Asia/Kolkata", scope: scopeFor(guarded.id) }),
    runMedicationReminderJob({ now, timeZone: "Asia/Kolkata", scope: scopeFor(guarded.id) }),
  ]);
  assert(g.slice().sort().join() === "0,1" && (await remindersOf(guarded.id)).length === 1, "11. A second concurrent tick is skipped while the first run is active");
  let rejected = false;
  await runMedicationReminderJob({ now, scope: { thisFieldDoesNotExist: 1 } as any }).catch(() => { rejected = true; });
  const afterError = await mkMed();
  assert(rejected && (await runMedicationReminderJob({ now, timeZone: "Asia/Kolkata", scope: scopeFor(afterError.id) })) === 1, "11b. The guard is released after an error (next run proceeds)");

  console.log("\n🧪 ATOMIC CREATION AND notificationId");
  const atomic = await mkMed();
  await run(now, [atomic.id]);
  const rem = (await remindersOf(atomic.id))[0];
  const notif = await prisma.notification.findFirstOrThrow({ where: { referenceId: rem.id } });
  assert(rem.notificationId === notif.id, "12. MedicationReminder.notificationId is the created notification's id");
  assert(notif.userId === patientId && notif.type === "MEDICATION_REMINDER" && notif.status === "PENDING" && notif.attempts === 0 && notif.referenceType === "medication_reminder" && notif.referenceId === rem.id, "12b. PENDING MEDICATION_REMINDER notification for the patient, referencing the reminder");
  assert(rem.patientId === patientId && rem.scheduledTime === "08:00" && rem.scheduledDate.toISOString().startsWith(D), "12c. Reminder stores patient, clinic date and time");

  console.log("\n🧪 FAILED NOTIFICATION INSERT ROLLS EVERYTHING BACK");
  const failing = await mkMed();
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION m15_fail_med_notification() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'm15 simulated notification failure'; END; $$ LANGUAGE plpgsql`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER m15_fail_med_notification_trg BEFORE INSERT ON "Notification" FOR EACH ROW WHEN (NEW."type" = 'MEDICATION_REMINDER') EXECUTE FUNCTION m15_fail_med_notification()`);
  let threw = false;
  try { await run(now, [failing.id]); } catch { threw = true; }
  const orphan = (await remindersOf(failing.id)).length;
  await dropFailureTrigger();
  assert(threw, "13. An unrelated database failure is not swallowed");
  assert(orphan === 0, "13b. No orphan MedicationReminder is left behind");
  assert((await run(now, [failing.id])) === 1 && (await remindersOf(failing.id)).length === 1, "13c. After the failure clears, the dose is created normally (nothing was blocked)");

  console.log("\n🧪 EMAIL PRIVACY");
  const secret = await mkMed({ name: "Zyloprim-TestDrug", dosage: "123mg", instructions: "take with warm milk", frequency: "ONCE_DAILY" });
  await run(now, [secret.id]);
  const sRem = (await remindersOf(secret.id))[0];
  const sNotif = await prisma.notification.findFirstOrThrow({ where: { referenceId: sRem.id } });
  assert(sNotif.subject === "CareSync — Medication Reminder" && sNotif.body === "You have a medication reminder due now. Please sign in to CareSync to view your medication schedule.", "14. Subject and body are exactly the neutral text");
  assert(!/Zyloprim|123mg|warm milk|TestDrug/i.test(sNotif.subject + sNotif.body), "14b. No medication name, dosage or instructions in the notification");
  const sent: EmailPayload[] = [];
  setEmailSender({ send: async (p) => { sent.push(p); } });
  const delivered = await processPendingNotifications({ id: sNotif.id }); // outbox sender, exact id only
  resetEmailSender();
  assert(delivered.sent === 1 && sent.length === 1 && sent[0].body === sNotif.body && sent[0].subject === sNotif.subject && !/Zyloprim|123mg|warm milk|symptom|diagnos/i.test(sent[0].subject + sent[0].body), "14c. The existing outbox sender delivers it (fake sender); the email text is neutral");

  console.log("\n🧪 SCOPED WORKER IGNORES UNRELATED MEDICATIONS");
  const bystander = await mkMed({ presc: bystanderPrescriptionId });
  const own = await mkMed();
  const scoped = await generateDueMedicationReminders({ now: ist(D, "09:00", 0), timeZone: "Asia/Kolkata", scope: OWN_SCOPE });
  assert((await remindersOf(bystander.id)).length === 0, "15. A due medication outside the scope gets no reminder");
  assert((await remindersOf(own.id)).length === 1 && scoped >= 1, "15b. The in-scope medication does");
  assert((await prisma.notification.count({ where: { user: { email: { startsWith: BY } } } })) === 0, "15c. No notification was created for the out-of-scope patient");
}

async function run_() {
  console.log("══════════════════════════════════════════════════");
  console.log("  Medication Reminder Tests");
  console.log("══════════════════════════════════════════════════");
  try {
    await cleanup();
    const main = await mkFixture(P);
    prescriptionId = main.prescriptionId;
    patientId = main.patientId;
    bystanderPrescriptionId = (await mkFixture(BY)).prescriptionId;
    await runTests();
  } catch (e) { console.error("\n💥", e); failed++; } finally {
    resetEmailSender();
    await cleanup();
    await prisma.$disconnect();
  }
  console.log(`\n══════════════════════════════════════════════════`);
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length) failures.forEach((f) => console.log(`    - ${f}`));
  console.log("══════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}
run_();
