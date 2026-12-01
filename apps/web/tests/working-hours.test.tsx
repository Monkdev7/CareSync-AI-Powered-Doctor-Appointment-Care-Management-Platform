/**
 * Admin doctor working-hours tests (logic, API flows and rendered editor states).
 *
 * Run: pnpm --filter @healthcare/web test:working-hours
 * (the web package has no test runner; this reuses the API package's tsx, like the calendar UI tests)
 */

import React from "react"; // tests/ is outside the tsconfig include, so tsx uses the classic JSX transform here
import { renderToStaticMarkup } from "react-dom/server";
import WorkingHoursEditor from "../src/components/WorkingHoursEditor";
import {
  DAYS,
  defaultSchedule,
  emptySchedule,
  fromApi,
  validateSchedule,
  validateDuration,
  toPayload,
  schedulesDiffer,
  loadWorkingHours,
  saveWorkingHours,
  createDoctorWithSchedule,
  retryScheduleSave,
  partialSuccessMessage,
  type ApiResult,
  type DaySchedule,
  type HoursApi,
} from "../src/components/workingHours.logic";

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

const ok = (data: unknown): ApiResult => ({ data, error: null });
const err = (message: string, details?: Array<{ message: string }>, code = "ERR"): ApiResult => ({ data: null, error: { code, message, details } });

type Call = { method: string; url: string; body?: any };

/** Fake API client that records calls and answers from per-method handlers. */
function fakeApi(h: Partial<Record<"get" | "post" | "put" | "patch", (url: string, body?: any) => ApiResult | Promise<ApiResult>>> = {}) {
  const calls: Call[] = [];
  const answer = (method: "get" | "post" | "put" | "patch") => async (url: string, a?: any) => {
    calls.push({ method: method.toUpperCase(), url, body: method === "get" ? undefined : a });
    return h[method] ? h[method]!(url, a) : ok({});
  };
  const api: HoursApi = {
    get: (url) => answer("get")(url),
    post: (url, body) => answer("post")(url, body),
    put: (url, body) => answer("put")(url, body),
    patch: (url, body) => answer("patch")(url, body),
  };
  return { api, calls };
}

const throwing: HoursApi = {
  get: async () => { throw new Error("boom internal"); },
  post: async () => { throw new Error("boom internal"); },
  put: async () => { throw new Error("boom internal"); },
  patch: async () => { throw new Error("boom internal"); },
};

const day = (schedule: DaySchedule[], id: string) => schedule.find((d) => d.day === id)!;
const withDay = (schedule: DaySchedule[], id: string, patch: Partial<DaySchedule>) => schedule.map((d) => (d.day === id ? { ...d, ...patch } : d));

const ROWS = [
  { id: "r1", doctorProfileId: "d1", dayOfWeek: "WEDNESDAY", startTime: "10:00", endTime: "16:00", isActive: true },
  { id: "r2", doctorProfileId: "d1", dayOfWeek: "MONDAY", startTime: "09:30", endTime: "13:00", isActive: true },
  { id: "r3", doctorProfileId: "d1", dayOfWeek: "FRIDAY", startTime: "10:00", endTime: "16:00", isActive: false },
];

