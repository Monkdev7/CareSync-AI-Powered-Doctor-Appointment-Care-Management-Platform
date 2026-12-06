/**
 * Appointment reminder tests. Uses an injected clock and scoped fixtures; no real
 * email is sent and no global background job runs.
 * Run: pnpm --filter @healthcare/api test:appointment-reminders
 */
import { PrismaClient, type Prisma } from "@prisma/client";
import { hashPassword } from "../src/auth/password.js";
import {
  generateDueAppointmentReminders,
  runAppointmentReminderJob,
  resolveAppointmentReminderLeadHours,
} from "../src/jobs/appointment-reminder.job.js";
import { createSlotHold, confirmAppointment, cancelAppointment, rescheduleAppointment } from "../src/appointments/appointment.service.js";
import { processPendingNotifications } from "../src/notifications/notification.sender.js";
import { createLeave } from "../src/leaves/leave.service.js";
import { setEmailSender, resetEmailSender, type EmailPayload } from "../src/notifications/email.sender.js";

const prisma = new PrismaClient();

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.NODE_ENV = "test";
process.env.SLOT_HOLD_DURATION_MINUTES = "5";
const originalFrontendUrl = process.env.FRONTEND_URL;
process.env.FRONTEND_URL = "https://caresync.example.test";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const P = "m16t_";
const BY = "m16x_"; // fixtures outside the worker scope (stand-in for other local records)
const OWN_SCOPE: Prisma.AppointmentWhereInput = { patient: { email: { startsWith: P } } };
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const OLD = new Date("2026-01-01T00:00:00Z"); // "booked long ago"
const A = "2026-10-12"; // a Monday
const TZ = "Asia/Kolkata";

const addDays = (date: string, n: number) => { const dt = new Date(`${date}T00:00:00Z`); dt.setUTCDate(dt.getUTCDate() + n); return dt.toISOString().slice(0, 10); };
const utcDate = (s: string) => new Date(`${s}T00:00:00.000Z`);
/** Instant of a wall-clock time at a fixed UTC offset, computed independently of the helper under test. */
const at = (offsetMin: number) => (date: string, hhmm: string) => {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mm) - offsetMin * 60_000);
};
const ist = at(330);

let doctorUserId = "";
let doctorProfileId = "";
let patientId = "";
let bystanderPatientId = "";

async function cleanupPrefix(prefix: string) {
  const own = { appointment: { patient: { email: { startsWith: prefix } } } };
  await prisma.notification.deleteMany({ where: { user: { email: { startsWith: prefix } } } });
  await prisma.appointmentReminder.deleteMany({ where: own });
  await prisma.appointmentReschedule.deleteMany({ where: own });
  await prisma.calendarEvent.deleteMany({ where: own });
  await prisma.symptomSubmission.deleteMany({ where: { patient: { email: { startsWith: prefix } } } });
  await prisma.slotHold.deleteMany({ where: { patientId: { in: (await prisma.user.findMany({ where: { email: { startsWith: prefix } }, select: { id: true } })).map((u) => u.id) } } });
  await prisma.appointment.deleteMany({ where: { patient: { email: { startsWith: prefix } } } });
}
async function dropFailureTrigger() {
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS m16_fail_appt_reminder_trg ON "Notification"`);
  await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS m16_fail_appt_reminder()`);
}
async function cleanup() {
  await dropFailureTrigger();
  await cleanupPrefix(P);
  await cleanupPrefix(BY);
  await prisma.doctorLeave.deleteMany({ where: { doctorProfile: { user: { email: { startsWith: P } } } } });
  await prisma.doctorWorkingHour.deleteMany({ where: { doctorProfile: { user: { email: { startsWith: P } } } } });
  await prisma.doctorProfile.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: BY } } });
  await prisma.specialisation.deleteMany({ where: { name: { startsWith: P } } });
}

async function setup() {
  await cleanup();
  const hash = await hashPassword("ValidPass123");
  const spec = await prisma.specialisation.create({ data: { name: `${P}Spec` } });
  const doctor = await prisma.user.create({ data: { email: `${P}doc@t.dev`, passwordHash: hash, firstName: "Asha", lastName: "Rao", role: "DOCTOR" } });
  doctorUserId = doctor.id;
  doctorProfileId = (await prisma.doctorProfile.create({ data: { userId: doctor.id, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } })).id;
  await prisma.doctorWorkingHour.create({ data: { doctorProfileId, dayOfWeek: "MONDAY", startTime: "09:00", endTime: "12:00", isActive: true } });
  patientId = (await prisma.user.create({ data: { email: `${P}pat@t.dev`, passwordHash: hash, firstName: "Ravi", lastName: "Kumar", role: "PATIENT" } })).id;
  bystanderPatientId = (await prisma.user.create({ data: { email: `${BY}pat@t.dev`, passwordHash: hash, firstName: "By", lastName: "Stander", role: "PATIENT" } })).id;
}

