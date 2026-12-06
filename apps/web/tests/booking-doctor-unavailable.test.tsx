/**
 * Regression: a "Doctor not found or inactive" banner must not sit next to a clickable slot grid.
 * The availability endpoint does not check doctor activity; the hold endpoint does (404 DOCTOR_NOT_FOUND).
 *
 * Run: pnpm --filter @healthcare/web test:booking-doctor-unavailable
 * Fake API clients only: no network, no holds, no appointments.
 */
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import BookingView, { type BookingViewProps } from "../src/components/BookingView";
import type { ActionsApi, ApiResult } from "../src/components/appointmentActions.logic";
import { DOCTOR_UNAVAILABLE_MESSAGE, holdFlow } from "../src/components/bookingFlow.logic";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  PASS ${message}`); passed++; } else { console.error(`  FAIL ${message}`); failed++; failures.push(message); }
}

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const flowSrc = readFileSync(join(web, "src", "components", "BookingFlow.tsx"), "utf8");
const DOCTOR = { id: "f6ec97b7-2b3c-4219-bf11-1a56fa8cfc98", user: { firstName: "Test", lastName: "Clinician", isActive: true }, specialisation: { name: "Cardiology" }, qualifications: [], bio: null, consultationDurationMin: 30 };
const SLOTS = [{ startTime: "09:00", endTime: "09:30" }, { startTime: "09:30", endTime: "10:00" }];
const SLOT = SLOTS[0];

function view(over: Partial<BookingViewProps>): string {
  const props = {
    doctor: DOCTOR, step: "select", date: "2026-12-07", minDate: "2026-12-01", slotsPhase: "loaded", slots: SLOTS, slotsError: "",
    selectedSlot: null, secondsLeft: 0, symptoms: "", error: "",
    onBack: () => {}, onDateChange: () => {}, onSelectSlot: () => {}, onRetrySlots: () => {}, onSymptomsChange: () => {}, onConfirm: () => {}, onViewAppointments: () => {},
    ...over,
  } as BookingViewProps;
  return renderToStaticMarkup(<BookingView {...props} />);
}
const postApi = (res: ApiResult): ActionsApi => ({ get: async () => { throw new Error("get must not be called"); }, post: async () => res });

async function run() {
  console.log("\n-- Valid doctor --");
  const okHtml = view({});
  assert(!/Doctor not found/.test(okHtml) && !okHtml.includes('data-testid="booking-error"'), "1. A valid doctor with loaded slots shows no doctor error");
  assert(okHtml.includes('data-testid="slot-grid"'), "2. The slot grid is shown for a valid doctor");
  const held = await holdFlow(postApi({ data: { id: "h1", expiresAt: new Date(Date.now() + 300000).toISOString() } } as ApiResult), "t", DOCTOR.id, "2026-12-07", SLOT);
  assert(held.ok, "3. A successful hold is unaffected");

  console.log("\n-- Genuinely missing or inactive doctor --");
  const res = await holdFlow(postApi({ error: { code: "DOCTOR_NOT_FOUND", message: "Doctor not found or inactive" } } as ApiResult), "t", DOCTOR.id, "2026-12-07", SLOT);
  assert(!res.ok && res.doctorUnavailable === true && res.code === "DOCTOR_NOT_FOUND", "4. DOCTOR_NOT_FOUND from hold is flagged doctorUnavailable");
  assert(!res.ok && res.message === "Doctor not found or inactive" && DOCTOR_UNAVAILABLE_MESSAGE === res.message, "5. The server message is shown unchanged (not hidden or rewritten)");
  assert(!res.ok && res.reloadSlots === false, "6. Slots are not reloaded for an unavailable doctor");
  const other = await holdFlow(postApi({ error: { code: "INTERNAL", message: "Boom" } } as ApiResult), "t", DOCTOR.id, "2026-12-07", SLOT);
  assert(!other.ok && other.doctorUnavailable === false && other.message === "Boom", "7. Other API errors are passed through and do not mark the doctor unavailable");
  const unavailHtml = view({ doctorUnavailable: true, error: DOCTOR_UNAVAILABLE_MESSAGE, slots: [] });
  assert(unavailHtml.includes('data-testid="booking-error"') && /Doctor not found or inactive/.test(unavailHtml), "8. An unavailable doctor shows a clear error");
  assert(unavailHtml.includes("choose another doctor"), "9b. The view says what to do next");
  assert(!unavailHtml.includes('data-testid="slot-grid"') && !unavailHtml.includes('data-testid="booking-select"') && !unavailHtml.includes("slot-btn"), "9. No date or slot picker is offered next to the error");
  assert(unavailHtml.includes("Back to doctors"), "10. The patient can go back to choose another doctor");
  const otherErr = view({ error: "Boom" });
  assert(otherErr.includes("Boom") && otherErr.includes('data-testid="slot-grid"'), "11. A non-doctor error keeps the slots (genuine errors are not hidden or over-reacted to)");

  console.log("\n-- BookingFlow wiring (source scan) --");
  assert(/doctor\.user\?\.isActive === false/.test(flowSrc), "12. BookingFlow starts unavailable when the list payload says the doctor is inactive");
  assert(/if \(!doctorUnavailable\) void loadSlots\(date\)/.test(flowSrc), "13. No slot request is made for a doctor known to be inactive");
  assert(/r\.doctorUnavailable/.test(flowSrc) && /setSlots\(\[\]\)/.test(flowSrc) && /setDoctorUnavailable\(true\)/.test(flowSrc), "14. A hold DOCTOR_NOT_FOUND clears slots and switches to the unavailable state");
  assert(/key=\{bookingKey\}/.test(readFileSync(join(web, "src", "pages", "patient", "Dashboard.tsx"), "utf8")), "15. Dashboard remounts BookingFlow per doctor, so errors never carry over to another doctor");

  console.log("\n==================================================");
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  failures.forEach((x) => console.log(`    - ${x}`));
  console.log("==================================================\n");
  if (failed > 0) process.exit(1);
}
run();