async function testLoading() {
  console.log("\n🧪 A. LOADING AND DISPLAYING SCHEDULES");
  const days = fromApi(ROWS)!;
  assert(days.length === 7 && days.map((d) => d.day).join() === DAYS.map((d) => d.id).join(), "1. Rows become seven days in Monday-first order regardless of row order");
  assert(day(days, "MONDAY").enabled && day(days, "MONDAY").start === "09:30" && day(days, "MONDAY").end === "13:00", "2. A stored working day keeps its times");
  assert(!day(days, "FRIDAY").enabled && day(days, "FRIDAY").start === "10:00", "3. A stored inactive day is off");
  assert(!day(days, "TUESDAY").enabled && day(days, "TUESDAY").start === "09:00", "4. A day without a row is off with default times");
  const junk = fromApi([{ dayOfWeek: "FUNDAY", startTime: "09:00", endTime: "17:00", isActive: true }, { dayOfWeek: "TUESDAY", startTime: "bad", endTime: "99:99", isActive: true }])!;
  assert(!junk.some((d) => d.day === ("FUNDAY" as never)) && day(junk, "TUESDAY").start === "09:00" && day(junk, "TUESDAY").end === "17:00", "5. Unknown days are ignored and malformed times fall back to defaults");
  assert(fromApi(null) === null && fromApi({}) === null, "6. A non-array payload is rejected");

  const f = fakeApi({ get: () => ok(ROWS) });
  const loaded = await loadWorkingHours(f.api, "t", "d1");
  assert(loaded.ok && !loaded.isNew && f.calls.length === 1 && f.calls[0].method === "GET" && f.calls[0].url === "/api/doctors/d1/working-hours", "7. Loads from GET /api/doctors/:id/working-hours");
  assert(loaded.ok && day(loaded.days, "WEDNESDAY").enabled && day(loaded.days, "WEDNESDAY").end === "16:00", "8. Loaded schedule matches the stored one");

  const fresh = await loadWorkingHours(fakeApi({ get: () => ok([]) }).api, "t", "d2");
  assert(fresh.ok && fresh.isNew && fresh.days.filter((d) => d.enabled).length === 5 && !day(fresh.days, "SATURDAY").enabled, "9. A doctor with no schedule is flagged new and offered Monday-Friday defaults");

  const apiErr = await loadWorkingHours(fakeApi({ get: () => err("Doctor not found") }).api, "t", "x");
  assert(!apiErr.ok && apiErr.message === "Doctor not found", "10. API error is reported");
  const net = await loadWorkingHours(throwing, "t", "d1");
  assert(!net.ok && !net.message.includes("boom"), "11. Network failure gives a generic message without internals");
  assert(!(await loadWorkingHours(fakeApi({ get: () => ok(null) }).api, "t", "d1")).ok, "12. Malformed response is an error");

  const html = renderToStaticMarkup(<WorkingHoursEditor days={days} dayErrors={{}} durationMin={30} dirty={false} onDayChange={() => {}} onDurationChange={() => {}} />);
  assert((html.match(/data-day=/g) ?? []).length === 7, "13. Editor renders seven day rows");
  assert(html.includes('value="09:30"') && html.includes('value="13:00"'), "14. Editor shows the stored times");
  assert((html.match(/checked=""/g) ?? []).length === 2 && (html.match(/Unavailable/g) ?? []).length === 5, "15. Two working days checked, five shown as Unavailable");
}

