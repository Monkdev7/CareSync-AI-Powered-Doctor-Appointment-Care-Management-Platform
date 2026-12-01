/**
 * Patient appointment cancellation and rescheduling tests
 * (eligibility, API flows, conflict handling, duplicate-submit guard, rendered states).
 *
 * Run: pnpm --filter @healthcare/web test:appointment-actions
 * (the web package has no test runner; this reuses the API package's tsx, like the other UI tests)
 *
 * Uses a fake API client: no network, no database, no real appointment is touched.
 */

import React from "react"; // tests/ is outside the tsconfig include, so tsx uses the classic JSX transform here
import { renderToStaticMarkup } from "react-dom/server";
import AppointmentActionsView, { type ActionsViewState, type ActionsViewHandlers } from "../src/components/AppointmentActionsView";
import {
  actionAvailability,
  cancelFlow,
  guardedCancel,
  loadAvailableSlots,
  rescheduleFlow,
  createSubmitGuard,
  todayString,
  dateOf,
  MAX_REASON_LENGTH,
  type ActionsApi,
  type ApiResult,
  type AppointmentLike,
} from "../src/components/appointmentActions.logic";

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

const TODAY = "2026-12-01";
const ok = (data: unknown): ApiResult => ({ data, error: null });
const err = (code: string, message: string): ApiResult => ({ data: null, error: { code, message } });

type Call = { method: "GET" | "POST"; url: string; body?: any };

function fakeApi(handler: (call: Call) => ApiResult | Promise<ApiResult>) {
  const calls: Call[] = [];
  const api: ActionsApi = {
    get: async (url) => { const c: Call = { method: "GET", url }; calls.push(c); return handler(c); },
    post: async (url, body) => { const c: Call = { method: "POST", url, body }; calls.push(c); return handler(c); },
  };
  return { api, calls };
}

const throwing: ActionsApi = {
  get: async () => { throw new Error("boom internal db detail"); },
  post: async () => { throw new Error("boom internal db detail"); },
};

const appt = (over: Partial<AppointmentLike> = {}): AppointmentLike & { doctorProfile: any } => ({
  id: "appt-1",
  status: "CONFIRMED",
  slotDate: "2026-12-02T00:00:00.000Z",
  slotStartTime: "10:00",
  slotEndTime: "10:20",
  doctorProfileId: "doc-1",
  doctorProfile: { id: "doc-1", user: { firstName: "Michael", lastName: "Jones" } },
  ...over,
});

const NEW_SLOT = { date: "2026-12-03", startTime: "11:00", endTime: "11:20" };

const HAPPY = (c: Call): ApiResult => {
  if (c.url === "/api/appointments/hold") return ok({ id: "hold-1" });
  if (c.url.endsWith("/reschedule")) return ok({ id: "appt-1", slotDate: "2026-12-03T00:00:00.000Z", slotStartTime: "11:00", slotEndTime: "11:20", status: "CONFIRMED" });
  if (c.url.endsWith("/cancel")) return ok({ id: "appt-1", status: "CANCELLED" });
  return ok({});
};

const noop = () => {};
const handlers: ActionsViewHandlers = {
  onOpenCancel: noop, onOpenReschedule: noop, onClose: noop, onReasonChange: noop, onConfirmCancel: noop,
  onDateChange: noop, onRetrySlots: noop, onSelectSlot: noop, onReview: noop, onBack: noop, onConfirmReschedule: noop,
};
function render(over: Partial<ActionsViewState> = {}) {
  const base: ActionsViewState = {
    mode: "idle",
    availability: { cancel: null, reschedule: null },
    current: { date: "2026-12-02", start: "10:00", end: "10:20", doctor: "Dr. Michael Jones" },
    today: TODAY,
    busy: false,
    notice: null,
    cancelReason: "",
    date: "2026-12-03",
    slots: { phase: "idle", items: [] },
    selected: null,
    step: "pick",
  };
  return renderToStaticMarkup(<AppointmentActionsView state={{ ...base, ...over }} handlers={handlers} />);
}

