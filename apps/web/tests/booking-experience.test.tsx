/**
 * Stage 2B tests: Find Doctors directory, doctor profile demo labelling, and the booking
 * experience (date and slot selection, hold countdown and expiry, errors, duplicate
 * submissions, success state).
 *
 * Run: pnpm --filter @healthcare/web test:booking-experience
 * Synthetic data and fake API clients only: no real booking calls are made.
 * DoctorDirectory, DoctorProfileView and BookingView are hook-free, so their element
 * trees are inspected directly to reach the real click handlers.
 */
import React, { isValidElement, type ReactElement, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import DoctorDirectory from "../src/components/DoctorDirectory";
import DoctorProfileView from "../src/components/DoctorProfileView";
import BookingView, { type BookingViewProps } from "../src/components/BookingView";
import { createSubmitGuard, type ActionsApi, type ApiResult, type Slot } from "../src/components/appointmentActions.logic";
import {
  DEMO_DOCTOR_DETAILS,
  DEMO_PROFILE_LABEL,
  NOT_PROVIDED,
  TEST_CLINICIAN_PROFILE_ID,
  doctorProfileContent,
} from "../src/components/doctorProfile.logic";
import {
  HOLD_SECONDS,
  MAX_SYMPTOMS_LENGTH,
  confirmBlocker,
  confirmFlow,
  formatCountdown,
  formatLongDate,
  holdExpiryMs,
  holdFlow,
  holdTone,
  remainingSeconds,
  tomorrowString,
} from "../src/components/bookingFlow.logic";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  PASS ${message}`); passed++; } else { console.error(`  FAIL ${message}`); failed++; failures.push(message); }
}
const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (p: string) => readFileSync(join(web, "src", p), "utf8");

function walk(node: ReactNode, visit: (el: ReactElement<any>) => void): void {
  if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return; }
  if (!isValidElement(node)) return;
  const el = node as ReactElement<any>;
  visit(el);
  if (typeof el.type === "function") walk((el.type as (p: any) => ReactNode)(el.props), visit);
  else walk(el.props?.children, visit);
}
function find(node: ReactNode, pred: (el: ReactElement<any>) => boolean): ReactElement<any>[] {
  const out: ReactElement<any>[] = [];
  walk(node, (el) => { if (pred(el)) out.push(el); });
  return out;
}
const textOf = (n: ReactNode): string => (Array.isArray(n) ? n.map(textOf).join("") : isValidElement(n) ? textOf((n.props as any).children) : typeof n === "string" || typeof n === "number" ? String(n) : "");

// Fixtures
const CLINICIAN = {
  id: TEST_CLINICIAN_PROFILE_ID,
  user: { firstName: "Test", lastName: "Clinician" },
  specialisation: { name: "Cardiology" },
  qualifications: ["MD"],
  bio: null as string | null,
  consultationDurationMin: 30,
};
const SMITH = {
  id: "dp000000-0000-0000-0000-000000000001",
  user: { firstName: "Sarah", lastName: "Smith" },
  specialisation: { name: "Cardiology" },
  qualifications: ["MD", "FACC", "Board Certified Cardiologist", "Extra"],
  bio: "Stored bio text.",
  consultationDurationMin: 30,
};
const PLAIN = { id: "plain-1", user: { firstName: "Ana", lastName: "Lopez" }, specialisation: null, qualifications: [] as string[], bio: null, consultationDurationMin: null };
const SLOTS: Slot[] = [{ startTime: "09:00", endTime: "09:30" }, { startTime: "09:30", endTime: "10:00" }, { startTime: "10:00", endTime: "10:30" }];

function viewProps(over: Partial<BookingViewProps> = {}): BookingViewProps {
  return {
    doctor: CLINICIAN, step: "select", date: "2030-03-05", minDate: "2030-03-01", slotsPhase: "loaded", slots: SLOTS, slotsError: "",
    selectedSlot: null, secondsLeft: 0, symptoms: "", error: "",
    onBack() {}, onDateChange() {}, onSelectSlot() {}, onRetrySlots() {}, onSymptomsChange() {}, onConfirm() {}, onViewAppointments() {},
    ...over,
  };
}
const viewHtml = (over: Partial<BookingViewProps> = {}) => renderToStaticMarkup(<BookingView {...viewProps(over)} />);

type Call = { method: string; url: string; body?: any };
function fakeApi(handler: (c: Call) => ApiResult | Promise<ApiResult>) {
  const calls: Call[] = [];
  const api: ActionsApi = {
    get: async (url) => { const c = { method: "GET", url }; calls.push(c); return handler(c); },
    post: async (url, body) => { const c = { method: "POST", url, body }; calls.push(c); return handler(c); },
  };
  return { api, calls };
}
const ok = (data: any = {}): ApiResult => ({ data, error: null });
const err = (code: string, message: string): ApiResult => ({ data: null, error: { code, message } });
const throwing: ActionsApi = { get: async () => { throw new Error("db detail"); }, post: async () => { throw new Error("db detail"); } };
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function testDirectory() {
  console.log("\nA. FIND DOCTORS DIRECTORY");
  const noop = () => {};
  const loading = renderToStaticMarkup(<DoctorDirectory doctors={[]} phase="loading" onBook={noop} onProfile={noop} onRetry={noop} />);
  assert(loading.includes('aria-busy="true"') && (loading.match(/doc-card-skel/g) ?? []).length === 3 && !loading.includes('data-testid="doctor-card"'), "1. Loading shows three skeleton cards, no doctor cards");
  assert(loading.includes("Loading doctors"), "2. Loading is announced to screen readers");

  const retried: string[] = [];
  const errTree = <DoctorDirectory doctors={[]} phase="error" onBook={noop} onProfile={noop} onRetry={() => retried.push("retry")} />;
  const errHtml = renderToStaticMarkup(errTree);
  assert(errHtml.includes('role="alert"') && errHtml.includes("couldn&#x27;t load the doctors") && !errHtml.includes("No doctors available"), "3. Error state is an alert and is not shown as empty");
  find(errTree, (e) => e.type === "button")[0]?.props.onClick();
  assert(retried.length === 1, "4. Try again calls onRetry");
  const staleOk = renderToStaticMarkup(<DoctorDirectory doctors={[CLINICIAN]} phase="error" onBook={noop} onProfile={noop} onRetry={noop} />);
  assert(staleOk.includes('data-testid="directory-list"') && !staleOk.includes('data-testid="directory-error"'), "5. A failed refresh keeps the doctors already loaded");

  const empty = renderToStaticMarkup(<DoctorDirectory doctors={[]} phase="loaded" onBook={noop} onProfile={noop} onRetry={noop} />);
  assert(empty.includes("No doctors available") && empty.includes('data-testid="directory-empty"'), "6. Loaded with no doctors shows the empty state");

  const calls: string[] = [];
  const tree = <DoctorDirectory doctors={[CLINICIAN, SMITH, PLAIN]} phase="loaded" onBook={(d) => calls.push(`book:${d.id}`)} onProfile={(d) => calls.push(`profile:${d.id}`)} onRetry={noop} />;
  const html = renderToStaticMarkup(tree);
  assert((html.match(/data-testid="doctor-card"/g) ?? []).length === 3, "7. One card per doctor");
  assert((html.match(/class="doc-actions"/g) ?? []).length === 3 && (html.match(/class="doc-facts"/g) ?? []).length === 3, "8. Every card has the same structure (identity, facts, actions) so heights and alignment match");
  assert(html.includes("Dr. Test Clinician") && html.includes("Cardiology") && html.includes("30 min consultation"), "9. Name, speciality and duration are shown");
  assert(html.includes(">MD<") && html.includes(">FACC<") && html.includes(">+1<") && !html.includes(">Extra<"), "10. Qualifications are chips from the record; extra ones collapse to +N");
  const plainCard = html.split('data-testid="doctor-card"')[3];
  assert(plainCard.includes(NOT_PROVIDED) && !/>MD</.test(plainCard), "11. A doctor without qualifications, speciality or duration shows 'Not provided', nothing invented");
  const labels = find(tree, (e) => e.type === "button").map((b) => b.props["aria-label"]);
  assert(labels.includes("Book an appointment with Dr. Test Clinician") && labels.includes("View profile of Dr. Test Clinician"), "12. Book and View profile have descriptive accessible names");
  const buttons = find(tree, (e) => e.type === "button");
  buttons.find((b) => b.props["aria-label"] === "Book an appointment with Dr. Sarah Smith")?.props.onClick();
  buttons.find((b) => b.props["aria-label"] === "View profile of Dr. Sarah Smith")?.props.onClick();
  assert(calls.join() === `book:${SMITH.id},profile:${SMITH.id}`, "13. Book and View profile call their own handlers with the doctor");
  const dir = src("components/DoctorDirectory.tsx");
  assert(!dir.includes("api.") && !/useState|useEffect/.test(dir), "14. The directory only displays data (no API calls or hooks)");
}

function testProfile() {
  console.log("\nB. DOCTOR PROFILE DEMO LABELLING");
  const c = doctorProfileContent(CLINICIAN);
  assert(c.isDemo && c.introductionIsDemo && c.areasOfInterest.length > 0 && c.languages.length > 0, "1. Dr. Test Clinician (by profile id) gets labelled demo introduction, interests, languages");
  assert(JSON.stringify(c.qualifications) === JSON.stringify(["MD"]), "2. Qualifications are exactly the stored ones");
  const imposter = doctorProfileContent({ ...CLINICIAN, id: "11111111-1111-1111-1111-111111111111" });
  assert(!imposter.isDemo && imposter.areasOfInterest.length === 0 && imposter.experience === NOT_PROVIDED, "3. Same name with a different id gets no demo information (id match only)");
  assert(Object.keys(DEMO_DOCTOR_DETAILS).length === 3, "4. Demo details exist for exactly three ids");
  const smithBefore = DEMO_DOCTOR_DETAILS["dp000000-0000-0000-0000-000000000001"];
  assert(smithBefore.areasOfInterest.join() === "Heart health check-ups,Blood pressure follow-up,Lifestyle and prevention advice" && smithBefore.experience === "Demo account: consultations for adult patients" && !smithBefore.introduction, "5. Dr. Smith's demo information is unchanged");
  const withBio = doctorProfileContent({ ...CLINICIAN, bio: "Real stored bio." });
  assert(withBio.introduction === "Real stored bio." && !withBio.introductionIsDemo, "6. A stored bio always wins over the demo introduction");

  const demo = DEMO_DOCTOR_DETAILS[TEST_CLINICIAN_PROFILE_ID];
  const demoText = [demo.introduction ?? "", ...demo.areasOfInterest, ...demo.languages, demo.experience].join(" | ");
  assert(!/\b(MD|MBBS|PhD|FACC|FRCP|board|certif\w*|licen[cs]\w*|fellow\w*|diploma|degree|accredit\w*|qualif\w*|registered|years?|\d+\+?)\b/i.test(demoText), "7. Demo text contains no credentials, licences or invented years of experience");
  assert(/demo/i.test(demo.experience) && /demo/i.test(demo.introduction ?? ""), "8. Demo experience and introduction say they are demo content");
  assert(Object.keys(demo).sort().join() === "areasOfInterest,experience,introduction,languages", "9. Demo data has no qualification or certification fields");

  const html = renderToStaticMarkup(<DoctorProfileView doctor={CLINICIAN} onBack={() => {}} onBook={() => {}} />);
  assert(html.includes('data-testid="demo-label"') && html.includes('data-testid="demo-intro-label"') && html.includes(DEMO_PROFILE_LABEL), "10. 'Demo profile information' is visible on the introduction and the practice details");
  assert(html.includes("Experience shown here is not verified"), "11. Synthetic experience is stated as not verified");
  assert(html.includes(">MD<") && !/Board|FACC|Certified/.test(html), "12. Only the stored qualification is displayed");
  const plain = renderToStaticMarkup(<DoctorProfileView doctor={PLAIN} onBack={() => {}} onBook={() => {}} />);
  assert(!plain.includes(DEMO_PROFILE_LABEL) && (plain.match(/Not provided/g) ?? []).length >= 5, "13. A doctor without data gets plain fallbacks and no demo label");
  const smith = renderToStaticMarkup(<DoctorProfileView doctor={SMITH} onBack={() => {}} onBook={() => {}} />);
  assert(smith.includes('data-testid="demo-label"') && !smith.includes('data-testid="demo-intro-label"') && smith.includes("Stored bio text."), "14. A doctor with a stored bio shows it without a demo label on the introduction");
  let booked = 0;
  const tree = <DoctorProfileView doctor={CLINICIAN} onBack={() => {}} onBook={() => booked++} />;
  const book = find(tree, (e) => e.props["data-testid"] === "profile-book")[0];
  assert(!!book && /btn-lg/.test(book.props.className) && /Book appointment/.test(textOf(book.props.children)), "15. Book appointment is a prominent large button");
  book.props.onClick();
  assert(booked === 1, "16. Book appointment starts the booking flow");
}

function testLogic() {
  console.log("\nC. BOOKING LOGIC");
  assert(tomorrowString(new Date(2030, 11, 31, 23, 30)) === "2031-01-01" && tomorrowString(new Date(2030, 0, 31, 0, 5)) === "2030-02-01", "1. Tomorrow is calculated in local calendar time across month and year ends");
  assert(formatCountdown(299) === "4:59" && formatCountdown(300) === "5:00" && formatCountdown(61) === "1:01" && formatCountdown(0) === "0:00" && formatCountdown(-5) === "0:00", "2. Countdown formatting");
  assert(remainingSeconds(10_000, 4_500) === 6 && remainingSeconds(10_000, 10_000) === 0 && remainingSeconds(10_000, 20_000) === 0, "3. Remaining seconds rounds up and never goes negative");
  assert(holdTone(120) === "normal" && holdTone(60) === "warning" && holdTone(1) === "warning" && holdTone(0) === "expired", "4. Countdown tone: normal, warning in the last minute, expired");
  const now = 1_000_000;
  assert(holdExpiryMs({ expiresAt: new Date(now + 120_000).toISOString() }, now) === now + 120_000, "5. Server expiry is used when valid");
  assert(holdExpiryMs({}, now) === now + HOLD_SECONDS * 1000 && holdExpiryMs({ expiresAt: "junk" }, now) === now + 300_000 && holdExpiryMs({ expiresAt: new Date(now - 5).toISOString() }, now) === now + 300_000, "6. Missing, invalid or past expiry falls back to five minutes");
  assert(holdExpiryMs({ expiresAt: new Date(now + 3_600_000).toISOString() }, now) === now + 300_000, "7. An expiry beyond five minutes is capped");
  assert(formatLongDate("2030-03-05") === "Tuesday, 5 March 2030" && formatLongDate("bad") === "bad" && formatLongDate("2030-02-31") === "2030-02-31", "8. Long date comes from the date parts, invalid input is returned unchanged");
  assert(confirmBlocker("") !== null && confirmBlocker("   ") !== null && confirmBlocker("cough") === null && confirmBlocker("x".repeat(MAX_SYMPTOMS_LENGTH + 1)) !== null, "9. Symptoms are required, trimmed and length-limited");
}

function testSelection() {
  console.log("\nD. SELECTED DATE AND SLOT");
  const html = viewHtml();
  assert(html.includes('id="booking-date"') && html.includes('min="2030-03-01"') && html.includes('value="2030-03-05"') && html.includes('for="booking-date"'), "1. Date input is labelled, bounded by today, and shows the chosen date");
  assert(html.includes('data-testid="selected-date"') && html.includes("Tuesday, 5 March 2030"), "2. The selected date is spelled out");
  assert((html.match(/aria-pressed="false"/g) ?? []).length === 3 && !html.includes("slot-btn selected"), "3. With nothing chosen no slot looks selected");
  const picked = viewHtml({ selectedSlot: SLOTS[1] });
  assert((picked.match(/aria-pressed="true"/g) ?? []).length === 1 && /slot-btn selected" aria-pressed="true"[^>]*>09:30/.test(picked), "4. Exactly the chosen slot is marked selected and pressed");
  assert(picked.includes('aria-current="step"') && picked.includes("Choose a time"), "5. The progress list shows the current step");
  let chosen: Slot | null = null;
  const tree = <BookingView {...viewProps({ onSelectSlot: (s) => { chosen = s; } })} />;
  find(tree, (e) => e.type === "button" && String(e.props.className).includes("slot-btn"))[2]?.props.onClick();
  assert(chosen !== null && (chosen as Slot).startTime === "10:00", "6. Clicking a slot passes that slot to the handler");
  const dates: string[] = [];
  find(<BookingView {...viewProps({ onDateChange: (d) => dates.push(d) })} />, (e) => e.type === "input")[0]?.props.onChange({ target: { value: "2030-03-06" } });
  assert(dates.join() === "2030-03-06", "7. Changing the date calls the handler with the new date");
  assert(viewHtml({ slotsPhase: "loading" }).includes('data-testid="slots-loading"') && !viewHtml({ slotsPhase: "loading" }).includes("slot-grid\" role"), "8. Loading slots shows skeletons");
  assert(viewHtml({ slots: [] }).includes('data-testid="slots-empty"') && viewHtml({ slots: [] }).includes("Try another date"), "9. No slots shows an empty message");
  let retried = 0;
  const errTree = <BookingView {...viewProps({ slotsPhase: "error", slotsError: "Could not load available times." , onRetrySlots: () => retried++ })} />;
  assert(renderToStaticMarkup(errTree).includes('data-testid="slots-error"') && renderToStaticMarkup(errTree).includes('role="alert"'), "10. A slot loading failure is an alert");
  find(errTree, (e) => e.type === "button" && textOf(e.props.children) === "Try again")[0]?.props.onClick();
  assert(retried === 1, "11. The slot error offers Try again");
  const holding = viewHtml({ step: "holding", selectedSlot: SLOTS[0] });
  assert((holding.match(/ disabled=""/g) ?? []).length >= 4 && holding.includes("Reserving"), "12. While a time is being reserved the date and every slot are disabled");
}

function testHoldAndConfirmView() {
  console.log("\nE. HOLD COUNTDOWN AND EXPIRY");
  const held = viewHtml({ step: "held", selectedSlot: SLOTS[0], secondsLeft: 299, symptoms: "" });
  assert(held.includes('data-testid="hold-countdown"') && held.includes(">4:59<") && held.includes('role="timer"') && held.includes("Time reserved for you"), "1. The held view shows the countdown");
  assert(held.includes("hold-banner ") && !held.includes("hold-banner warning") && !held.includes("hold-banner expired"), "2. More than a minute left uses the normal style");
  assert(!held.includes('data-testid="slot-grid"'), "3. The slot list is replaced by the reservation");
  const warn = viewHtml({ step: "held", selectedSlot: SLOTS[0], secondsLeft: 45, symptoms: "cough" });
  assert(warn.includes("hold-banner warning") && warn.includes(">0:45<") && warn.includes("Less than one minute left"), "4. The last minute switches to a warning and is announced once to screen readers");
  const gone = viewHtml({ step: "held", selectedSlot: SLOTS[0], secondsLeft: 0, symptoms: "cough" });
  assert(gone.includes("hold-banner expired") && gone.includes("Reservation expired") && /<button type="submit"[^>]*disabled=""/.test(gone), "5. An expired reservation is shown as expired and Confirm is disabled");
  assert(/<button type="submit"[^>]*disabled=""/.test(held), "6. Confirm is disabled until symptoms are entered");
  const ready = viewHtml({ step: "held", selectedSlot: SLOTS[0], secondsLeft: 200, symptoms: "cough" });
  assert(!/<button type="submit"[^>]*disabled=""/.test(ready), "7. Confirm is enabled with symptoms and time left");
  assert(ready.includes('for="booking-symptoms"') && ready.includes('id="booking-symptoms"') && ready.includes('aria-describedby="booking-symptoms-hint"') && ready.includes('aria-required="true"') && ready.includes(`5/${MAX_SYMPTOMS_LENGTH}`), "8. Symptoms field is labelled, described, required and has a character count");
  assert(ready.includes("Tuesday, 5 March 2030") && ready.includes("09:00 – 09:30") && ready.includes('data-testid="booking-summary"'), "9. The reserved date and time are summarised");
  const tree = <BookingView {...viewProps({ step: "held", selectedSlot: SLOTS[0], secondsLeft: 200, symptoms: "cough" })} />;
  assert(find(tree, (e) => e.type === "form").length === 1, "10. The symptom input is a real form");
}

async function testErrors() {
  console.log("\nF. ERROR STATES");
  const taken = fakeApi(() => err("SLOT_UNAVAILABLE", "This slot is not available"));
  const h1 = await holdFlow(taken.api, "t", "doc-1", "2030-03-05", SLOTS[0]);
  assert(!h1.ok && h1.reloadSlots && /no longer available/.test(h1.message) && h1.code === "SLOT_UNAVAILABLE", "1. A taken slot explains itself and asks to reload the times");
  const down = await holdFlow(throwing, "t", "doc-1", "2030-03-05", SLOTS[0]);
  assert(!down.ok && /Could not reach the server/.test(down.message) && !down.message.includes("db detail"), "2. A network failure shows a safe message with no internals");
  const noId = await holdFlow(fakeApi(() => ok({})).api, "t", "doc-1", "2030-03-05", SLOTS[0]);
  assert(!noId.ok && noId.reloadSlots, "3. A hold response without an id is a failure");
  const other = await holdFlow(fakeApi(() => err("DOCTOR_NOT_FOUND", "Doctor not found or inactive")).api, "t", "doc-1", "2030-03-05", SLOTS[0]);
  assert(!other.ok && other.message === "Doctor not found or inactive" && !other.reloadSlots, "4. Other server messages are passed through");
  const expired = await confirmFlow(fakeApi(() => err("HOLD_EXPIRED", "Hold expired or invalid. Please select a new slot.")).api, "t", "h1", "cough");
  assert(!expired.ok && expired.holdLost && /expired/.test(expired.message), "5. An expired hold on confirm asks the patient to choose a time again");
  const booked = await confirmFlow(fakeApi(() => err("SLOT_ALREADY_BOOKED", "Appointment slot is no longer available")).api, "t", "h1", "cough");
  assert(!booked.ok && booked.holdLost && /just taken/.test(booked.message), "6. A slot booked by someone else on confirm loses the hold");
  const server = await confirmFlow(fakeApi(() => err("INTERNAL", "Something broke")).api, "t", "h1", "cough");
  assert(!server.ok && !server.holdLost && server.message === "Something broke", "7. Other confirm errors keep the hold so the patient can retry");
  const net = await confirmFlow(throwing, "t", "h1", "cough");
  assert(!net.ok && !net.holdLost && !net.message.includes("db detail"), "8. A network failure on confirm is safe and retryable");
  const none = fakeApi(() => ok({}));
  const empty = await confirmFlow(none.api, "t", "h1", "   ");
  assert(!empty.ok && empty.code === "VALIDATION" && none.calls.length === 0, "9. Blank symptoms are rejected without calling the API");
  const shown = viewHtml({ error: "That time is no longer available. Please choose another." });
  assert(shown.includes('data-testid="booking-error"') && shown.includes('role="alert"') && shown.includes("no longer available"), "10. The view shows the error as an alert");
}

async function testContractAndDuplicates() {
  console.log("\nG. API CONTRACT AND DUPLICATE SUBMISSIONS");
  const f = fakeApi((c) => (c.url.endsWith("/hold") ? ok({ id: "hold-1", expiresAt: new Date(Date.now() + 300_000).toISOString() }) : ok({ id: "appt-1" })));
  const h = await holdFlow(f.api, "tok", "doc-1", "2030-03-05", SLOTS[0]);
  assert(h.ok && h.holdId === "hold-1", "1. Hold returns the hold id");
  const c = await confirmFlow(f.api, "tok", "hold-1", "  cough  ");
  assert(c.ok, "2. Confirm succeeds");
  assert(JSON.stringify(f.calls[0]) === JSON.stringify({ method: "POST", url: "/api/appointments/hold", body: { doctorProfileId: "doc-1", slotDate: "2030-03-05", slotStartTime: "09:00", slotEndTime: "09:30" } }), "3. The hold request has exactly the existing endpoint and body");
  assert(JSON.stringify(f.calls[1]) === JSON.stringify({ method: "POST", url: "/api/appointments/confirm", body: { holdId: "hold-1", symptoms: "cough" } }), "4. The confirm request has exactly the existing endpoint and body");

  const slow = fakeApi(async (call) => { await delay(25); return call.url.endsWith("/hold") ? ok({ id: "hold-1" }) : ok({}); });
  const g1 = createSubmitGuard();
  await Promise.all([1, 2, 3].map(() => g1.run(() => holdFlow(slow.api, "t", "doc-1", "2030-03-05", SLOTS[0]))));
  assert(slow.calls.filter((x) => x.url.endsWith("/hold")).length === 1, "5. Triple-clicking a slot sends one hold request");
  const g2 = createSubmitGuard();
  await Promise.all([1, 2, 3].map(() => g2.run(() => confirmFlow(slow.api, "t", "hold-1", "cough"))));
  assert(slow.calls.filter((x) => x.url.endsWith("/confirm")).length === 1, "6. Triple-clicking Confirm sends one confirm request");
  await g2.run(async () => 1);
  assert(!g2.isBusy(), "7. The guard releases after a request finishes");

  const confirming = viewHtml({ step: "confirming", selectedSlot: SLOTS[0], secondsLeft: 100, symptoms: "cough" });
  assert(/<button type="submit"[^>]*disabled=""[^>]*aria-busy="true"|<button type="submit"[^>]*aria-busy="true"[^>]*disabled=""/.test(confirming) && confirming.includes("Confirming"), "8. While confirming the button is disabled, busy and says Confirming");
  assert(/<textarea[^>]*disabled=""/.test(confirming) && /<button type="button"[^>]*disabled=""[^>]*>.*Back to doctors/.test(confirming), "9. While confirming the symptoms and Back are locked");
  let confirmed = 0;
  const tree = <BookingView {...viewProps({ step: "held", selectedSlot: SLOTS[0], secondsLeft: 100, symptoms: "cough", onConfirm: () => confirmed++ })} />;
  let prevented = 0;
  find(tree, (e) => e.type === "form")[0].props.onSubmit({ preventDefault: () => prevented++ });
  assert(confirmed === 1 && prevented === 1, "10. Submitting the form confirms once and prevents the browser submit");

  const flow = src("components/BookingFlow.tsx");
  assert(flow.includes("createSubmitGuard()") && /holdGuard\.current\.run/.test(flow) && /confirmGuard\.current\.run/.test(flow), "11. BookingFlow runs hold and confirm through submit guards");
  assert(flow.includes("holdFlow(") && flow.includes("confirmFlow(") && !/api\.post\(/.test(flow), "12. BookingFlow calls the API only through holdFlow and confirmFlow");
  assert(/if \(step !== "held" \|\| !holdId\) return;/.test(flow) && /if \(step !== "select"\) return;/.test(flow), "13. Actions are ignored in the wrong step");
  assert(flow.includes("slotsRequest.current") && flow.includes("mounted.current"), "14. Stale slot responses and unmounted updates are ignored");
  const logic = src("components/bookingFlow.logic.ts");
  assert(!/toISOString|getUTC/.test(logic + flow), "15. No UTC date conversion in booking code");
}

function testSuccess() {
  console.log("\nH. SUCCESS STATE");
  let viewed = 0;
  const tree = <BookingView {...viewProps({ step: "success", selectedSlot: SLOTS[0], onViewAppointments: () => viewed++ })} />;
  const html = renderToStaticMarkup(tree);
  assert(html.includes('data-testid="booking-success"') && html.includes("Appointment confirmed") && html.includes('role="status"'), "1. The success panel is announced");
  assert(html.includes("Dr. Test Clinician") && html.includes("Tuesday, 5 March 2030") && html.includes("09:00 – 09:30") && html.includes("Cardiology"), "2. It summarises doctor, date and time");
  assert(!html.includes("<form") && !html.includes('id="booking-symptoms"') && !html.includes("slot-grid"), "3. The form and slots are gone, so nothing can be submitted twice");
  find(tree, (e) => e.props["data-testid"] === "view-appointments")[0]?.props.onClick();
  assert(viewed === 1, "4. View my appointments navigates on demand");
  const flow = src("components/BookingFlow.tsx");
  const dash = src("pages/patient/Dashboard.tsx");
  assert(/setStep\("success"\);\s*onBooked\(\);/.test(flow) && !/setTimeout/.test(dash + flow), "5. Success refreshes the appointment list and no longer auto-redirects after a timer");
}

function testIntegration() {
  console.log("\nI. DASHBOARD INTEGRATION");
  const dash = src("pages/patient/Dashboard.tsx");
  assert(dash.includes("<BookingFlow key={bookingKey}") && dash.includes("<DoctorDirectory doctors={doctors} phase={doctorsPhase}"), "1. The dashboard renders the directory and the booking flow");
  assert(dash.includes('api.get("/api/doctors",token)') && !dash.includes("/api/appointments/hold") && !dash.includes("/api/appointments/confirm"), "2. Doctor loading is unchanged; hold and confirm live in the booking flow");
  assert(dash.includes("const selectDoc=(d:any)=>{ setSelectedDoctor(d); setBookingKey(k=>k+1); setView(\"book\"); };"), "3. Book starts a fresh booking each time");
  const css = src("styles.css");
  assert(css.includes(".hold-banner.expired") && css.includes(".slot-btn.selected") && css.includes(".doc-actions"), "4. Styles for the new states exist and reuse the Stage 1 tokens");
  const files = ["components/BookingView.tsx", "components/BookingFlow.tsx", "components/DoctorDirectory.tsx"].map(src).join("\n");
  assert(!/#[0-9a-fA-F]{6}\b/.test(files.replace(/&#x[0-9a-f]+;/gi, "")), "5. No hard-coded colours in the new components");
}

async function run() {
  console.log("==================================================");
  console.log("  Stage 2B: Doctors, Profiles and Booking Tests");
  console.log("==================================================");
  testDirectory();
  testProfile();
  testLogic();
  testSelection();
  testHoldAndConfirmView();
  await testErrors();
  await testContractAndDuplicates();
  testSuccess();
  testIntegration();
  console.log("\n==================================================");
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  failures.forEach((f) => console.log(`    - ${f}`));
  console.log("==================================================\n");
  if (failed > 0) process.exit(1);
}
run();