type Status = "CONFIRMED" | "CANCELLED" | "COMPLETED";
let dayCounter = 0;
/** A direct fixture: a fresh date per case so the partial unique index never collides. */
async function mkCase(o: { createdAt?: (thresholdMs: number) => Date; status?: Status; start?: string; end?: string; patient?: string; tz?: (d: string, t: string) => Date; date?: string } = {}) {
  const date = o.date ?? addDays(A, ++dayCounter);
  const start = o.start ?? "09:00";
  const startMs = (o.tz ?? ist)(date, start).getTime();
  const thr = startMs - DAY_MS;
  const appt = await prisma.appointment.create({
    data: {
      patientId: o.patient ?? patientId,
      doctorProfileId,
      slotDate: utcDate(date),
      slotStartTime: start,
      slotEndTime: o.end ?? "09:30",
      status: o.status ?? "CONFIRMED",
      createdAt: o.createdAt ? o.createdAt(thr) : OLD,
    },
  });
  return { appt, date, startMs, thr };
}
const scopeFor = (...ids: string[]): Prisma.AppointmentWhereInput => ({ id: { in: ids } });
const run = (now: number | Date, ids: string[], extra: { timeZone?: string; leadHours?: number } = {}) =>
  generateDueAppointmentReminders({ now: new Date(now), timeZone: extra.timeZone ?? TZ, leadHours: extra.leadHours, scope: scopeFor(...ids) });
/** Every eligible appointment gets two reminders: one for the patient, one for the doctor. */
const PER_APPT = 2;
/** The patient-side reminders of an appointment (the doctor's copy is checked separately). */
const remindersOf = (apptId: string) => prisma.appointmentReminder.findMany({ where: { appointmentId: apptId, userId: { not: doctorUserId } }, orderBy: { createdAt: "asc" } });
const doctorRemindersOf = (apptId: string) => prisma.appointmentReminder.findMany({ where: { appointmentId: apptId, userId: doctorUserId }, orderBy: { createdAt: "asc" } });
const addReschedule = (apptId: string, date: string, createdAt: Date) =>
  prisma.appointmentReschedule.create({
    data: { appointmentId: apptId, actorId: patientId, oldSlotDate: utcDate(date), oldSlotStartTime: "08:30", oldSlotEndTime: "09:00", newSlotDate: utcDate(date), newSlotStartTime: "09:00", newSlotEndTime: "09:30", createdAt },
  });
const actor = { id: "", role: "PATIENT" as const };

/** First Monday at least 14 days after the real current date (the real services validate slots against working hours). */
function realMonday(extraWeeks = 0): string {
  const dt = new Date();
  dt.setUTCDate(dt.getUTCDate() + 14);
  while (dt.getUTCDay() !== 1) dt.setUTCDate(dt.getUTCDate() + 1);
  dt.setUTCDate(dt.getUTCDate() + extraWeeks * 7);
  return dt.toISOString().slice(0, 10);
}
const END: Record<string, string> = { "09:00": "09:30", "09:30": "10:00", "10:00": "10:30", "10:30": "11:00", "11:00": "11:30", "11:30": "12:00" };
async function bookReal(date: string, start: string): Promise<string> {
  const hold = await createSlotHold(patientId, { doctorProfileId, slotDate: date, slotStartTime: start, slotEndTime: END[start] });
  const appt = await confirmAppointment(patientId, { holdId: hold.id, symptoms: "Synthetic test" });
  return appt!.id;
}
async function moveReal(apptId: string, date: string, from: string, to: string) {
  const hold = await createSlotHold(patientId, { doctorProfileId, slotDate: date, slotStartTime: to, slotEndTime: END[to] });
  await rescheduleAppointment({ id: patientId, role: "PATIENT" }, apptId, hold.id, { slotDate: date, slotStartTime: from });
}
const reminderNotification = (reminderId: string) => prisma.notification.findFirst({ where: { referenceId: reminderId, type: "APPOINTMENT_REMINDER" } });