function testEligibility() {
  console.log("\n🧪 A. ELIGIBLE AND INELIGIBLE APPOINTMENTS");
  const a = actionAvailability(appt(), TODAY);
  assert(a.cancel === null && a.reschedule === null, "1. An upcoming confirmed appointment can be cancelled and rescheduled");
  const sameDay = actionAvailability(appt({ slotDate: "2026-12-01T00:00:00.000Z" }), TODAY);
  assert(sameDay.cancel === null && sameDay.reschedule === null, "2. An appointment today is still eligible");
  const past = actionAvailability(appt({ slotDate: "2026-11-30T00:00:00.000Z" }), TODAY);
  assert(!!past.cancel && !!past.reschedule && /passed/.test(past.cancel), "3. A past appointment is not eligible");
  const cancelled = actionAvailability(appt({ status: "CANCELLED" }), TODAY);
  assert(/already cancelled/.test(cancelled.cancel ?? "") && !!cancelled.reschedule, "4. A cancelled appointment is not eligible");
  const completed = actionAvailability(appt({ status: "COMPLETED" }), TODAY);
  assert(/completed/.test(completed.cancel ?? "") && !!completed.reschedule, "5. A completed appointment is not eligible");
  assert(!!actionAvailability(appt({ status: "NO_SHOW" }), TODAY).cancel, "6. Any other status is not eligible");
  const noDoctor = actionAvailability(appt({ doctorProfileId: undefined, doctorProfile: null }), TODAY);
  assert(noDoctor.cancel === null && !!noDoctor.reschedule, "7. Without a doctor id the appointment can be cancelled but not rescheduled");
  assert(dateOf(appt()) === "2026-12-02" && dateOf({ slotDate: "2026-12-02" }) === "2026-12-02", "8. The appointment date is read from an ISO timestamp or a plain date");
  assert(todayString(new Date(2026, 11, 1, 23, 59)) === "2026-12-01", "9. Today is the browser's local date");

  const eligible = render({ availability: a });
  assert(!/<button[^>]*disabled[^>]*>(Reschedule|Cancel) Appointment/.test(eligible) && eligible.includes("Reschedule Appointment") && eligible.includes("Cancel Appointment"), "10. Both actions are enabled for an eligible appointment");
  const blocked = render({ availability: cancelled });
  assert(/<button[^>]*disabled=""[^>]*>Reschedule Appointment/.test(blocked) && /<button[^>]*disabled=""[^>]*>Cancel Appointment/.test(blocked), "11. Both actions are disabled for an ineligible appointment");
  assert(blocked.includes("already cancelled"), "12. The reason an action is unavailable is shown");
}

async function testIneligibleGuards() {
  console.log("\n🧪 A2. INELIGIBLE APPOINTMENTS NEVER REACH THE API");
  for (const [label, over] of [
    ["cancelled", { status: "CANCELLED" }],
    ["completed", { status: "COMPLETED" }],
    ["past", { slotDate: "2026-11-30T00:00:00.000Z" }],
  ] as const) {
    const f = fakeApi(HAPPY);
    const c = await guardedCancel(f.api, "t", appt(over), "reason", () => { throw new Error("must not refresh"); }, TODAY);
    assert(!c.ok && c.code === "INELIGIBLE" && f.calls.length === 0, `1. Cancelling a ${label} appointment sends nothing`);
  }
  const f1 = fakeApi(HAPPY);
  const ok1 = await guardedCancel(f1.api, "t", appt(), "", undefined, TODAY);
  assert(ok1.ok && f1.calls.length === 1 && f1.calls[0].url === "/api/appointments/appt-1/cancel", "2. An eligible appointment still cancels through the guard");

  for (const status of ["CANCELLED", "COMPLETED"]) {
    const f = fakeApi(HAPPY);
    const r = await rescheduleFlow(f.api, "t", appt({ status }), NEW_SLOT, () => { throw new Error("must not refresh"); });
    assert(!r.ok && r.stage === "validation" && f.calls.length === 0, `3. Rescheduling a ${status.toLowerCase()} appointment sends nothing (no hold, no reschedule)`);
  }

  const cancelledView = render({ availability: actionAvailability(appt({ status: "CANCELLED" }), TODAY) });
  assert(/<button[^>]*disabled=""[^>]*>Cancel Appointment/.test(cancelledView) && /<button[^>]*disabled=""[^>]*>Reschedule Appointment/.test(cancelledView), "4. A cancelled appointment shows both actions disabled");
  assert(!cancelledView.includes('role="alertdialog"') && !cancelledView.includes("Reschedule appointment</div>"), "5. No cancel or reschedule panel is shown for a cancelled appointment");
  const dimmed = (html: string, label: string) => new RegExp(`<button[^>]*disabled=""[^>]*style="[^"]*opacity:0\\.5[^"]*cursor:not-allowed[^"]*"[^>]*>${label}`).test(html);
  assert(dimmed(cancelledView, "Cancel Appointment") && dimmed(cancelledView, "Reschedule Appointment"), "6. Disabled actions are visually dimmed with a not-allowed cursor");
  const eligibleView = render({ availability: { cancel: null, reschedule: null } });
  assert(!/<button[^>]*style="[^"]*opacity/.test(eligibleView), "7. Enabled actions are not dimmed");
  const busyView = render({ mode: "cancel", busy: true });
  assert(dimmed(busyView, "Cancelling…") && dimmed(busyView, "Keep appointment"), "8. Buttons disabled while a request runs are dimmed too");
}

