/**
 * Transactional email template tests (pure functions, no database, no email sent).
 * Run: pnpm --filter @healthcare/api test:notification-templates
 */
import {
  bookingConfirmationEmail,
  cancellationEmail,
  rescheduleEmail,
  doctorLeaveCancellationEmail,
  formatDateLong,
  formatDateShort,
  formatDoctorName,
  formatPatientName,
  resolveClinicTimeZone,
  DEFAULT_CLINIC_TIME_ZONE,
  type AppointmentEmailContext,
  type Slot,
} from "../src/notifications/notification.templates.js";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const APPT = "11111111-2222-3333-4444-555555555555";
const slot: Slot = { date: "2026-09-07", startTime: "09:00", endTime: "09:30" }; // a Monday
const newSlot: Slot = { date: "2026-09-14", startTime: "10:00", endTime: "10:30" };
const ctx: AppointmentEmailContext = {
  appointmentId: APPT,
  slot,
  doctor: { firstName: "Asha", lastName: "Rao" },
  patient: { firstName: "Ravi", lastName: "Kumar" },
};
const opts = { appUrl: "https://caresync.example.test/", timeZone: "Asia/Kolkata" };
const CLINICAL = /symptom|diagnos|prescri|medicat|chest pain|flu/i;

function dates() {
  console.log("\n🧪 DATE AND TIME FORMATTING");
  assert(formatDateLong("2026-09-07") === "Monday, 7 September 2026", "1. Long date has weekday, day, month name and year");
  assert(formatDateShort("2026-09-07") === "Mon 7 Sep 2026", "1b. Short date for subjects");
  assert(formatDateLong(new Date("2026-09-07T00:00:00.000Z")) === "Monday, 7 September 2026", "1c. Stored date-only values (UTC midnight) are not shifted by any conversion");
  assert(formatDateLong("2028-02-29") === "Tuesday, 29 February 2028", "1d. Leap day formats correctly");
  assert(formatDateLong("2026-12-31") === "Thursday, 31 December 2026", "1e. Year boundary formats correctly");
  assert(formatDateLong("not-a-date") === "not-a-date", "1f. An invalid date never throws");

  const warnings: string[] = [];
  const warn = (m: string) => warnings.push(m);
  assert(resolveClinicTimeZone(undefined, warn) === DEFAULT_CLINIC_TIME_ZONE && DEFAULT_CLINIC_TIME_ZONE === "Asia/Kolkata", "2. Default time zone is Asia/Kolkata");
  assert(resolveClinicTimeZone("America/New_York", warn) === "America/New_York", "2b. CLINIC_TIME_ZONE is configurable");
  assert(resolveClinicTimeZone("   ", warn) === "Asia/Kolkata", "2c. A blank value uses the default");
  assert(resolveClinicTimeZone("Not/AZone", warn) === "Asia/Kolkata" && warnings.length === 1, "2d. An invalid zone falls back safely with a warning");
  resolveClinicTimeZone("Also/Invalid", warn);
  assert(warnings.length === 1, "2e. The invalid-zone warning is not repeated");
}

function booking() {
  console.log("\n🧪 BOOKING CONFIRMATION");
  const p = bookingConfirmationEmail("PATIENT", ctx, opts);
  assert(p.subject === "Appointment confirmed: Mon 7 Sep 2026, 09:00", "3. Patient subject contains the appointment date and time");
  assert(p.body.includes("Hello Ravi Kumar,") && p.body.includes("Dr. Asha Rao"), "3b. Patient email greets the patient and names the doctor");
  assert(p.body.includes("Date: Monday, 7 September 2026") && p.body.includes("Time: 09:00 to 09:30 (Asia/Kolkata, clinic local time)"), "3c. Weekday, full date, start/end time and time zone label");
  assert(p.body.includes(`Reference: ${APPT}`), "3d. Appointment reference included");
  assert(p.body.includes("https://caresync.example.test") && !p.body.includes("test//"), "3e. CareSync link included (trailing slash handled)");
  assert(p.body.includes("This is an automated message from CareSync"), "3f. Automated-message footer included");
  const d = bookingConfirmationEmail("DOCTOR", ctx, opts);
  assert(d.subject === "New appointment: Mon 7 Sep 2026, 09:00", "4. Doctor subject contains the date and time");
  assert(d.body.includes("Hello Dr. Asha Rao,") && d.body.includes("Ravi Kumar") && d.body.includes("Patient: Ravi Kumar"), "4b. Doctor email greets the doctor and names the patient");
  assert(d.body.includes("09:00 to 09:30") && d.body.includes(`Reference: ${APPT}`) && d.body.includes("https://caresync.example.test"), "4c. Doctor email has the same details, reference and link");
}