function testValidation() {
  console.log("\n🧪 B. VALIDATION");
  const base = defaultSchedule();
  assert(validateSchedule(base, 30).valid, "1. The default weekday schedule is valid");
  const reversed = validateSchedule(withDay(base, "MONDAY", { start: "17:00", end: "09:00" }), 30);
  assert(!reversed.valid && /earlier/.test(reversed.dayErrors.MONDAY ?? ""), "2. Start after end is rejected");
  assert(!validateSchedule(withDay(base, "MONDAY", { start: "12:00", end: "12:00" }), 30).valid, "3. Equal start and end is rejected");
  assert(!validateSchedule(withDay(base, "TUESDAY", { start: "", end: "17:00" }), 30).valid, "4. A cleared time is rejected");
  assert(!validateSchedule(withDay(base, "TUESDAY", { start: "9am", end: "17:00" }), 30).valid, "5. A malformed time is rejected");
  const tooShort = validateSchedule(withDay(base, "WEDNESDAY", { start: "09:00", end: "09:20" }), 30);
  assert(!tooShort.valid && /shorter than one 30-minute/.test(tooShort.dayErrors.WEDNESDAY ?? ""), "6. A window shorter than one consultation is rejected");
  assert(validateSchedule(withDay(base, "WEDNESDAY", { start: "09:00", end: "09:30" }), 30).valid, "7. A window of exactly one consultation is allowed");
  const offBad = validateSchedule(withDay(base, "SATURDAY", { enabled: false, start: "", end: "nonsense" }), 30);
  assert(offBad.valid && !offBad.dayErrors.SATURDAY, "8. Times of a day that is off are not validated");
  const none = validateSchedule(emptySchedule(), 30);
  assert(none.valid && none.warnings.length === 1 && /no bookable slots/.test(none.warnings[0]), "9. No working days is allowed but warns that nothing can be booked");
  assert(validateDuration(30) === null && validateDuration(5) === null && validateDuration(120) === null, "10. Durations 5 to 120 are valid");
  assert(validateDuration(4) !== null && validateDuration(121) !== null && validateDuration(30.5) !== null && validateDuration("") !== null && validateDuration(NaN) !== null, "11. Out-of-range, fractional and empty durations are rejected");
  const badDuration = validateSchedule(base, 4);
  assert(!badDuration.valid && badDuration.durationError !== null, "12. An invalid duration makes the schedule invalid");
  const days = DAYS.map((d) => d.id);
  assert(new Set(toPayload(base).hours.map((h) => h.dayOfWeek)).size === days.length, "13. Each day appears once, so windows cannot overlap or duplicate");

  const payload = toPayload(withDay(withDay(base, "TUESDAY", { enabled: false }), "SATURDAY", { enabled: false, start: "", end: "x" }));
  assert(payload.hours.length === 7, "14. The payload always carries all seven days");
  const tue = payload.hours.find((h) => h.dayOfWeek === "TUESDAY")!;
  assert(tue.isActive === false && tue.startTime === "09:00" && tue.endTime === "17:00", "15. An unavailable day is sent inactive with valid times");
  const sat = payload.hours.find((h) => h.dayOfWeek === "SATURDAY")!;
  assert(sat.isActive === false && sat.startTime < sat.endTime && /^\d\d:\d\d$/.test(sat.startTime), "16. Garbage times on a day that is off are replaced by valid placeholders");
  assert(payload.hours.find((h) => h.dayOfWeek === "MONDAY")!.isActive === true, "17. A working day is sent active");

  assert(!schedulesDiffer(base, defaultSchedule()), "18. Identical schedules do not differ");
  assert(schedulesDiffer(base, withDay(base, "MONDAY", { end: "16:00" })), "19. A changed time is detected");
  assert(schedulesDiffer(base, withDay(base, "FRIDAY", { enabled: false })), "20. Switching a day off is detected");
  assert(!schedulesDiffer(withDay(base, "SUNDAY", { start: "08:00" }), base), "21. Editing the times of a day that stays off is not a change");
}