async function testCancel() {
  console.log("\n🧪 B. CANCELLATION");
  let refreshed = 0;
  const f1 = fakeApi(HAPPY);
  const r1 = await cancelFlow(f1.api, "t", "appt-1", "  Feeling better  ", () => { refreshed++; });
  assert(r1.ok && f1.calls.length === 1 && f1.calls[0].method === "POST" && f1.calls[0].url === "/api/appointments/appt-1/cancel", "1. Calls POST /api/appointments/:id/cancel");
  assert(JSON.stringify(f1.calls[0].body) === JSON.stringify({ reason: "Feeling better" }), "2. The optional reason is sent trimmed");
  const f2 = fakeApi(HAPPY);
  await cancelFlow(f2.api, "t", "appt-1", "   ", undefined);
  assert(JSON.stringify(f2.calls[0].body) === "{}", "3. A blank reason sends no reason field");
  assert(refreshed === 1, "4. The refresh callback runs once after a successful cancellation");

  const f3 = fakeApi(HAPPY);
  const r3 = await cancelFlow(f3.api, "t", "appt-1", "x".repeat(MAX_REASON_LENGTH + 1), () => { refreshed++; });
  assert(!r3.ok && f3.calls.length === 0 && refreshed === 1, "5. A reason over 500 characters is rejected without a request");
  const f3b = fakeApi(HAPPY);
  assert((await cancelFlow(f3b.api, "t", "appt-1", "x".repeat(MAX_REASON_LENGTH), undefined)).ok, "6. A reason of exactly 500 characters is accepted");

  const r4 = await cancelFlow(fakeApi(HAPPY).api, "t", "appt-1", "", () => { throw new Error("refresh failed"); });
  assert(r4.ok, "7. A failing refresh does not turn a successful cancellation into a failure");

  const visit = await cancelFlow(fakeApi(() => err("VISIT_NOTE_EXISTS", "Appointment cannot be cancelled because a visit note already exists")).api, "t", "appt-1", "", () => { refreshed++; });
  assert(!visit.ok && visit.code === "VISIT_NOTE_EXISTS" && visit.message.includes("visit note"), "8. A visit-note conflict shows the server's message");
  const status = await cancelFlow(fakeApi(() => err("INVALID_STATUS", "Only confirmed appointments can be cancelled (current status: COMPLETED)")).api, "t", "appt-1", "", () => { refreshed++; });
  assert(!status.ok && status.message.includes("Only confirmed"), "9. A status conflict shows the server's message");
  const notFound = await cancelFlow(fakeApi(() => err("NOT_FOUND", "Appointment not found")).api, "t", "appt-1", "", undefined);
  assert(!notFound.ok && notFound.code === "NOT_FOUND", "10. A not-found error is reported");
  const net = await cancelFlow(throwing, "t", "appt-1", "", () => { refreshed++; });
  assert(!net.ok && !net.message.includes("boom") && !net.message.includes("db detail"), "11. A network failure gives a generic message without internals");
  assert(refreshed === 1, "12. The refresh callback never runs after a failed cancellation");
  const blankMsg = await cancelFlow(fakeApi(() => ({ data: null, error: { code: "INTERNAL_ERROR" } })).api, "t", "appt-1", "", undefined);
  assert(!blankMsg.ok && blankMsg.message.length > 0, "13. An error without a message still gives the patient something readable");

  const panel = render({ mode: "cancel", cancelReason: "Moving abroad" });
  assert(panel.includes('role="alertdialog"') && panel.includes("Cancel this appointment?") && panel.includes("Dr. Michael Jones") && panel.includes("2026-12-02, 10:00 – 10:20"), "14. The confirmation shows which appointment will be cancelled");
  assert(panel.includes("Reason (optional)") && panel.includes("Moving abroad") && panel.includes(`maxLength="${MAX_REASON_LENGTH}"`), "15. The optional reason field is limited to 500 characters");
  assert(panel.includes("Keep appointment") && panel.includes("Yes, cancel appointment"), "16. The patient can keep the appointment or confirm");
  const busy = render({ mode: "cancel", busy: true });
  assert(busy.includes("Cancelling…") && /<button[^>]*disabled=""[^>]*>Cancelling…/.test(busy) && /<button[^>]*disabled=""[^>]*>Keep appointment/.test(busy), "17. While cancelling, the buttons are disabled");
  assert(!render().includes("Cancel this appointment?"), "18. Nothing is shown until the patient opens the cancellation");
  assert(render({ notice: { type: "success", text: "Appointment cancelled." } }).includes("alert-success"), "19. A success message is shown");
  assert(render({ notice: { type: "error", text: "Only confirmed appointments can be cancelled" } }).includes("alert-error"), "20. An error message is shown");
}