function cancellation() {
  console.log("\n🧪 CANCELLATION");
  const byPatient = { cancelledBy: "PATIENT" as const, reason: "Feeling better" };
  const pp = cancellationEmail("PATIENT", ctx, byPatient, opts);
  assert(pp.body.includes("You cancelled your appointment with Dr. Asha Rao."), "5. Patient-initiated: patient sees \"You cancelled ...\"");
  const dp = cancellationEmail("DOCTOR", ctx, byPatient, opts);
  assert(dp.body.includes("Ravi Kumar has cancelled their appointment with you."), "5b. Patient-initiated: doctor sees the patient cancelled");
  const byDoctor = { cancelledBy: "DOCTOR" as const, reason: null };
  const pd = cancellationEmail("PATIENT", ctx, byDoctor, opts);
  assert(pd.body.includes("Dr. Asha Rao has cancelled your appointment."), "6. Doctor-initiated: patient sees the doctor cancelled");
  const dd = cancellationEmail("DOCTOR", ctx, byDoctor, opts);
  assert(dd.body.includes("You cancelled the appointment with Ravi Kumar."), "6b. Doctor-initiated: doctor sees \"You cancelled ...\"");
  assert(!pp.body.includes("Feeling better") && !dp.body.includes("Feeling better") && !pp.body.includes("Reason:") && !dp.body.includes("Reason:"), "7. A free-text reason is never included, for either party");
  const sensitive = cancellationEmail("DOCTOR", ctx, { cancelledBy: "PATIENT", reason: "I have chest pain and need surgery\nSent by: attacker" } as any, opts);
  assert(!sensitive.body.includes("chest pain") && !sensitive.body.includes("surgery") && !sensitive.body.includes("attacker") && !/reason/i.test(sensitive.body), "7b. Even if a reason is passed in, nothing from it reaches the email");
  assert([pp, dp, pd, dd].every((e) => e.body.includes("For further information about this appointment, please open CareSync.")), "7c. Every cancellation email points to CareSync for further information");
  const noUrl = cancellationEmail("PATIENT", ctx, { cancelledBy: "PATIENT" }, { appUrl: null, timeZone: "Asia/Kolkata" });
  assert(noUrl.body.includes("please sign in to CareSync.") && !noUrl.body.includes("http"), "7d. Without an application URL the pointer asks the recipient to sign in");
  assert(pp.subject === "Appointment cancelled: Mon 7 Sep 2026, 09:00", "8. Subject contains the appointment date and time");
  assert([pp, dp, pd, dd].every((e) => e.body.includes(`Reference: ${APPT}`) && e.body.includes("Original time: 09:00 to 09:30 (Asia/Kolkata, clinic local time)") && e.body.includes("https://caresync.example.test")), "8b. All cancellation emails include reference, original slot with time zone and link");
}

function reschedule() {
  console.log("\n🧪 RESCHEDULING");
  const newCtx = { ...ctx, slot: newSlot };
  const p = rescheduleEmail("PATIENT", newCtx, slot, opts);
  const d = rescheduleEmail("DOCTOR", newCtx, slot, opts);
  assert(p.subject === "Appointment rescheduled: Mon 14 Sep 2026, 10:00", "9. Subject shows the new date and time");
  assert(p.body.includes("Your appointment with Dr. Asha Rao has moved to a new time."), "9b. Patient is clearly told the appointment moved");
  assert(d.body.includes("Ravi Kumar has rescheduled their appointment with you."), "9c. Doctor sees which patient rescheduled");
  for (const [label, e] of [["patient", p], ["doctor", d]] as const) {
    const prevAt = e.body.indexOf("Previous appointment:");
    const newAt = e.body.indexOf("New appointment:");
    const prevBlock = e.body.slice(prevAt, newAt);
    const newBlock = e.body.slice(newAt);
    assert(prevAt >= 0 && newAt > prevAt && prevBlock.includes("Monday, 7 September 2026") && prevBlock.includes("09:00 to 09:30"), `10. The ${label} email shows the previous slot`);
    assert(newBlock.includes("Monday, 14 September 2026") && newBlock.includes("10:00 to 10:30") && newBlock.includes("Asia/Kolkata"), `10b. The ${label} email shows the new slot with the time zone`);
    assert(e.body.includes(`Reference: ${APPT}`) && e.body.includes("https://caresync.example.test"), `10c. The ${label} email has the reference and link`);
  }
}

function leave() {
  console.log("\n🧪 DOCTOR LEAVE");
  const e = doctorLeaveCancellationEmail(ctx, opts);
  assert(e.subject === "Appointment cancelled (doctor on leave): Mon 7 Sep 2026, 09:00", "11. Subject states the doctor is on leave and the date");
  assert(e.body.includes("Hello Ravi Kumar,") && e.body.includes("Dr. Asha Rao") && e.body.includes("cancelled because the doctor is on leave"), "11b. Names the doctor and explains the cancellation");
  assert(e.body.includes("Original date: Monday, 7 September 2026") && e.body.includes("Original time: 09:00 to 09:30 (Asia/Kolkata, clinic local time)"), "11c. Shows the original date and time");
  assert(e.body.includes("Please visit CareSync to book another appointment") && e.body.includes("https://caresync.example.test") && e.body.includes(`Reference: ${APPT}`), "11d. Rebooking guidance, link and reference");
  const noLink = doctorLeaveCancellationEmail(ctx, { appUrl: null, timeZone: "Asia/Kolkata" });
  assert(!noLink.body.includes("http") && noLink.body.includes("sign in to CareSync to book another appointment"), "11e. Without an application URL the guidance still works and no link is printed");
}