async function testSaving() {
  console.log("\n🧪 C. SAVING EXISTING DOCTORS");
  const base = defaultSchedule();

  const edited = withDay(base, "MONDAY", { start: "08:30", end: "12:30" });
  const f1 = fakeApi({ put: () => ok([]) });
  const r1 = await saveWorkingHours(f1.api, "t", "d1", edited, 30, { hours: true, duration: false });
  assert(r1.ok && r1.hoursSaved && f1.calls.length === 1 && f1.calls[0].method === "PUT" && f1.calls[0].url === "/api/doctors/d1/working-hours", "1. Edited hours are saved with PUT /api/doctors/:id/working-hours");
  const mon = f1.calls[0].body.hours.find((h: any) => h.dayOfWeek === "MONDAY");
  assert(mon.startTime === "08:30" && mon.endTime === "12:30" && mon.isActive === true && f1.calls[0].body.hours.length === 7, "2. The request body has the edited Monday and all seven days");

  const f2 = fakeApi({ put: () => ok([]) });
  await saveWorkingHours(f2.api, "t", "d1", withDay(base, "WEDNESDAY", { enabled: false }), 30, { hours: true, duration: false });
  const wed = f2.calls[0].body.hours.find((h: any) => h.dayOfWeek === "WEDNESDAY");
  assert(wed.isActive === false && wed.startTime < wed.endTime, "3. Marking a day unavailable sends isActive false with a valid range");

  const f3 = fakeApi({ put: () => ok([]), patch: () => ok({}) });
  const r3 = await saveWorkingHours(f3.api, "t", "d1", edited, 45, { hours: true, duration: true });
  assert(r3.ok && r3.durationSaved && f3.calls.map((c) => c.method).join() === "PUT,PATCH", "4. Hours are saved first, then the consultation length");
  assert(f3.calls[1].url === "/api/doctors/d1" && f3.calls[1].body.consultationDurationMin === 45 && Object.keys(f3.calls[1].body).length === 1, "5. The length goes to PATCH /api/doctors/:id with only consultationDurationMin");

  const f4 = fakeApi({ patch: () => ok({}) });
  const r4 = await saveWorkingHours(f4.api, "t", "d1", base, 20, { hours: false, duration: true });
  assert(r4.ok && f4.calls.length === 1 && f4.calls[0].method === "PATCH", "6. A length-only change sends no PUT");

  const f5 = fakeApi({});
  const r5 = await saveWorkingHours(f5.api, "t", "d1", withDay(base, "MONDAY", { start: "17:00", end: "09:00" }), 30, { hours: true, duration: false });
  assert(!r5.ok && r5.stage === "validation" && f5.calls.length === 0, "7. An invalid time range sends nothing");
  const f5b = fakeApi({});
  const r5b = await saveWorkingHours(f5b.api, "t", "d1", base, 3, { hours: true, duration: true });
  assert(!r5b.ok && r5b.stage === "validation" && f5b.calls.length === 0, "8. An invalid length sends nothing");

  const f6 = fakeApi({ put: () => err("Invalid request data", [{ message: "startTime must be earlier than endTime" }, { message: "Must be HH:mm format" }], "VALIDATION_ERROR"), patch: () => ok({}) });
  const r6 = await saveWorkingHours(f6.api, "t", "d1", edited, 45, { hours: true, duration: true });
  assert(!r6.ok && r6.stage === "hours" && r6.message === "startTime must be earlier than endTime. Must be HH:mm format", "9. API validation details are shown to the admin");
  assert(f6.calls.length === 1, "10. A failed hours save does not go on to change the length");

  const f7 = fakeApi({ put: () => err("Doctor not found", undefined, "NOT_FOUND") });
  const r7 = await saveWorkingHours(f7.api, "t", "d1", edited, 30, { hours: true, duration: false });
  assert(!r7.ok && r7.message === "Doctor not found" && !r7.hoursSaved, "11. An API error without details uses its message");

  const f8 = fakeApi({ put: () => ok([]), patch: () => err("Invalid request data", undefined, "VALIDATION_ERROR") });
  const r8 = await saveWorkingHours(f8.api, "t", "d1", edited, 45, { hours: true, duration: true });
  assert(!r8.ok && r8.stage === "duration" && r8.hoursSaved === true, "12. If only the length fails, the result says the hours were saved");

  const r9 = await saveWorkingHours(throwing, "t", "d1", edited, 30, { hours: true, duration: false });
  assert(!r9.ok && !r9.message.includes("boom"), "13. Network failure is handled without internals");
}