async function runTests() {
  actor.id = patientId;

  console.log("\n🧪 THE 24-HOUR THRESHOLD");
  const c1 = await mkCase();
  assert((await run(c1.thr - 1, [c1.appt.id])) === 0 && (await remindersOf(c1.appt.id)).length === 0, "1. One millisecond before the threshold: no reminder");
  assert((await run(c1.thr, [c1.appt.id])) === PER_APPT, "1b. Exactly 24 hours before: reminder created");
  const r1 = (await remindersOf(c1.appt.id))[0];
  const n1 = (await reminderNotification(r1.id))!;
  assert(r1.userId === patientId && r1.slotStartTime === "09:00" && r1.slotDate.toISOString().startsWith(c1.date) && r1.notificationId === n1.id, "1c. Tracking row: patient, slot, and notificationId populated");
  assert(n1.userId === patientId && n1.type === "APPOINTMENT_REMINDER" && n1.status === "PENDING" && n1.attempts === 0 && n1.referenceType === "appointment_reminder" && n1.referenceId === r1.id, "1d. PENDING APPOINTMENT_REMINDER notification in the outbox, referencing the tracking row");
  const c2 = await mkCase();
  assert((await run(c2.thr - 3 * HOUR_MS, [c2.appt.id])) === 0 && (await run(c2.startMs - 72 * HOUR_MS, [c2.appt.id])) === 0, "2. Appointment outside the window (3 hours / 72 hours early): no reminder");
  const c2b = await mkCase();
  assert((await run(c2b.thr + 6 * HOUR_MS, [c2b.appt.id])) === PER_APPT, "2b. Inside the window: reminder created");

  console.log("\n🧪 BOOKED OR RESCHEDULED INSIDE THE WINDOW");
  const b1 = await mkCase({ createdAt: (t) => new Date(t + HOUR_MS) });
  assert((await run(b1.startMs - HOUR_MS, [b1.appt.id])) === 0 && (await remindersOf(b1.appt.id)).length === 0, "3. Booked 23 hours before the appointment: no reminder");
  const b2 = await mkCase({ createdAt: (t) => new Date(t) });
  assert((await run(b2.thr + 1000, [b2.appt.id])) === PER_APPT, "3b. Booked exactly at the threshold: reminder created");
  const b3 = await mkCase({ createdAt: (t) => new Date(t + 1) });
  assert((await run(b3.thr + HOUR_MS, [b3.appt.id])) === 0, "3c. Booked 1 ms after the threshold: no reminder");
  const rs1 = await mkCase();
  await addReschedule(rs1.appt.id, rs1.date, new Date(rs1.thr + 30 * 60_000));
  assert((await run(rs1.startMs - HOUR_MS, [rs1.appt.id])) === 0, "4. Rescheduled inside the window: no overdue reminder");
  const rs2 = await mkCase();
  await addReschedule(rs2.appt.id, rs2.date, new Date(rs2.thr - 2 * HOUR_MS));
  assert((await run(rs2.thr + HOUR_MS, [rs2.appt.id])) === PER_APPT, "4b. Rescheduled before the threshold: reminder created");
  const rs3 = await mkCase();
  await addReschedule(rs3.appt.id, rs3.date, new Date(rs3.thr - 5 * DAY_MS));
  await addReschedule(rs3.appt.id, rs3.date, new Date(rs3.thr + HOUR_MS)); // the LATEST reschedule counts
  assert((await run(rs3.startMs - HOUR_MS, [rs3.appt.id])) === 0, "4c. Only the latest reschedule matters");

  console.log("\n🧪 STATUS, RECIPIENTS AND CONTENT");
  const cancelled = await mkCase({ status: "CANCELLED" });
  const completed = await mkCase({ status: "COMPLETED" });
  assert((await run(cancelled.thr + HOUR_MS, [cancelled.appt.id])) === 0 && (await run(completed.thr + HOUR_MS, [completed.appt.id])) === 0, "5. CANCELLED and COMPLETED appointments get no reminder");
  // Reminders now go to both the patient and the doctor (PDF requirement).
  assert((await prisma.notification.count({ where: { userId: doctorUserId, type: { not: "APPOINTMENT_REMINDER" } } })) === 0, "6. The doctor has received appointment reminders only (no other notification)");
  const reminderTargets = await prisma.notification.findMany({ where: { type: "APPOINTMENT_REMINDER", user: { email: { startsWith: P } } }, select: { userId: true } });
  assert(reminderTargets.length > 0 && reminderTargets.every((n) => n.userId === patientId || n.userId === doctorUserId) && reminderTargets.filter((n) => n.userId === patientId).length === reminderTargets.filter((n) => n.userId === doctorUserId).length, "6b. Every appointment reminder is addressed to the patient or the doctor, one each");

  const content = await mkCase({ date: A });
  await prisma.symptomSubmission.create({ data: { appointmentId: content.appt.id, patientId, symptoms: "chest pain synthetic", additionalNotes: "private note" } });
  await run(content.thr + HOUR_MS, [content.appt.id]);
  const cr = (await remindersOf(content.appt.id))[0];
  const cn = (await reminderNotification(cr.id))!;
  assert(cn.subject === "Appointment reminder: Mon 12 Oct 2026, 09:00", "7. Subject has the appointment date and time");
  assert(cn.body.includes("Hello Ravi Kumar,") && cn.body.includes("Dr. Asha Rao") && cn.body.includes("Date: Monday, 12 October 2026") && cn.body.includes("Time: 09:00 to 09:30 (Asia/Kolkata, clinic local time)"), "7b. Greeting, doctor, weekday and full date, start/end time and the clinic time zone label");
  assert(cn.body.includes(`Reference: ${content.appt.id}`) && cn.body.includes("https://caresync.example.test") && cn.body.includes("automated message from CareSync"), "7c. Reference, CareSync link and automated footer");
  assert(!/symptom|diagnos|prescri|medicat|chest pain|private note|synthetic/i.test(cn.subject + cn.body), "7d. No symptoms, diagnosis, prescription or other clinical text");

  console.log("\n🧪 DUPLICATE PREVENTION");
  const d1 = await mkCase();
  assert((await run(d1.thr + HOUR_MS, [d1.appt.id])) === PER_APPT && (await run(d1.thr + HOUR_MS, [d1.appt.id])) === 0 && (await run(d1.thr + 2 * HOUR_MS, [d1.appt.id])) === 0, "8. Repeated executions create nothing more");
  assert((await remindersOf(d1.appt.id)).length === 1 && (await prisma.notification.count({ where: { type: "APPOINTMENT_REMINDER", referenceId: (await remindersOf(d1.appt.id))[0].id } })) === 1, "8b. One tracking row and one notification");
  const d2 = await mkCase();
  const counts = await Promise.all([run(d2.thr + HOUR_MS, [d2.appt.id]), run(d2.thr + HOUR_MS, [d2.appt.id]), run(d2.thr + HOUR_MS, [d2.appt.id])]);
  const d2r = await remindersOf(d2.appt.id);
  assert(counts.reduce((a, b) => a + b, 0) === PER_APPT && d2r.length === 1, "8c. Three simultaneous executions create exactly one reminder");
  assert((await prisma.notification.count({ where: { type: "APPOINTMENT_REMINDER", referenceId: d2r[0].id } })) === 1 && d2r[0].notificationId !== null, "8d. No orphan notification from the losing executions");

  console.log("\n🧪 ATOMICITY");
  const t1 = await mkCase();
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION m16_fail_appt_reminder() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'm16 simulated notification failure'; END; $$ LANGUAGE plpgsql`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER m16_fail_appt_reminder_trg BEFORE INSERT ON "Notification" FOR EACH ROW WHEN (NEW."type" = 'APPOINTMENT_REMINDER') EXECUTE FUNCTION m16_fail_appt_reminder()`);
  let threw = false;
  try { await run(t1.thr + HOUR_MS, [t1.appt.id]); } catch { threw = true; }
  const orphans = (await remindersOf(t1.appt.id)).length;
  await dropFailureTrigger();
  assert(threw, "9. An unrelated database failure is not swallowed");
  assert(orphans === 0, "9b. A failed notification insert leaves no tracking row (both rolled back)");
  assert((await run(t1.thr + HOUR_MS, [t1.appt.id])) === PER_APPT && (await remindersOf(t1.appt.id)).length === 1, "9c. Once the failure clears, the reminder is created normally");

  console.log("\n🧪 CANCELLATION CLEANUP");
  const date1 = realMonday();
  const cu = await bookReal(date1, "09:00");
  await run(ist(date1, "09:00").getTime() - 23 * HOUR_MS, [cu]);
  const cuRem = (await remindersOf(cu))[0];
  assert(!!cuRem && (await reminderNotification(cuRem.id)) !== null, "10. Unsent reminder exists before the cancellation");
  await cancelAppointment(actor, cu, "synthetic");
  assert((await remindersOf(cu)).length === 0 && (await reminderNotification(cuRem.id)) === null, "10b. Cancelling removes the unsent reminder tracking row and its notification");
  assert((await prisma.notification.count({ where: { referenceId: cu, type: "CANCELLATION" } })) === 2 && (await prisma.notification.count({ where: { referenceId: cu, type: "BOOKING_CONFIRMATION" } })) === 2, "10c. Booking and cancellation notifications are untouched");
  assert((await run(ist(date1, "09:00").getTime() - 2 * HOUR_MS, [cu])) === 0, "10d. No reminder is generated for the cancelled appointment");

  const cs = await bookReal(date1, "09:30");
  await run(ist(date1, "09:30").getTime() - 23 * HOUR_MS, [cs]);
  const csRem = (await remindersOf(cs))[0];
  await prisma.notification.update({ where: { id: csRem.notificationId! }, data: { status: "SENT", sentAt: new Date(), attempts: 1 } });
  await cancelAppointment(actor, cs);
  const csAfter = await remindersOf(cs);
  assert(csAfter.length === 1 && csAfter[0].id === csRem.id && (await reminderNotification(csRem.id))?.status === "SENT", "11. Cancelling preserves an already-SENT reminder and its notification");

  console.log("\n🧪 RESCHEDULING CLEANUP AND NEW REMINDERS");
  const ru = await bookReal(date1, "10:00");
  await run(ist(date1, "10:00").getTime() - 23 * HOUR_MS, [ru]);
  const ruOld = (await remindersOf(ru))[0];
  await moveReal(ru, date1, "10:00", "10:30");
  assert((await remindersOf(ru)).length === 0 && (await reminderNotification(ruOld.id)) === null, "12. Rescheduling removes the unsent old-slot reminder and its notification");
  assert((await run(ist(date1, "10:30").getTime() - 23 * HOUR_MS, [ru])) === PER_APPT, "12b. The new slot gets a reminder when it meets the 24-hour rule");
  const ruNew = await remindersOf(ru);
  assert(ruNew.length === 1 && ruNew[0].slotStartTime === "10:30" && (await reminderNotification(ruNew[0].id))!.body.includes("10:30 to 11:00"), "12c. It is for the new slot and states the new time");

  const rk = await bookReal(date1, "11:00");
  await run(ist(date1, "11:00").getTime() - 23 * HOUR_MS, [rk]);
  const rkOld = (await remindersOf(rk))[0];
  await prisma.notification.update({ where: { id: rkOld.notificationId! }, data: { status: "SENT", sentAt: new Date(), attempts: 1 } });
  await moveReal(rk, date1, "11:00", "11:30");
  const rkAfterMove = await remindersOf(rk);
  assert(rkAfterMove.length === 1 && rkAfterMove[0].id === rkOld.id && rkAfterMove[0].slotStartTime === "11:00" && (await reminderNotification(rkOld.id))?.status === "SENT", "13. Rescheduling preserves an already-SENT old-slot reminder as history");
  assert((await run(ist(date1, "11:30").getTime() - 23 * HOUR_MS, [rk])) === PER_APPT && (await remindersOf(rk)).length === 2, "13b. The new slot still gets its own reminder (history + new)");

  const date2 = realMonday(1);
  const ri = await bookReal(date2, "09:00");
  await moveReal(ri, date2, "09:00", "09:30");
  const riThr = ist(date2, "09:30").getTime() - DAY_MS;
  await prisma.appointmentReschedule.updateMany({ where: { appointmentId: ri }, data: { createdAt: new Date(riThr + 30 * 60_000) } }); // as if rescheduled 23.5 hours before
  assert((await run(ist(date2, "09:30").getTime() - HOUR_MS, [ri])) === 0, "14. A reschedule inside the 24-hour window gets no immediate reminder");

  console.log("\n🧪 SENDER VALIDATION BEFORE DELIVERY");
  const sent: EmailPayload[] = [];
  setEmailSender({ send: async (p) => { sent.push(p); } });
  const v1 = await mkCase();
  await run(v1.thr + HOUR_MS, [v1.appt.id]);
  const v1n = (await reminderNotification((await remindersOf(v1.appt.id))[0].id))!;
  const w1 = await processPendingNotifications({ id: v1n.id });
  assert(w1.sent === 1 && w1.suppressed === 0 && sent.length === 1 && sent[0].subject === v1n.subject, "15. A valid reminder is delivered through the outbox (fake sender)");
  assert(!/symptom|diagnos|prescri|medicat/i.test(sent[0].body), "15b. The delivered email text has no clinical content");
  sent.length = 0;
  const v2 = await mkCase();
  await run(v2.thr + HOUR_MS, [v2.appt.id]);
  const v2r = (await remindersOf(v2.appt.id))[0];
  await prisma.appointment.update({ where: { id: v2.appt.id }, data: { status: "CANCELLED" } }); // bypass the cancel service cleanup
  const w2 = await processPendingNotifications({ id: v2r.notificationId! });
  assert(w2.sent === 0 && w2.suppressed === 1 && sent.length === 0, "15c. A queued reminder for a cancelled appointment is not delivered");
  assert((await reminderNotification(v2r.id)) === null && (await remindersOf(v2.appt.id)).length === 0, "15d. The stale notification and tracking row are discarded");
  const v3 = await mkCase();
  await run(v3.thr + HOUR_MS, [v3.appt.id]);
  const v3r = (await remindersOf(v3.appt.id))[0];
  await prisma.appointment.update({ where: { id: v3.appt.id }, data: { slotStartTime: "09:30", slotEndTime: "10:00" } });
  const w3 = await processPendingNotifications({ id: v3r.notificationId! });
  assert(w3.sent === 0 && w3.suppressed === 1 && sent.length === 0, "15e. A queued reminder whose slot has changed is not delivered");
  const v4 = await mkCase();
  await run(v4.thr + HOUR_MS, [v4.appt.id]);
  const v4r = (await remindersOf(v4.appt.id))[0];
  await prisma.appointmentReminder.delete({ where: { id: v4r.id } });
  const w4 = await processPendingNotifications({ id: v4r.notificationId! });
  assert(w4.sent === 0 && w4.suppressed === 1, "15f. A reminder without its tracking row is not delivered");
  const legacy = await prisma.notification.create({ data: { userId: patientId, type: "APPOINTMENT_REMINDER", subject: "Legacy", body: "x", status: "PENDING", referenceId: "fake-ref", referenceType: "appointment" } });
  const w5 = await processPendingNotifications({ id: legacy.id });
  assert(w5.sent === 1 && w5.suppressed === 0, "15g. Other APPOINTMENT_REMINDER notifications (no tracking convention) are delivered as before");
  resetEmailSender();

  console.log("\n🧪 OUTAGE RECOVERY");
  const o1 = await mkCase();
  assert((await run(o1.thr + 10 * HOUR_MS, [o1.appt.id])) === PER_APPT, "16. The job was down for 10 hours after the threshold: the reminder is still created while upcoming");
  const o2 = await mkCase();
  assert((await run(o2.startMs, [o2.appt.id])) === 0 && (await run(o2.startMs + 60_000, [o2.appt.id])) === 0, "16b. At or after the start time there is no reminder");
  const o3 = await mkCase();
  assert((await run(o3.startMs - 1, [o3.appt.id])) === PER_APPT, "16c. One millisecond before the start: still created");

  console.log("\n🧪 TIME ZONES");
  const k = await mkCase({ start: "00:30", end: "01:00" });
  assert((await run(k.thr - 1, [k.appt.id])) === 0 && (await run(k.thr, [k.appt.id])) === PER_APPT, "17. 00:30 IST appointment: threshold is the previous day's 00:30 IST (a UTC-day boundary)");
  const k2 = await mkCase({ start: "23:30", end: "23:59" });
  assert((await run(k2.thr, [k2.appt.id])) === PER_APPT, "17b. 23:30 IST appointment");
  const kir = await mkCase({ start: "08:00", tz: at(14 * 60) });
  assert((await run(kir.thr - 1, [kir.appt.id], { timeZone: "Pacific/Kiritimati" })) === 0 && (await run(kir.thr, [kir.appt.id], { timeZone: "Pacific/Kiritimati" })) === PER_APPT, "17c. UTC+14: threshold uses the clinic date, not the UTC date");
  const la = await mkCase({ date: "2026-10-20", start: "20:00", end: "20:30", tz: at(-7 * 60) }); // PDT (UTC-7) on this date
  assert((await run(la.thr, [la.appt.id], { timeZone: "America/Los_Angeles" })) === PER_APPT, "17d. UTC-7 evening appointment");
  const ny = await mkCase({ date: "2026-03-08", start: "09:00", tz: at(-240) }); // 09:00 EDT, after spring-forward
  assert((await run(Date.parse("2026-03-07T12:59:59Z"), [ny.appt.id], { timeZone: "America/New_York" })) === 0 && (await run(Date.parse("2026-03-07T13:00:00Z"), [ny.appt.id], { timeZone: "America/New_York" })) === PER_APPT, "17e. Spring-forward day: 09:00 EDT is 13:00 UTC, so the reminder is due 13:00 UTC the day before");
  const originalTz = process.env.TZ;
  let allSame = true;
  for (const tz of ["UTC", "Asia/Kolkata", "America/Los_Angeles", "Pacific/Kiritimati"]) {
    process.env.TZ = tz;
    const m = await mkCase();
    const early = await run(m.thr - 1, [m.appt.id]);
    const exact = await run(m.thr, [m.appt.id]);
    if (early !== 0 || exact !== PER_APPT) allSame = false;
  }
  if (originalTz === undefined) delete process.env.TZ; else process.env.TZ = originalTz;
  assert(allSame, "18. Identical behaviour under server time zones UTC, Asia/Kolkata, America/Los_Angeles and Pacific/Kiritimati");

  console.log("\n🧪 LEAD TIME CONFIGURATION");
  const l1 = await mkCase();
  assert((await run(l1.startMs - 40 * HOUR_MS, [l1.appt.id])) === 0, "19. 40 hours before: not due with the default 24-hour lead time");
  assert((await run(l1.startMs - 40 * HOUR_MS, [l1.appt.id], { leadHours: 48 })) === PER_APPT, "19b. Due with a 48-hour lead time");
  assert(resolveAppointmentReminderLeadHours("48") === 48 && resolveAppointmentReminderLeadHours("12.5") === 12.5, "19c. APPOINTMENT_REMINDER_HOURS_BEFORE is honoured");
  assert(["", "  ", "abc", "0", "-5"].every((v) => resolveAppointmentReminderLeadHours(v) === 24), "19d. Blank, invalid, zero or negative values fall back to 24");
  process.env.APPOINTMENT_REMINDER_HOURS_BEFORE = "36";
  const fromEnv = resolveAppointmentReminderLeadHours();
  delete process.env.APPOINTMENT_REMINDER_HOURS_BEFORE;
  assert(fromEnv === 36 && resolveAppointmentReminderLeadHours() === 24, "19e. Read from the environment, 24 when unset");

  console.log("\n🧪 OVERLAP GUARD AND SCOPE ISOLATION");
  const g = await mkCase();
  const results = await Promise.all([
    runAppointmentReminderJob({ now: new Date(g.thr + HOUR_MS), timeZone: TZ, scope: scopeFor(g.appt.id) }),
    runAppointmentReminderJob({ now: new Date(g.thr + HOUR_MS), timeZone: TZ, scope: scopeFor(g.appt.id) }),
  ]);
  assert(results.slice().sort().join() === `0,${PER_APPT}` && (await remindersOf(g.appt.id)).length === 1, "20. A second concurrent tick is skipped while the first run is active");
  let rejected = false;
  await runAppointmentReminderJob({ scope: { thisFieldDoesNotExist: 1 } as any }).catch(() => { rejected = true; });
  const g2 = await mkCase();
  assert(rejected && (await runAppointmentReminderJob({ now: new Date(g2.thr + HOUR_MS), timeZone: TZ, scope: scopeFor(g2.appt.id) })) === PER_APPT, "20b. The guard is released after an error");

  const own = await mkCase();
  const by = await mkCase({ patient: bystanderPatientId, date: own.date, start: "10:00", end: "10:30" }); // due one hour after `own`
  const scoped = await generateDueAppointmentReminders({ now: new Date(by.thr + HOUR_MS), timeZone: TZ, scope: OWN_SCOPE });
  assert((await remindersOf(by.appt.id)).length === 0 && (await prisma.notification.count({ where: { user: { email: { startsWith: BY } } } })) === 0, "21. An out-of-scope due appointment gets no reminder or notification");
  assert((await remindersOf(own.appt.id)).length === 1 && scoped >= 1, "21b. The in-scope appointment does");

  await doctorReminderTests();
}