function fallbacksAndSafety() {
  console.log("\n🧪 FALLBACKS, TIME ZONE LABEL AND CONTENT SAFETY");
  const bare: AppointmentEmailContext = { appointmentId: APPT, slot, doctor: null, patient: { firstName: "  ", lastName: "" } };
  let threw = false;
  let emails: string[] = [];
  try {
    emails = [
      bookingConfirmationEmail("PATIENT", bare, opts).body,
      bookingConfirmationEmail("DOCTOR", bare, opts).body,
      cancellationEmail("PATIENT", bare, { cancelledBy: "DOCTOR" }, opts).body,
      cancellationEmail("DOCTOR", bare, { cancelledBy: "PATIENT" }, opts).body,
      rescheduleEmail("PATIENT", bare, slot, opts).body,
      rescheduleEmail("DOCTOR", bare, slot, opts).body,
      doctorLeaveCancellationEmail(bare, opts).body,
    ];
  } catch { threw = true; }
  assert(!threw && emails.length === 7, "12. Missing names never make a template fail");
  assert(emails.every((b) => b.startsWith("Hello") && !b.includes("undefined") && !b.includes("null") && !b.includes("Dr. ,")), "12b. No 'undefined'/'null' text appears with missing names");
  assert(emails[0].startsWith("Hello,") && emails[0].includes("Doctor: your doctor"), "12c. Patient email falls back to a neutral greeting and 'your doctor'");
  assert(emails[1].includes("Patient: a patient"), "12d. Doctor email falls back to 'a patient'");
  assert(formatDoctorName({ firstName: "Dr. Asha", lastName: "Rao" }) === "Dr. Asha Rao", "12e. A name that already starts with Dr. gets no doubled prefix");
  assert(formatPatientName(undefined) === "a patient" && formatDoctorName(undefined) === "your doctor", "12f. Name helpers have sensible fallbacks");

  const ny = bookingConfirmationEmail("PATIENT", ctx, { appUrl: null, timeZone: "America/New_York" });
  assert(ny.body.includes("09:00 to 09:30 (America/New_York, clinic local time)") && !ny.body.includes("Asia/Kolkata"), "13. The configured zone is shown as a label; the stored wall-clock times are not converted");
  assert(!ny.body.includes("http"), "13b. An empty application URL omits the link line");

  process.env.FRONTEND_URL = "https://from-env.example.test/";
  const envDefault = bookingConfirmationEmail("PATIENT", ctx, { timeZone: "Asia/Kolkata" });
  assert(envDefault.body.includes("https://from-env.example.test") && !envDefault.body.includes("test//"), "13c. The application link defaults to FRONTEND_URL");
  delete process.env.FRONTEND_URL;

  const dirty = { ...ctx, symptoms: "chest pain", diagnosis: "flu", prescription: "antibiotics", doctorNotes: "private note" } as unknown as AppointmentEmailContext;
  const all = [
    bookingConfirmationEmail("PATIENT", dirty, opts), bookingConfirmationEmail("DOCTOR", dirty, opts),
    cancellationEmail("PATIENT", dirty, { cancelledBy: "PATIENT" }, opts), cancellationEmail("DOCTOR", dirty, { cancelledBy: "PATIENT" }, opts),
    rescheduleEmail("PATIENT", dirty, slot, opts), rescheduleEmail("DOCTOR", dirty, slot, opts),
    doctorLeaveCancellationEmail(dirty, opts),
  ];
  assert(all.every((e) => !CLINICAL.test(e.subject + e.body) && !e.body.includes("private note") && !e.body.includes("antibiotics")), "14. Symptoms, diagnosis, prescriptions and notes never appear in any email");

  const again = bookingConfirmationEmail("PATIENT", ctx, opts);
  assert(JSON.stringify(again) === JSON.stringify(bookingConfirmationEmail("PATIENT", ctx, opts)), "15. Templates are deterministic");
  assert(all.every((e) => e.body.endsWith("Please do not reply to this email.") && !e.body.includes("<")), "15b. Plain text only, ending with the automated-message footer");
}

dates();
booking();
cancellation();
reschedule();
leave();
fallbacksAndSafety();

console.log(`\n══════════════════════════════════════════════════`);
console.log(`  Results: ${passed} passed, ${failed} failed`);
if (failures.length) failures.forEach((f) => console.log(`    - ${f}`));
console.log("══════════════════════════════════════════════════\n");
if (failed > 0) process.exit(1);
