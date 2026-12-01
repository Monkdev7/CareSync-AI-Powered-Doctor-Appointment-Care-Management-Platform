/**
 * Patient Medications page tests (parsing, load flow, labels and every rendered state).
 *
 * Run: pnpm --filter @healthcare/web test:medications
 * (the web package has no test runner; this reuses the API package's tsx, like the other UI tests)
 *
 * Uses a fake API client and synthetic data only.
 */

import React from "react"; // tests/ is outside the tsconfig include, so tsx uses the classic JSX transform here
import { renderToStaticMarkup } from "react-dom/server";
import MedicationsView, { type MedicationsViewState } from "../src/components/MedicationsView";
import {
  ADHERENCE_NOTE,
  MEDICATIONS_URL,
  counts,
  frequencyLabel,
  loadMedications,
  parseMedication,
  parseMedicationList,
  reminderSummary,
  type ApiResult,
  type MedicationList,
  type MedicationsApi,
  type PatientMedication,
} from "../src/components/medications.logic";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  ✅ ${message}`);
    passed++;
  } else {
    console.error(`  ❌ ${message}`);
    failed++;
    failures.push(message);
  }
}

const med = (over: Partial<PatientMedication> = {}): PatientMedication => ({
  id: "med-1",
  name: "Amoxicillin",
  dosage: "500mg",
  frequency: "TWICE_DAILY",
  duration: "7 days",
  instructions: "Take after food",
  startDate: "2026-12-01",
  endDate: "2026-12-07",
  isActive: true,
  status: "ACTIVE",
  scheduleTimes: ["08:00", "20:00"],
  prescription: { instructions: "Finish the full course", createdAt: "2026-11-30T10:00:00.000Z" },
  appointment: { date: "2026-11-30", doctorName: "Dr. Dana Doc" },
  latestReminder: { scheduledDate: "2026-12-02", scheduledTime: "08:00", deliveryStatus: "SENT", sentAt: "2026-12-02T02:31:00.000Z", readAt: null },
  ...over,
});

const LIST: MedicationList = {
  clinicDate: "2026-12-02",
  timeZone: "Asia/Kolkata",
  medications: [
    med(),
    med({ id: "med-2", name: "Vitamin D", dosage: "1000 IU", frequency: "ONCE_DAILY", scheduleTimes: ["08:00"], status: "UPCOMING", startDate: "2026-12-05", endDate: "2026-12-20", instructions: null, prescription: { instructions: null, createdAt: "" }, latestReminder: null }),
    med({ id: "med-3", name: "Ibuprofen", frequency: "EVERY_8_HOURS", scheduleTimes: ["06:00", "14:00", "22:00"], status: "COMPLETED", startDate: "2026-11-01", endDate: "2026-11-05", latestReminder: { scheduledDate: "2026-11-05", scheduledTime: "22:00", deliveryStatus: "FAILED", sentAt: null, readAt: null } }),
    med({ id: "med-4", name: "Cetirizine", status: "INACTIVE", isActive: false, frequency: "THREE_TIMES_DAILY", scheduleTimes: ["08:00", "14:00", "20:00"], latestReminder: { scheduledDate: "2026-12-02", scheduledTime: "14:00", deliveryStatus: "PENDING", sentAt: null, readAt: null } }),
  ],
};

function fakeApi(handler: () => ApiResult | Promise<ApiResult>) {
  const calls: string[] = [];
  const api: MedicationsApi = { get: async (url) => { calls.push(url); return handler(); } };
  return { api, calls };
}
const ok = (data: unknown): ApiResult => ({ data, error: null });

function render(state: Partial<MedicationsViewState>) {
  const full: MedicationsViewState = { phase: "loaded", list: null, error: null, ...state };
  return renderToStaticMarkup(<MedicationsView state={full} onRetry={() => {}} />);
}
const cardOf = (html: string, id: string) => {
  const start = html.indexOf(`data-medication="${id}"`);
  if (start < 0) return "";
  const next = html.indexOf("data-medication=", start + 10);
  return html.slice(start, next < 0 ? undefined : next);
};

async function testLoading() {
  console.log("\n🧪 A. LOADING, ERRORS AND PARSING");
  const f = fakeApi(() => ok(LIST));
  const r = await loadMedications(f.api, "t");
  assert(r.ok && f.calls.length === 1 && f.calls[0] === MEDICATIONS_URL && MEDICATIONS_URL === "/api/medications", "1. Loads once from GET /api/medications");
  assert(r.ok && r.list.medications.length === 4 && r.list.clinicDate === "2026-12-02" && r.list.timeZone === "Asia/Kolkata", "2. The list, clinic date and time zone are returned");
  const forbidden = await loadMedications(fakeApi(() => ({ data: null, error: { code: "FORBIDDEN", message: "Insufficient permissions" } })).api, "t");
  assert(!forbidden.ok && forbidden.message === "Insufficient permissions", "3. An API error shows the server message");
  const blank = await loadMedications(fakeApi(() => ({ data: null, error: { code: "INTERNAL_ERROR" } })).api, "t");
  assert(!blank.ok && blank.message.length > 0, "4. An error without a message still gives a readable message");
  const net = await loadMedications({ get: async () => { throw new Error("boom internal db detail"); } }, "t");
  assert(!net.ok && !net.message.includes("boom") && !net.message.includes("db detail"), "5. A network failure is generic");
  assert(!(await loadMedications(fakeApi(() => ok(null)).api, "t")).ok && !(await loadMedications(fakeApi(() => ok({ medications: "x" })).api, "t")).ok, "6. A malformed response is an error");

  const empty = parseMedicationList({ clinicDate: "2026-12-02", timeZone: "Asia/Kolkata", medications: [] });
  assert(empty !== null && empty.medications.length === 0, "7. An empty list parses");
  const mixed = parseMedicationList({ medications: [LIST.medications[0], null, { id: 5 }, { ...LIST.medications[0], status: "WHATEVER" }, { ...LIST.medications[0], startDate: "Dec 1" }] });
  assert(mixed !== null && mixed.medications.length === 1, "8. Malformed medication entries are dropped");
  const extra = parseMedication({ ...LIST.medications[0], patientId: "p-1", notificationId: "n-1", rawLlmResponse: "secret", prescription: { ...LIST.medications[0].prescription, visitNoteId: "v-1" } })!;
  const keys = JSON.stringify(extra);
  assert(!keys.includes("patientId") && !keys.includes("notificationId") && !keys.includes("rawLlmResponse") && !keys.includes("visitNoteId"), "9. Unexpected or internal fields are not carried into the UI");
  const badReminder = parseMedication({ ...LIST.medications[0], latestReminder: { deliveryStatus: "TAKEN", scheduledDate: "2026-12-02", scheduledTime: "08:00" } })!;
  assert(badReminder.latestReminder === null, "10. An unknown delivery status (for example 'TAKEN') is not shown");
  const badTimes = parseMedication({ ...LIST.medications[0], scheduleTimes: ["08:00", "25:99", 7, "20:00"] })!;
  assert(JSON.stringify(badTimes.scheduleTimes) === JSON.stringify(["08:00", "20:00"]), "11. Malformed schedule times are dropped");
  const blankInstructions = parseMedication({ ...LIST.medications[0], instructions: "   ", prescription: { instructions: "", createdAt: "" } })!;
  assert(blankInstructions.instructions === null && blankInstructions.prescription.instructions === null, "12. Blank instructions are treated as absent");

  const loading = render({ phase: "loading" });
  assert(loading.includes("Loading your medications") && !loading.includes("data-medication"), "13. The loading state shows a message and no cards");
  const err = render({ phase: "error", error: "Could not reach the server. Please try again." });
  assert(err.includes("alert-error") && err.includes("Could not reach the server") && err.includes("Try again"), "14. The error state shows the message and a retry button");
  assert(render({ phase: "error", error: null }).includes("Could not load your medications"), "15. The error state has a fallback message");
}

async function testRetry() {
  console.log("\n🧪 B. RETRY");
  let calls = 0;
  const flaky: MedicationsApi = { get: async () => { calls++; if (calls === 1) throw new Error("offline"); return ok(LIST); } };
  const first = await loadMedications(flaky, "t");
  assert(!first.ok, "1. The first attempt fails");
  const second = await loadMedications(flaky, "t");
  assert(second.ok && second.list.medications.length === 4 && calls === 2, "2. Retrying loads the list");
  const html = renderToStaticMarkup(<MedicationsView state={{ phase: "error", list: null, error: "x" }} onRetry={() => { calls++; }} />);
  assert(/<button[^>]*>Try again<\/button>/.test(html), "3. The retry button is a real button");
}

function testEmpty() {
  console.log("\n🧪 C. EMPTY STATE");
  const html = render({ list: { clinicDate: "2026-12-02", timeZone: "Asia/Kolkata", medications: [] } });
  assert(html.includes("No medications yet") && html.includes("after a doctor adds a prescription"), "1. A patient with no prescriptions sees a helpful empty state");
  assert(!html.includes("data-medication") && !html.includes("Active</div>"), "2. No cards or counters are shown when empty");
  assert(render({ list: null }).includes("No medications yet"), "3. A missing list is treated as empty");
}

function testList() {
  console.log("\n🧪 D. LIST, FREQUENCY AND SCHEDULE");
  const html = render({ list: LIST });
  assert((html.match(/data-medication=/g) ?? []).length === 4, "1. One card per medication");
  const a = cardOf(html, "med-1");
  assert(a.includes("Amoxicillin") && a.includes("500mg"), "2. The card shows the name and dosage");
  assert(a.includes("Twice daily") && !a.includes("TWICE_DAILY"), "3. The frequency is shown in words, not as an enum");
  assert(a.includes("7 days"), "4. The duration is shown");
  assert(a.includes("2026-12-01") && a.includes("2026-12-07"), "5. The start and end dates are shown");
  assert(a.includes("08:00") && a.includes("20:00") && a.includes("clinic local time"), "6. Daily schedule times are shown in clinic local time");
  const c = cardOf(html, "med-3");
  assert(c.includes("Every 8 hours") && c.includes("06:00") && c.includes("14:00") && c.includes("22:00"), "7. Every-8-hours shows its three times");
  assert(cardOf(html, "med-4").includes("Three times daily"), "8. Three-times-daily is labelled");
  assert(frequencyLabel("ONCE_DAILY") === "Once daily" && frequencyLabel("EVERY_12_HOURS") === "Every 12 hours", "9. Known frequencies have friendly labels");
  assert(frequencyLabel("EVERY_4_HOURS") === "Every 4 hours" && frequencyLabel("") === "Schedule not set", "10. Unknown frequencies degrade gracefully");
  assert(render({ list: { ...LIST, medications: [med({ scheduleTimes: [] })] } }).includes("No schedule times"), "11. A medication without times says so");
  assert(a.includes("Prescribed by Dr. Dana Doc after your visit on 2026-11-30"), "12. The prescribing doctor and visit date are shown");
}

function testStatuses() {
  console.log("\n🧪 E. ACTIVE, UPCOMING, COMPLETED AND INACTIVE");
  const html = render({ list: LIST });
  assert(cardOf(html, "med-1").includes("badge badge-confirmed\">Active"), "1. An active medication has the Active badge");
  assert(cardOf(html, "med-2").includes("badge badge-pending\">Upcoming"), "2. An upcoming medication has the Upcoming badge");
  assert(cardOf(html, "med-3").includes("badge badge-completed\">Completed"), "3. A completed medication has the Completed badge");
  assert(cardOf(html, "med-4").includes("badge badge-cancelled\">Inactive"), "4. An inactive medication has the Inactive badge");
  const c = counts(LIST.medications);
  assert(c.ACTIVE === 1 && c.UPCOMING === 1 && c.COMPLETED === 1 && c.INACTIVE === 1, "5. Counts per status are correct");
  assert(html.includes("Active</div><div class=\"stat-value\">1") && html.includes("Upcoming</div><div class=\"stat-value\">1"), "6. The summary counters are shown");
  const noInactive = render({ list: { ...LIST, medications: LIST.medications.slice(0, 3) } });
  assert(!noInactive.includes("Inactive</div>"), "7. The Inactive counter only appears when there are inactive medications");
}

function testReminders() {
  console.log("\n🧪 F. REMINDER DELIVERY STATES (NOT ADHERENCE)");
  const html = render({ list: LIST });
  const sent = cardOf(html, "med-1");
  assert(sent.includes("Reminder sent") && sent.includes("Reminder for 2026-12-02 at 08:00 was sent."), "1. A sent reminder says the reminder was sent, with its clinic date and time");
  assert(reminderSummary({ ...LIST.medications[0].latestReminder!, readAt: "2026-12-02T03:00:00.000Z" }).detail.endsWith("was sent and opened."), "2. A read reminder says it was opened");
  assert(cardOf(html, "med-3").includes("Reminder not delivered") && cardOf(html, "med-3").includes("could not be delivered"), "3. A failed reminder says it was not delivered");
  assert(cardOf(html, "med-4").includes("Reminder queued") && cardOf(html, "med-4").includes("waiting to be sent"), "4. A pending reminder says it is waiting to be sent");
  const none = cardOf(html, "med-2");
  assert(none.includes("No reminders yet") && none.includes("No reminder delivery record exists yet"), "5. No reminder record explains that no delivery record exists yet");
  assert(html.includes(ADHERENCE_NOTE) && /does not record whether you took a dose/.test(html), "6. The page states that reminder status is not a record of doses taken");
  const allText = html.replace(/<[^>]+>/g, " ").toLowerCase();
  assert(!/\b(dose taken|taken today|you took|marked as taken|adherence)\b/.test(allText.replace("does not record whether you took a dose", "")), "7. No wording claims a dose was taken");
  for (const s of ["SENT", "FAILED", "PENDING"] as const) {
    const d = reminderSummary({ scheduledDate: "2026-12-02", scheduledTime: "08:00", deliveryStatus: s, sentAt: null, readAt: null });
    assert(/reminder/i.test(d.label) && !/taken/i.test(d.label + d.detail), `8. The ${s} wording is about the reminder, never about taking the medication`);
  }
}

function testInstructions() {
  console.log("\n🧪 G. INSTRUCTIONS AND DURATION");
  const html = render({ list: LIST });
  const a = cardOf(html, "med-1");
  assert(a.includes("How to take:") && a.includes("Take after food"), "1. Medication instructions are shown");
  assert(a.includes("Prescription notes:") && a.includes("Finish the full course"), "2. Prescription instructions are shown");
  const b = cardOf(html, "med-2");
  assert(!b.includes("How to take:") && !b.includes("Prescription notes:"), "3. No instruction box when there are none");
  const onlyRx = render({ list: { ...LIST, medications: [med({ instructions: null })] } });
  assert(onlyRx.includes("Prescription notes:") && !onlyRx.includes("How to take:"), "4. Prescription instructions alone are shown");
  const noDuration = render({ list: { ...LIST, medications: [med({ duration: "" })] } });
  assert(noDuration.includes("Duration</div><span style=\"font-size:12px\">—"), "5. A missing duration shows a dash");
  const escaped = render({ list: { ...LIST, medications: [med({ instructions: "<script>alert(1)</script>" })] } });
  assert(!escaped.includes("<script>") && escaped.includes("&lt;script&gt;"), "6. Instruction text is escaped, not rendered as HTML");
  const long = render({ list: { ...LIST, medications: [med({ name: "A".repeat(120) })] } });
  assert(long.includes("overflow-wrap:anywhere"), "7. Long names wrap instead of breaking the layout");
  assert(html.includes("repeat(auto-fill,minmax(280px,1fr))"), "8. Cards use a responsive grid");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Patient Medications Page Tests");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    await testLoading();
    await testRetry();
    testEmpty();
    testList();
    testStatuses();
    testReminders();
    testInstructions();
  } catch (error) {
    console.error("\n💥 Unexpected error:", error);
    failed++;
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