async function testSlots() {
  console.log("\n🧪 C. AVAILABILITY AND SLOT SELECTION");
  const f1 = fakeApi(() => ok({ doctorId: "doc-1", date: "2026-12-03", slots: [{ startTime: "11:00", endTime: "11:20" }, { startTime: "10:20", endTime: "10:40" }, { startTime: "bad", endTime: "x" }, null] }));
  const r1 = await loadAvailableSlots(f1.api, "t", "doc-1", "2026-12-03", TODAY);
  assert(r1.ok && f1.calls[0].method === "GET" && f1.calls[0].url === "/api/doctors/doc-1/availability?date=2026-12-03", "1. Loads GET /api/doctors/:id/availability?date=");
  assert(r1.ok && r1.slots.length === 2 && r1.slots[0].startTime === "10:20" && r1.slots[1].endTime === "11:20", "2. Slots are sorted and malformed entries are dropped");
  const empty = await loadAvailableSlots(fakeApi(() => ok({ slots: [] })).api, "t", "doc-1", "2026-12-03", TODAY);
  assert(empty.ok && empty.slots.length === 0, "3. A date with no slots gives an empty list");
  assert(!(await loadAvailableSlots(fakeApi(() => err("NOT_FOUND", "Doctor not found")).api, "t", "doc-1", "2026-12-03", TODAY)).ok, "4. An API error is reported");
  assert(!(await loadAvailableSlots(fakeApi(() => ok({})).api, "t", "doc-1", "2026-12-03", TODAY)).ok, "5. A malformed response is an error");
  const net = await loadAvailableSlots(throwing, "t", "doc-1", "2026-12-03", TODAY);
  assert(!net.ok && !net.message.includes("boom"), "6. A network failure is generic");
  const f2 = fakeApi(() => ok({ slots: [] }));
  assert(!(await loadAvailableSlots(f2.api, "t", "doc-1", "2026-11-30", TODAY)).ok && !(await loadAvailableSlots(f2.api, "t", "doc-1", "", TODAY)).ok && !(await loadAvailableSlots(f2.api, "t", "doc-1", "tomorrow", TODAY)).ok && f2.calls.length === 0, "7. Past, empty and malformed dates are rejected without a request");
  assert((await loadAvailableSlots(f2.api, "t", "doc-1", TODAY, TODAY)).ok && f2.calls.length === 1, "8. Today is allowed");

  const slots = [{ startTime: "10:20", endTime: "10:40" }, { startTime: "11:00", endTime: "11:20" }];
  const loading = render({ mode: "reschedule", slots: { phase: "loading", items: [] } });
  assert(loading.includes("Loading available times"), "9. A loading state is shown while times load");
  const errored = render({ mode: "reschedule", slots: { phase: "error", items: [] } });
  assert(errored.includes("could not be loaded") && errored.includes("Try again"), "10. A load error offers a retry");
  const none = render({ mode: "reschedule", slots: { phase: "loaded", items: [] } });
  assert(none.includes("No available times on this date"), "11. An empty day is explained");
  const list = render({ mode: "reschedule", slots: { phase: "loaded", items: slots } });
  assert(list.includes("10:20 – 10:40") && list.includes("11:00 – 11:20"), "12. Each available slot shows its start and end time");
  assert(/<button[^>]*disabled=""[^>]*>Review change/.test(list), "13. Review is disabled until a slot is chosen");
  const picked = render({ mode: "reschedule", slots: { phase: "loaded", items: slots }, selected: slots[1] });
  assert(/slot-btn selected"[^>]*aria-pressed="true"[^>]*>11:00/.test(picked.replace(/\n/g, "")) || picked.includes('aria-pressed="true"'), "14. The chosen slot is highlighted");
  assert(!/<button[^>]*disabled=""[^>]*>Review change/.test(picked), "15. Review is enabled once a slot is chosen");
  assert(list.includes(`min="${TODAY}"`) && list.includes("clinic local time"), "16. The date picker blocks past dates and the time convention is stated");

  const confirm = render({ mode: "reschedule", step: "confirm", date: "2026-12-03", selected: slots[1] });
  assert(confirm.includes("Confirm new time") && confirm.includes("2026-12-02, 10:00 – 10:20") && confirm.includes("2026-12-03, 11:00 – 11:20"), "17. The confirmation shows the original and the proposed times");
  assert(confirm.includes("Confirm reschedule") && confirm.includes(">Back<"), "18. The patient can go back or confirm");
  const submitting = render({ mode: "reschedule", step: "confirm", date: "2026-12-03", selected: slots[1], busy: true });
  assert(submitting.includes("Rescheduling…") && /<button[^>]*disabled=""[^>]*>Rescheduling…/.test(submitting) && /<button[^>]*disabled=""[^>]*>Back/.test(submitting), "19. While rescheduling, the buttons are disabled");
  const cancelOpen = render({ mode: "cancel" });
  assert(/<button[^>]*disabled=""[^>]*>Reschedule Appointment/.test(cancelOpen), "20. Rescheduling is disabled while the cancellation panel is open (the two actions stay separate)");
}

async function testReschedule() {
  console.log("\n🧪 D. RESCHEDULING");
  let refreshed = 0;
  const f1 = fakeApi(HAPPY);
  const r1 = await rescheduleFlow(f1.api, "t", appt(), NEW_SLOT, () => { refreshed++; });
  assert(r1.ok && f1.calls.map((c) => `${c.method} ${c.url}`).join() === "POST /api/appointments/hold,POST /api/appointments/appt-1/reschedule", "1. Creates the hold first, then reschedules");
  assert(JSON.stringify(f1.calls[0].body) === JSON.stringify({ doctorProfileId: "doc-1", slotDate: "2026-12-03", slotStartTime: "11:00", slotEndTime: "11:20" }), "2. The hold is for the same doctor and the new slot");
  assert(JSON.stringify(f1.calls[1].body) === JSON.stringify({ holdId: "hold-1", expectedSlotDate: "2026-12-02", expectedSlotStartTime: "10:00" }), "3. The reschedule uses the hold id and the ORIGINAL date and start time");
  assert(refreshed === 1 && r1.ok && r1.appointment.slotStartTime === "11:00", "4. The refresh runs once after success and the updated appointment is returned");

  const f2 = fakeApi(HAPPY);
  const same = await rescheduleFlow(f2.api, "t", appt(), { date: "2026-12-02", startTime: "10:00", endTime: "10:20" }, () => { refreshed++; });
  assert(!same.ok && same.code === "SAME_SLOT" && f2.calls.length === 0, "5. Choosing the current time sends nothing");
  const f3 = fakeApi(HAPPY);
  const noDoc = await rescheduleFlow(f3.api, "t", appt({ doctorProfileId: undefined, doctorProfile: null }), NEW_SLOT, undefined);
  assert(!noDoc.ok && f3.calls.length === 0, "6. Without a doctor id nothing is sent");

  const gone = fakeApi((c) => (c.url === "/api/appointments/hold" ? err("SLOT_UNAVAILABLE", "This slot is not available") : ok({})));
  const r7 = await rescheduleFlow(gone.api, "t", appt(), NEW_SLOT, () => { refreshed++; });
  assert(!r7.ok && r7.stage === "hold" && r7.reloadSlots && /no longer available/.test(r7.message) && gone.calls.length === 1, "7. A taken slot fails at the hold, asks to pick again, and never attempts the reschedule");
  const holdNet = await rescheduleFlow(throwing, "t", appt(), NEW_SLOT, () => { refreshed++; });
  assert(!holdNet.ok && holdNet.stage === "hold" && !holdNet.message.includes("boom"), "8. A network failure at the hold is generic");
  const noId = await rescheduleFlow(fakeApi((c) => (c.url === "/api/appointments/hold" ? ok({}) : ok({}))).api, "t", appt(), NEW_SLOT, undefined);
  assert(!noId.ok && noId.stage === "hold" && noId.reloadSlots, "9. A hold response without an id is a failure");
  const holdOther = await rescheduleFlow(fakeApi((c) => (c.url === "/api/appointments/hold" ? err("DOCTOR_NOT_FOUND", "Doctor not found or inactive") : ok({}))).api, "t", appt(), NEW_SLOT, undefined);
  assert(!holdOther.ok && holdOther.message.includes("Doctor not found"), "10. Another hold error shows the server's message");

  const fail = (code: string, message: string) => fakeApi((c) => (c.url.endsWith("/reschedule") ? err(code, message) : HAPPY(c)));
  const expired = await rescheduleFlow(fail("HOLD_EXPIRED", "Hold expired or invalid. Please select a new slot.").api, "t", appt(), NEW_SLOT, () => { refreshed++; });
  assert(!expired.ok && expired.stage === "reschedule" && expired.reloadSlots && /expired/.test(expired.message), "11. An expired hold asks the patient to choose again");
  const booked = await rescheduleFlow(fail("SLOT_ALREADY_BOOKED", "Appointment slot is no longer available").api, "t", appt(), NEW_SLOT, undefined);
  assert(!booked.ok && booked.reloadSlots && /no longer available/.test(booked.message), "12. A slot booked by someone else (409) reloads the times");
  const unavailable = await rescheduleFlow(fail("SLOT_UNAVAILABLE", "x").api, "t", appt(), NEW_SLOT, undefined);
  assert(!unavailable.ok && unavailable.reloadSlots, "13. A slot removed from the doctor's schedule reloads the times");
  const stale = await rescheduleFlow(fail("APPOINTMENT_CHANGED", "Appointment has changed since it was loaded; please refresh").api, "t", appt(), NEW_SLOT, () => { refreshed++; });
  assert(!stale.ok && stale.refreshAppointment && /changed/.test(stale.message), "14. Stale appointment data (409) asks to reload the appointment");
  const status = await rescheduleFlow(fail("INVALID_STATUS", "Only confirmed appointments can be rescheduled (current status: CANCELLED)").api, "t", appt(), NEW_SLOT, undefined);
  assert(!status.ok && status.refreshAppointment && status.message.includes("Only confirmed"), "15. A changed status reloads the appointment");
  const visit = await rescheduleFlow(fail("VISIT_NOTE_EXISTS", "Appointment cannot be rescheduled because a visit note already exists").api, "t", appt(), NEW_SLOT, undefined);
  assert(!visit.ok && visit.message.includes("visit note") && visit.refreshAppointment, "16. A visit-note conflict is explained");
  const server = await rescheduleFlow(fail("INTERNAL_ERROR", "Failed to reschedule appointment").api, "t", appt(), NEW_SLOT, () => { refreshed++; });
  assert(!server.ok && server.message.includes("has not been changed") && server.reloadSlots, "17. A server error says the appointment was not changed and reloads the times");

  const unknown = fakeApi((c) => { if (c.url.endsWith("/reschedule")) throw new Error("socket hang up internal"); return HAPPY(c); });
  const r18 = await rescheduleFlow(unknown.api, "t", appt(), NEW_SLOT, () => { refreshed++; });
  assert(!r18.ok && r18.refreshAppointment && /could not confirm/.test(r18.message) && !r18.message.includes("socket"), "18. If the reschedule gets no answer, success is not claimed and the appointment is reloaded");
  assert(refreshed === 1, "19. The refresh callback ran only for the one successful reschedule");
  const holds = fail("INTERNAL_ERROR", "Failed to reschedule appointment");
  await rescheduleFlow(holds.api, "t", appt(), NEW_SLOT, undefined);
  assert(holds.calls.every((c) => !c.url.includes("DELETE")) && holds.calls.length === 2, "20. After a failure the hold is simply left to expire (no cleanup call is made)");
}

async function testGuardAndRefresh() {
  console.log("\n🧪 E. DUPLICATE SUBMISSIONS AND REFRESH");
  const guard = createSubmitGuard();
  let runs = 0;
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  const first = guard.run(async () => { runs++; await gate; return "done"; });
  const second = guard.run(async () => { runs++; return "again"; });
  const third = guard.run(async () => { runs++; return "again"; });
  assert(guard.isBusy(), "1. The guard is busy while a submission runs");
  assert((await second) === undefined && (await third) === undefined, "2. Repeated clicks while busy are ignored");
  release();
  assert((await first) === "done" && runs === 1, "3. Only the first submission runs");
  assert(!guard.isBusy() && (await guard.run(async () => "next")) === "next", "4. The guard is released afterwards");
  await guard.run(async () => { throw new Error("x"); }).catch(() => {});
  assert(!guard.isBusy(), "5. The guard is released even if the submission throws");

  // Double-clicking Confirm reschedule must produce a single hold and a single reschedule
  const slow = fakeApi(async (c) => { await new Promise((r) => setTimeout(r, 15)); return HAPPY(c); });
  const g = createSubmitGuard();
  const click = () => g.run(() => rescheduleFlow(slow.api, "t", appt(), NEW_SLOT));
  await Promise.all([click(), click(), click()]);
  assert(slow.calls.filter((c) => c.url === "/api/appointments/hold").length === 1 && slow.calls.filter((c) => c.url.endsWith("/reschedule")).length === 1, "6. Triple-clicking Confirm reschedule creates one hold and one reschedule");
  const slowCancel = fakeApi(async (c) => { await new Promise((r) => setTimeout(r, 15)); return HAPPY(c); });
  const g2 = createSubmitGuard();
  await Promise.all([1, 2, 3].map(() => g2.run(() => cancelFlow(slowCancel.api, "t", "appt-1", ""))));
  assert(slowCancel.calls.length === 1, "7. Triple-clicking cancel sends one request");

  // The dashboard refresh: list + notifications, then the appointment detail, only after success
  const order: string[] = [];
  const refreshAfterChange = async (id: string) => { await Promise.all([Promise.resolve().then(() => order.push("list")), Promise.resolve().then(() => order.push("notifications"))]); order.push(`detail:${id}`); };
  const f1 = fakeApi(HAPPY);
  await cancelFlow(f1.api, "t", "appt-1", "", () => refreshAfterChange("appt-1"));
  assert(order.includes("list") && order.includes("notifications") && order[order.length - 1] === "detail:appt-1", "8. After a cancellation the list, notifications and detail are refreshed");
  order.length = 0;
  const f2 = fakeApi(HAPPY);
  await rescheduleFlow(f2.api, "t", appt(), NEW_SLOT, () => refreshAfterChange("appt-1"));
  assert(order[order.length - 1] === "detail:appt-1" && f2.calls.length === 2, "9. After a reschedule the same refresh runs");
  order.length = 0;
  await cancelFlow(fakeApi(() => err("INVALID_STATUS", "x")).api, "t", "appt-1", "", () => refreshAfterChange("appt-1"));
  await rescheduleFlow(fakeApi((c) => (c.url.endsWith("/reschedule") ? err("SLOT_ALREADY_BOOKED", "x") : HAPPY(c))).api, "t", appt(), NEW_SLOT, () => refreshAfterChange("appt-1"));
  assert(order.length === 0, "10. Nothing is refreshed after a failed cancellation or reschedule");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Patient Appointment Cancel / Reschedule Tests");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    testEligibility();
    await testIneligibleGuards();
    await testCancel();
    await testSlots();
    await testReschedule();
    await testGuardAndRefresh();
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