async function testCreation() {
  console.log("\n🧪 D. CREATING A DOCTOR WITH A SCHEDULE");
  const doctor = { email: "new@example.com", password: "Passw0rdOk", firstName: "Nia", lastName: "Doe", specialisationId: "s1", qualifications: ["MD"], consultationDurationMin: 30 };
  const schedule = withDay(defaultSchedule(), "FRIDAY", { end: "13:00" });

  const f1 = fakeApi({ post: () => ok({ id: "new-doc-1" }), put: () => ok([]) });
  const r1 = await createDoctorWithSchedule(f1.api, "t", doctor, schedule);
  assert(r1.stage === "complete" && r1.doctorId === "new-doc-1", "1. Doctor and schedule are created");
  assert(f1.calls.map((c) => `${c.method} ${c.url}`).join() === "POST /api/doctors,PUT /api/doctors/new-doc-1/working-hours", "2. The schedule is saved to the new doctor's id right after creation");
  assert(f1.calls[1].body.hours.find((h: any) => h.dayOfWeek === "FRIDAY").endTime === "13:00", "3. The configured schedule is what is saved");

  const f2 = fakeApi({});
  const r2 = await createDoctorWithSchedule(f2.api, "t", doctor, withDay(defaultSchedule(), "MONDAY", { start: "18:00", end: "09:00" }));
  assert(r2.stage === "invalid" && !r2.validation.valid && f2.calls.length === 0, "4. An invalid schedule stops before any doctor is created");

  const f3 = fakeApi({ post: () => err("An account with this email already exists", undefined, "EMAIL_EXISTS"), put: () => ok([]) });
  const r3 = await createDoctorWithSchedule(f3.api, "t", doctor, schedule);
  assert(r3.stage === "create-failed" && r3.message.includes("already exists") && f3.calls.every((c) => c.method !== "PUT"), "5. If the doctor cannot be created, no schedule is saved");

  const f3b = fakeApi({ post: () => err("Invalid request data", [{ message: "Password must be at least 8 characters" }]) });
  const r3b = await createDoctorWithSchedule(f3b.api, "t", doctor, schedule);
  assert(r3b.stage === "create-failed" && r3b.message === "Password must be at least 8 characters", "6. Doctor-creation validation details are shown");

  let putAttempts = 0;
  const f4 = fakeApi({ post: () => ok({ id: "new-doc-2" }), put: () => { putAttempts++; return putAttempts === 1 ? err("Internal error", undefined, "INTERNAL_ERROR") : ok([]); } });
  const r4 = await createDoctorWithSchedule(f4.api, "t", doctor, schedule);
  assert(r4.stage === "schedule-failed" && r4.doctorId === "new-doc-2" && r4.message === "Internal error", "7. If the schedule fails after creation, the result carries the new doctor's id");
  assert(f4.calls.filter((c) => c.method === "POST").length === 1, "8. The doctor was created exactly once");

  const retry = await retryScheduleSave(f4.api, "t", "new-doc-2", schedule, 30);
  assert(retry.ok, "9. Retrying the schedule succeeds");
  assert(f4.calls.filter((c) => c.method === "POST").length === 1 && f4.calls.filter((c) => c.method === "PUT").length === 2, "10. The retry sends only the schedule: no second doctor is created");
  assert(f4.calls[f4.calls.length - 1].url === "/api/doctors/new-doc-2/working-hours", "11. The retry targets the already-created doctor");

  const f5 = fakeApi({ post: () => ok({}) });
  const r5 = await createDoctorWithSchedule(f5.api, "t", doctor, schedule);
  assert(r5.stage === "create-failed" && f5.calls.every((c) => c.method !== "PUT"), "12. A creation response without an id is treated as a failure");

  const r6 = await createDoctorWithSchedule(throwing, "t", doctor, schedule);
  assert(r6.stage === "create-failed" && !r6.message.includes("boom"), "13. Network failure on creation is handled");

  const msg = partialSuccessMessage("Internal error");
  assert(msg.includes("Doctor account created") && msg.includes("Internal error") && msg.includes("no second account") && msg.includes("no bookable slots"), "14. The partial-success message explains what happened and what to do");
}

function testRendering() {
  console.log("\n🧪 E. RENDERED EDITOR STATES");
  const days = defaultSchedule();
  const noop = () => {};
  const render = (props: Partial<React.ComponentProps<typeof WorkingHoursEditor>> = {}) =>
    renderToStaticMarkup(<WorkingHoursEditor days={days} dayErrors={{}} onDayChange={noop} {...props} />);

  assert(render({ dirty: true }).includes("Unsaved changes"), "1. Unsaved changes are indicated");
  assert(render({ dirty: false }).includes("Saved") && !render({ dirty: false }).includes("Unsaved"), "2. A clean schedule shows Saved");
  const create = render();
  assert(!create.includes("Unsaved") && !create.includes(">Saved<"), "3. Without a dirty flag (create form) no save state is shown");
  assert(!create.includes("Consultation length"), "4. The length field is hidden when not provided (create form has its own)");
  assert(render({ durationMin: 30, onDurationChange: noop }).includes("Consultation length"), "5. The length field is shown for existing doctors");
  const errored = render({ dayErrors: { MONDAY: "Start time must be earlier than end time." }, durationMin: 4, durationError: "Consultation length must be between 5 and 120 minutes.", onDurationChange: noop });
  assert(errored.includes("Start time must be earlier than end time.") && errored.includes("between 5 and 120"), "6. Day and length errors are displayed");
  assert(render({ warnings: ["No working days selected: this doctor will have no bookable slots."] }).includes("no bookable slots"), "7. The no-working-days warning is displayed");
  const disabled = render({ disabled: true });
  assert((disabled.match(/disabled=""/g) ?? []).length >= 7, "8. Controls are disabled while saving");
  assert(render().includes("clinic local time"), "9. The clinic-local-time convention is stated");
  assert(DAYS.every((d) => render().includes(d.label)), "10. All seven weekday labels appear");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Admin Working Hours Tests");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    await testLoading();
    testValidation();
    await testSaving();
    await testCreation();
    testRendering();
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
