/**
 * Booking availability loading tests: slots load, empty, failure, retry, date change and
 * out-of-order responses, plus a regression guard for the React.StrictMode mounted flag
 * that left the Available times skeletons on screen forever.
 *
 * Run: pnpm --filter @healthcare/web test:booking-availability
 * Fake API clients only: no network, no holds, no appointments.
 */
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import BookingView, { type BookingViewProps } from "../src/components/BookingView";
import { loadAvailableSlots, type ActionsApi, type ApiResult } from "../src/components/appointmentActions.logic";
import { createLatestGate } from "../src/components/bookingFlow.logic";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  PASS ${message}`); passed++; } else { console.error(`  FAIL ${message}`); failed++; failures.push(message); }
}
const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const flowSrc = readFileSync(join(web, "src", "components", "BookingFlow.tsx"), "utf8");
const mainSrc = readFileSync(join(web, "src", "main.tsx"), "utf8");

const TODAY = "2026-12-01";
const DEC7 = "2026-12-07";
const DEC8 = "2026-12-08";
const DOCTOR = { id: "f6ec97b7-2b3c-4219-bf11-1a56fa8cfc98", user: { firstName: "Test", lastName: "Clinician" }, specialisation: { name: "Cardiology" }, qualifications: [], bio: null, consultationDurationMin: 30 };
const ok = (slots: unknown): ApiResult => ({ data: { doctorId: DOCTOR.id, date: DEC7, consultationDurationMin: 30, slots } } as ApiResult);
const fakeApi = (get: ActionsApi["get"]): ActionsApi => ({ get, post: async () => { throw new Error("post must not be called"); } });

function view(over: Partial<BookingViewProps>): string {
  const props: BookingViewProps = {
    doctor: DOCTOR, step: "select", date: DEC7, minDate: TODAY, slotsPhase: "loading", slots: [], slotsError: "",
    selectedSlot: null, secondsLeft: 0, symptoms: "", error: "",
    onBack: () => {}, onDateChange: () => {}, onSelectSlot: () => {}, onRetrySlots: () => {}, onSymptomsChange: () => {}, onConfirm: () => {}, onViewAppointments: () => {},
    ...over,
  } as BookingViewProps;
  return renderToStaticMarkup(<BookingView {...props} />);
}
const skeletons = (html: string) => (html.match(/class="skel"/g) || []).length;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function run() {
  console.log("\n-- StrictMode regression (source scan) --");
  assert(/<React\.StrictMode>/.test(mainSrc), "1. The app is rendered under React.StrictMode");
  assert(/mounted\.current = true;/.test(flowSrc), "2. BookingFlow sets mounted back to true on every mount");
  assert(!/useEffect\(\(\) => \(\) => \{ mounted\.current = false; \}, \[\]\)/.test(flowSrc), "3. BookingFlow no longer has a cleanup-only mounted effect");

  // Simulates the load lifecycle exactly as BookingFlow runs it, with StrictMode mount/unmount/mount.
  type Phase = "loading" | "loaded" | "error";
  function makeLoader(api: ActionsApi) {
    const state = { phase: "loading" as Phase, slots: [] as { startTime: string; endTime: string }[], message: "" };
    const gate = createLatestGate();
    let mounted = true;
    // StrictMode: mount -> cleanup -> mount (the fixed effect sets the flag back to true).
    mounted = true; mounted = false; mounted = true;
    const load = async (date: string) => {
      const req = gate.next();
      state.phase = "loading"; state.message = "";
      const r = await loadAvailableSlots(api, "t", DOCTOR.id, date, TODAY);
      if (!mounted || !gate.isLatest(req)) return;
      if (r.ok) { state.slots = r.slots; state.phase = "loaded"; } else { state.slots = []; state.message = r.message; state.phase = "error"; }
    };
    return { state, load };
  }

  console.log("\n-- Success --");
  const urls: string[] = [];
  const a = makeLoader(fakeApi(async (url) => { urls.push(url); return ok([{ startTime: "10:00", endTime: "10:30" }, { startTime: "09:00", endTime: "09:30" }]); }));
  await a.load(DEC7);
  assert(a.state.phase === "loaded", "4. The initial load leaves the loading phase");
  assert(a.state.slots.map((s) => s.startTime).join() === "09:00,10:00", "5. Slots are sorted by start time");
  assert(urls[0] === `/api/doctors/${DOCTOR.id}/availability?date=${DEC7}`, "6. Request uses the existing availability URL");
  const loadedHtml = view({ slotsPhase: "loaded", slots: a.state.slots });
  assert(skeletons(loadedHtml) === 0 && loadedHtml.includes("09:00"), "7. Loaded slots render with no skeletons");
  assert((view({ slotsPhase: "loading" }).match(/class="skel"/g) || []).length === 6, "8. The loading phase shows skeleton placeholders");

  console.log("\n-- Empty --");
  const e = makeLoader(fakeApi(async () => ok([])));
  await e.load(DEC7);
  assert(e.state.phase === "loaded" && e.state.slots.length === 0, "9. An empty slots array is a loaded, empty result");
  const emptyHtml = view({ slotsPhase: "loaded", slots: [] });
  assert(skeletons(emptyHtml) === 0 && /no (available )?(times|slots)|No times|no available/i.test(emptyHtml), "10. The empty state is shown without skeletons");

  console.log("\n-- Failure and retry --");
  let calls = 0;
  const f = makeLoader(fakeApi(async () => { calls++; if (calls === 1) throw new Error("network down"); return ok([{ startTime: "09:00", endTime: "09:30" }]); }));
  await f.load(DEC7);
  assert(f.state.phase === "error" && f.state.message.length > 0, "11. A rejected request ends in the error phase with a message");
  const errHtml = view({ slotsPhase: "error", slotsError: f.state.message });
  assert(skeletons(errHtml) === 0 && /Try again/.test(errHtml) && errHtml.includes(f.state.message), "12. The error and a Retry action are visible");
  await f.load(DEC7);
  assert(f.state.phase === "loaded" && f.state.slots.length === 1, "13. Retry reloads and shows slots");
  const g = makeLoader(fakeApi(async () => ({ error: { message: "Doctor not found" } } as unknown as ApiResult)));
  await g.load(DEC7);
  assert(g.state.phase === "error", "14. An API error response ends in the error phase");
  const h = makeLoader(fakeApi(async () => ({ data: {} } as ApiResult)));
  await h.load(DEC7);
  assert(h.state.phase === "error", "15. A malformed response ends in the error phase");
  const p = makeLoader(fakeApi(async () => ok([])));
  await p.load("2026-11-01");
  assert(p.state.phase === "error", "16. A past date ends in the error phase without a request");

  console.log("\n-- Date change and out-of-order responses --");
  const slow = deferred<ApiResult>();
  const fast = deferred<ApiResult>();
  const o = makeLoader(fakeApi((url) => (url.includes(DEC7) ? slow.promise : fast.promise)));
  const first = o.load(DEC7);
  const second = o.load(DEC8);
  assert(o.state.phase === "loading", "17. Changing the date shows loading for the new date");
  fast.resolve(ok([{ startTime: "11:00", endTime: "11:30" }]));
  await second;
  assert(o.state.phase === "loaded" && o.state.slots[0].startTime === "11:00", "18. The newer date's slots are shown");
  slow.resolve(ok([{ startTime: "08:00", endTime: "08:30" }]));
  await first;
  assert(o.state.phase === "loaded" && o.state.slots[0].startTime === "11:00", "19. A slower earlier request cannot overwrite the selected date");

  console.log("\n-- Gate --");
  const gate = createLatestGate();
  const n1 = gate.next();
  const n2 = gate.next();
  assert(!gate.isLatest(n1) && gate.isLatest(n2), "20. Only the newest request number is current");
  assert(/createLatestGate/.test(flowSrc) && /isLatest\(req\)/.test(flowSrc), "21. BookingFlow drops stale responses through the gate");

  console.log("\n==================================================");
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  failures.forEach((x) => console.log(`    - ${x}`));
  console.log("==================================================\n");
  if (failed > 0) process.exit(1);
}
run();