// ─── Doctor reminders ─────────────────────────────────────────────────────
async function doctorReminderTests() {
  console.log("\n🧪 DOCTOR REMINDERS: CREATION, RECIPIENTS AND CONTENT");
  const dr = await mkCase();
  await prisma.symptomSubmission.create({ data: { appointmentId: dr.appt.id, patientId, symptoms: "chest pain synthetic", additionalNotes: "private note" } });
  assert((await run(dr.thr + HOUR_MS, [dr.appt.id])) === 2, "22. One eligible appointment creates two reminders");
  const pr = await remindersOf(dr.appt.id);
  const dd = await doctorRemindersOf(dr.appt.id);
  assert(pr.length === 1 && dd.length === 1 && pr[0].userId === patientId && dd[0].userId === doctorUserId, "22b. One tracking row for the patient and one for the doctor");
  assert(dd[0].slotStartTime === pr[0].slotStartTime && dd[0].slotDate.getTime() === pr[0].slotDate.getTime() && !!dd[0].notificationId && dd[0].notificationId !== pr[0].notificationId, "22c. Same slot, separate notifications");
  const pn = (await reminderNotification(pr[0].id))!;
  const dn = (await reminderNotification(dd[0].id))!;
  assert(pn.userId === patientId && dn.userId === doctorUserId && dn.type === "APPOINTMENT_REMINDER" && dn.status === "PENDING" && dn.referenceType === "appointment_reminder" && dn.referenceId === dd[0].id, "23. Each notification resolves to its own recipient and tracking row");
  const date = dr.appt.slotDate.toISOString().slice(0, 10);
  assert(dn.subject === pn.subject && dn.subject.startsWith("Appointment reminder: "), "24. Both reminders share the dated subject line");
  assert(dn.body.includes("Hello Dr. Asha Rao,") && dn.body.includes("upcoming appointment with Ravi Kumar") && dn.body.includes("Patient: Ravi Kumar") && dn.body.includes("Time: 09:00 to 09:30 (Asia/Kolkata, clinic local time)") && dn.body.includes(`Reference: ${dr.appt.id}`) && dn.body.includes("View your schedule in CareSync"), "24b. The doctor's reminder names the patient and gives date, time, time zone and reference");
  assert(pn.body.includes("Hello Ravi Kumar,") && pn.body.includes("Doctor: Dr. Asha Rao") && !pn.body.includes("Patient:") && pn.body.includes("View your appointments in CareSync"), "24c. The patient's reminder is unchanged (doctor named, patient wording)");
  assert(!/symptom|diagnos|prescri|medicat|chest pain|private note|synthetic/i.test(dn.subject + dn.body), "24d. The doctor's reminder has no symptoms or other clinical text");
  const [yy, mm, ddd] = date.split("-").map(Number);
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  assert(dn.body.includes(`${ddd} ${months[mm - 1]} ${yy}`) && pn.body.includes(`${ddd} ${months[mm - 1]} ${yy}`), "24e. Both reminders state the appointment date");

  console.log("\n🧪 DOCTOR REMINDERS: DUPLICATES");
  assert((await run(dr.thr + HOUR_MS, [dr.appt.id])) === 0 && (await run(dr.thr + 2 * HOUR_MS, [dr.appt.id])) === 0, "25. Repeated runs create nothing more");
  assert((await doctorRemindersOf(dr.appt.id)).length === 1 && (await prisma.notification.count({ where: { type: "APPOINTMENT_REMINDER", referenceId: dd[0].id } })) === 1, "25b. Still one doctor tracking row and one notification");
  const cc = await mkCase();
  const counts = await Promise.all([run(cc.thr + HOUR_MS, [cc.appt.id]), run(cc.thr + HOUR_MS, [cc.appt.id]), run(cc.thr + HOUR_MS, [cc.appt.id])]);
  assert(counts.reduce((a, b) => a + b, 0) === 2 && (await remindersOf(cc.appt.id)).length === 1 && (await doctorRemindersOf(cc.appt.id)).length === 1, "25c. Three simultaneous runs: exactly one patient and one doctor reminder");
  // An appointment that already has only its patient reminder (made before doctor reminders existed)
  const legacy = await mkCase();
  const legacyRem = await prisma.appointmentReminder.create({ data: { appointmentId: legacy.appt.id, userId: patientId, slotDate: legacy.appt.slotDate, slotStartTime: "09:00" } });
  assert((await run(legacy.thr + HOUR_MS, [legacy.appt.id])) === 1 && (await doctorRemindersOf(legacy.appt.id)).length === 1 && (await remindersOf(legacy.appt.id)).length === 1 && (await remindersOf(legacy.appt.id))[0].id === legacyRem.id, "25d. Only the missing doctor reminder is added to an appointment that already has the patient's");

  console.log("\n🧪 DOCTOR REMINDERS: LIFECYCLE");
  const cancelledCase = await mkCase({ status: "CANCELLED" });
  assert((await run(cancelledCase.thr + HOUR_MS, [cancelledCase.appt.id])) === 0 && (await doctorRemindersOf(cancelledCase.appt.id)).length === 0, "26. A cancelled appointment gets no doctor reminder");
  const dateR = realMonday(2);
  const cu = await bookReal(dateR, "09:00");
  await run(ist(dateR, "09:00").getTime() - 23 * HOUR_MS, [cu]);
  const cuDoc = (await doctorRemindersOf(cu))[0];
  assert(!!cuDoc && (await reminderNotification(cuDoc.id)) !== null, "26b. (setup) a booked appointment has a queued doctor reminder");
  await cancelAppointment(actor, cu, "synthetic");
  assert((await doctorRemindersOf(cu)).length === 0 && (await reminderNotification(cuDoc.id)) === null, "26c. Cancelling removes the unsent doctor reminder and its notification too");
  const ru = await bookReal(dateR, "10:00");
  await run(ist(dateR, "10:00").getTime() - 23 * HOUR_MS, [ru]);
  const ruDocOld = (await doctorRemindersOf(ru))[0];
  await moveReal(ru, dateR, "10:00", "10:30");
  assert((await doctorRemindersOf(ru)).length === 0 && (await reminderNotification(ruDocOld.id)) === null, "27. Rescheduling removes the obsolete doctor reminder");
  assert((await run(ist(dateR, "10:30").getTime() - 23 * HOUR_MS, [ru])) === 2, "27b. The new slot gets fresh patient and doctor reminders");
  const ruDocNew = await doctorRemindersOf(ru);
  assert(ruDocNew.length === 1 && ruDocNew[0].slotStartTime === "10:30" && (await reminderNotification(ruDocNew[0].id))!.body.includes("10:30 to 11:00"), "27c. The doctor's new reminder states the new time");

  const sent: EmailPayload[] = [];
  setEmailSender({ send: async (p) => { sent.push(p); } });
  const lv = await mkCase();
  await run(lv.thr + HOUR_MS, [lv.appt.id]);
  const lvIds = [(await remindersOf(lv.appt.id))[0].notificationId!, (await doctorRemindersOf(lv.appt.id))[0].notificationId!];
  const lvDate = lv.appt.slotDate.toISOString().slice(0, 10);
  await createLeave({ doctorProfileId, startDate: lvDate, endDate: lvDate, reason: "synthetic" }, doctorUserId);
  const wl = await processPendingNotifications({ id: { in: lvIds } });
  assert(wl.sent === 0 && wl.suppressed === 2 && sent.length === 0, "28. After a doctor-leave cancellation, neither queued reminder is delivered");
  assert((await prisma.notification.count({ where: { id: { in: lvIds } } })) === 0, "28b. Both stale reminder notifications are discarded");

  console.log("\n🧪 DOCTOR REMINDERS: INDEPENDENT DELIVERY");
  const doctorEmail = (await prisma.user.findUniqueOrThrow({ where: { id: doctorUserId } })).email;
  const patientEmail = (await prisma.user.findUniqueOrThrow({ where: { id: patientId } })).email;
  sent.length = 0;
  let doctorDown = true;
  setEmailSender({ send: async (p) => { if (p.to === doctorEmail && doctorDown) throw new Error("synthetic doctor mailbox failure"); sent.push(p); } });
  const ind = await mkCase();
  await run(ind.thr + HOUR_MS, [ind.appt.id]);
  const pId = (await remindersOf(ind.appt.id))[0].notificationId!;
  const dId = (await doctorRemindersOf(ind.appt.id))[0].notificationId!;
  const w1 = await processPendingNotifications({ id: { in: [pId, dId] } });
  const [p1, d1] = await Promise.all([pId, dId].map((id) => prisma.notification.findUniqueOrThrow({ where: { id } })));
  assert(w1.sent === 1 && w1.failed === 1 && sent.length === 1 && sent[0].to === patientEmail, "29. The patient's reminder is delivered to the patient's address while the doctor's fails");
  assert(p1.status === "SENT" && p1.attempts === 1 && d1.status === "FAILED" && d1.attempts === 1 && !!d1.errorMessage, "29b. Outcomes are tracked separately (patient SENT, doctor FAILED with one attempt)");
  doctorDown = false;
  await prisma.notification.update({ where: { id: dId }, data: { lastAttemptAt: new Date(Date.now() - 10 * 60_000) } }); // backoff elapsed
  const w2 = await processPendingNotifications({ id: { in: [pId, dId] } });
  const [p2, d2] = await Promise.all([pId, dId].map((id) => prisma.notification.findUniqueOrThrow({ where: { id } })));
  assert(w2.sent === 1 && sent.length === 2 && sent[1].to === doctorEmail, "29c. The retry delivers only the doctor's reminder, to the doctor's address");
  assert(p2.status === "SENT" && p2.attempts === 1 && d2.status === "SENT" && d2.attempts === 2, "29d. The patient's reminder is not resent; the doctor's shows two attempts");
  doctorDown = true;
  const ex = await mkCase();
  await run(ex.thr + HOUR_MS, [ex.appt.id]);
  const exD = (await doctorRemindersOf(ex.appt.id))[0].notificationId!;
  for (let i = 0; i < 3; i++) {
    await prisma.notification.update({ where: { id: exD }, data: { lastAttemptAt: new Date(Date.now() - 60 * 60_000) } });
    await processPendingNotifications({ id: exD });
  }
  const exAfter = await prisma.notification.findUniqueOrThrow({ where: { id: exD } });
  const exP = await prisma.notification.findUniqueOrThrow({ where: { id: (await remindersOf(ex.appt.id))[0].notificationId! } });
  assert(exAfter.status === "FAILED" && exAfter.attempts === exAfter.maxAttempts && exP.status === "PENDING", "29e. The doctor's reminder stops at max attempts; the patient's is unaffected");
  resetEmailSender();
}

async function main() {
  console.log("══════════════════════════════════════════════════");
  console.log("  Appointment Reminder Tests");
  console.log("══════════════════════════════════════════════════");
  try {
    await setup();
    await runTests();
  } catch (e) { console.error("\n💥", e); failed++; } finally {
    resetEmailSender();
    if (originalFrontendUrl === undefined) delete process.env.FRONTEND_URL; else process.env.FRONTEND_URL = originalFrontendUrl;
    await cleanup();
    await prisma.$disconnect();
  }
  console.log(`\n══════════════════════════════════════════════════`);
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length) failures.forEach((f) => console.log(`    - ${f}`));
  console.log("══════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}
main();
