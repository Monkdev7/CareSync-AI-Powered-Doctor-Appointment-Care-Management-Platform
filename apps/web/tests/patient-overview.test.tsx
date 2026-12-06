/**
 * Patient Overview dashboard tests: derived figures (nothing invented), loading /
 * error / empty / populated states, accessible actions, navigation callbacks and
 * dashboard integration.
 *
 * Run: pnpm --filter @healthcare/web test:patient-overview
 * (the web package has no test runner; this reuses the API package's tsx, like the other UI tests)
 *
 * Synthetic data only. PatientOverview is a hook-free function component, so its
 * element tree is inspected directly to invoke the real click handlers.
 */

import React, { isValidElement, type ReactElement, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import PatientOverview from "../src/components/PatientOverview";
import {
  dateTile,
  doctorName,
  greeting,
  initialsOf,
  overviewStats,
  statDisplay,
  timeRange,
  upcomingAppointments,
  welcomeSubtitle,
  type LoadPhase,
  type OverviewAppointment,
  type OverviewDoctor,
} from "../src/components/patientOverview.logic";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}

const NOW = new Date(2026, 11, 2, 9, 30); // Wed 2 Dec 2026, 09:30 local
const doc = (id: string, first: string, last: string, spec = "Cardiology", mins = 30): OverviewDoctor & Record<string, unknown> =>
  ({ id, user: { firstName: first, lastName: last }, specialisation: { name: spec }, consultationDurationMin: mins, qualifications: ["MD", "FACC", "PhD"] });
const appt = (id: string, status: string, date: string, start: string, end = "", d = doc("d1", "Sarah", "Smith")): OverviewAppointment => ({
  id, status, slotDate: `${date}T00:00:00.000Z`, slotStartTime: start, slotEndTime: end || undefined,
  doctorProfile: { user: d.user, specialisation: d.specialisation },
});
const DOCTORS = [doc("d1", "Sarah", "Smith"), doc("d2", "Michael", "Jones", "Dermatology", 20), doc("d3", "Ana", "Lopez", "General", 15), doc("d4", "Ken", "Ito", "Neurology")];
const APPTS = [
  appt("a-late", "CONFIRMED", "2026-12-20", "11:00", "11:30"),
  appt("a-soon", "CONFIRMED", "2026-12-03", "10:00", "10:30"),
  appt("a-soon2", "CONFIRMED", "2026-12-03", "09:00", "09:30", doc("d2", "Michael", "Jones", "Dermatology")),
  appt("a-done", "COMPLETED", "2026-11-20", "09:00", "09:30"),
  appt("a-cancel", "CANCELLED", "2026-11-25", "09:00"),
  appt("a-5", "CONFIRMED", "2026-12-28", "09:00"),
  appt("a-6", "CONFIRMED", "2026-12-29", "09:00"),
];

type Calls = Array<[string, unknown]>;
function props(over: Partial<React.ComponentProps<typeof PatientOverview>> = {}) {
  const calls: Calls = [];
  const p: React.ComponentProps<typeof PatientOverview> = {
    firstName: "Priya",
    appointments: APPTS,
    appointmentsPhase: "loaded",
    doctors: DOCTORS,
    doctorsPhase: "loaded",
    calendar: <div data-testid="calendar-slot">CALENDAR CARD</div>,
    onNavigate: (to) => calls.push(["navigate", to]),
    onViewAppointment: (id) => calls.push(["view", id]),
    onBookDoctor: (d) => calls.push(["book", d.id]),
    onRetryAppointments: () => calls.push(["retryAppointments", null]),
    onRetryDoctors: () => calls.push(["retryDoctors", null]),
    now: NOW,
    ...over,
  };
  return { p, calls };
}
const html = (over: Partial<React.ComponentProps<typeof PatientOverview>> = {}) => renderToStaticMarkup(<PatientOverview {...props(over).p} />);

/** All host elements (DOM tags) in the tree returned by the component, depth-first. */
function hostElements(node: ReactNode, out: ReactElement<any>[] = []): ReactElement<any>[] {
  if (Array.isArray(node)) { node.forEach((n) => hostElements(n, out)); return out; }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<any>;
  if (typeof el.type === "string") out.push(el);
  hostElements(el.props?.children, out);
  return out;
}
const textOf = (node: ReactNode): string => {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement(node)) return textOf((node as ReactElement<any>).props?.children);
  return "";
};
function buttons(over: Partial<React.ComponentProps<typeof PatientOverview>> = {}) {
  const { p, calls } = props(over);
  const tree = PatientOverview(p);
  const all = hostElements(tree).filter((e) => e.type === "button");
  const find = (label: string) => all.find((b) => b.props["aria-label"] === label || textOf(b.props.children).trim() === label);
  return { all, find, calls };
}

function testLogic() {
  console.log("\n🧪 A. FIGURES COME ONLY FROM LOADED DATA");
  const s = overviewStats(APPTS, DOCTORS);
  assert(s.upcoming === 5 && s.completed === 1 && s.doctors === 4 && s.totalVisits === 7, "1. Upcoming = CONFIRMED, Completed = COMPLETED, Doctors and Total visits are counts");
  assert(JSON.stringify(overviewStats([], [])) === JSON.stringify({ upcoming: 0, completed: 0, doctors: 0, totalVisits: 0 }), "2. No data gives zeros (only once loaded)");
  assert(statDisplay(5, "loaded") === "5" && statDisplay(0, "loaded") === "0" && statDisplay(0, "loading") === "—" && statDisplay(3, "error") === "—", "3. While loading or after an error a dash is shown, never a guessed number");
  const up = upcomingAppointments(APPTS, 4);
  assert(up.map((a) => a.id).join() === "a-soon2,a-soon,a-late,a-5", "4. Upcoming list: confirmed only, soonest first by date then time, at most 4");
  assert(upcomingAppointments([appt("x", "COMPLETED", "2026-12-03", "09:00")]).length === 0, "5. Completed and cancelled appointments are not upcoming");
  assert(greeting(5) === "Good morning" && greeting(11) === "Good morning" && greeting(12) === "Good afternoon" && greeting(16) === "Good afternoon" && greeting(17) === "Good evening" && greeting(23) === "Good evening", "6. The greeting follows the local hour");
  const t = dateTile("2026-12-03T00:00:00.000Z");
  assert(t.day === "3" && t.month === "Dec" && t.weekday === "Thu", "7. The date tile uses the calendar date without a time-zone shift");
  assert(dateTile("garbage").day === "", "8. An invalid date gives an empty tile");
  assert(doctorName({ firstName: "Sarah", lastName: "Smith" }) === "Dr. Sarah Smith" && doctorName(null) === "Dr." && initialsOf({ firstName: "sarah", lastName: "smith" }) === "SS", "9. Doctor names and initials");
  assert(timeRange("10:00", "10:30") === "10:00 – 10:30" && timeRange("10:00") === "10:00", "10. Time range with or without an end time");
  assert(welcomeSubtitle(s, "loaded") === "You have 5 upcoming appointments." && welcomeSubtitle({ ...s, upcoming: 1 }, "loaded") === "You have 1 upcoming appointment.", "11. The subtitle states the real upcoming count");
  assert(/no upcoming appointments/.test(welcomeSubtitle({ ...s, upcoming: 0 }, "loaded")) && /Loading/.test(welcomeSubtitle(s, "loading")) && /could not be loaded/.test(welcomeSubtitle(s, "error")), "12. The subtitle covers empty, loading and error");
}

function testWelcomeAndStats() {
  console.log("\n🧪 B. WELCOME AND STATISTICS");
  const h = html();
  assert(h.includes("<h1 class=\"page-title\">Good morning, Priya</h1>") && h.includes("Wednesday, 2 December 2026"), "1. A single h1 greets the patient with today's date");
  assert((h.match(/<h1/g) ?? []).length === 1, "2. There is exactly one page heading");
  for (const [label, value] of [["Upcoming", "5"], ["Completed", "1"], ["Doctors", "4"], ["Total visits", "7"]]) {
    assert(new RegExp(`<div class="stat-label">${label}</div><div class="stat-value" aria-live="polite">${value}</div>`).test(h), `3. Stat card "${label}" shows ${value}`);
  }
  assert((h.match(/class="stat stat-with-icon"/g) ?? []).length === 4, "4. Exactly four consistent stat cards");
  const loading = html({ appointmentsPhase: "loading", doctorsPhase: "loading", appointments: [], doctors: [] });
  assert((loading.match(/aria-live="polite">—</g) ?? []).length === 4 && !/aria-live="polite">0</.test(loading), "5. While loading every stat shows a dash, not 0");
  const half = html({ appointmentsPhase: "loaded", doctorsPhase: "error", doctors: [] });
  assert(/Doctors<\/div><div class="stat-value" aria-live="polite">—/.test(half) && /Upcoming<\/div><div class="stat-value" aria-live="polite">5/.test(half), "6. Each stat follows the load state of its own data");
  assert(html({ firstName: "" }).includes(">Good morning</h1>"), "7. Without a first name the greeting has no dangling comma");
  assert(html({ now: new Date(2026, 11, 2, 18, 0) }).includes("Good evening, Priya"), "8. Evening greeting");
}

function testUpcoming() {
  console.log("\n🧪 C. UPCOMING APPOINTMENTS");
  const h = html();
  assert(h.includes("Upcoming appointments") && h.includes("Your next confirmed consultations"), "1. The section has a heading and description");
  assert((h.match(/class="appt-row appt-row-button/g) ?? []).length === 4, "2. Up to four upcoming appointments are listed");
  assert(h.indexOf("Dr. Michael Jones") < h.indexOf("Dr. Sarah Smith"), "3. The soonest appointment is first");
  assert(/appt-row-next[^"]*"[^>]*>.*?Next<\/span>/.test(h) && (h.match(/>Next</g) ?? []).length === 1, "4. Only the next appointment is highlighted with a 'Next' badge");
  assert(h.includes("Dermatology · ") && h.includes("Thu, 09:00 – 09:30"), "5. Rows show specialisation, weekday and time range");
  assert(h.includes('aria-label="View appointment with Dr. Michael Jones on Thu 3 Dec at 09:00"'), "6. Each row is a button with a descriptive accessible name");
  assert(!/<button[^>]*>(?:(?!<\/button>).)*<(h\d|p|div)[ >]/.test(h), "7. No headings, paragraphs or divs inside buttons (valid HTML)");
  assert(h.includes("<ul class=\"appt-list\">"), "8. The appointments are a semantic list");
  assert(h.includes(">View all<"), "9. 'View all' leads to the appointments page");

  const empty = html({ appointments: [appt("x", "COMPLETED", "2026-11-01", "09:00")] });
  assert(empty.includes("No upcoming appointments") && empty.includes("will appear here") && empty.includes(">Find a doctor<") && !empty.includes(">View all<"), "10. Empty state with a Find a doctor action");
  const loading = html({ appointmentsPhase: "loading", appointments: [] });
  assert(loading.includes('aria-busy="true"') && loading.includes("Loading appointments") && !loading.includes("No upcoming appointments"), "11. Loading state (never shown as empty)");
  const error = html({ appointmentsPhase: "error", appointments: [] });
  assert(error.includes("Your appointments could not be loaded.") && /<button[^>]*>Retry<\/button>/.test(error) && !error.includes("No upcoming appointments"), "12. Error state with Retry (never shown as empty)");
}

function testActionsCalendarDoctors() {
  console.log("\n🧪 D. QUICK ACTIONS, CALENDAR AND DOCTORS");
  const h = html();
  for (const label of ["Find Doctors", "Appointments", "Medications", "Notifications"]) {
    assert(new RegExp(`<button type="button" class="quick-action">.*?<span>${label}</span>`).test(h), `1. Quick action "${label}" is a real button`);
  }
  assert(h.includes('data-testid="calendar-slot"') && h.indexOf("Quick actions") < h.indexOf("calendar-slot"), "2. The Google Calendar card is shown in the side column");
  assert(h.includes("Available doctors") && (h.match(/<li class="doc-card">/g) ?? []).length === 3, "3. Three doctor cards are shown");
  assert(h.includes("Dr. Sarah Smith") && h.includes("Cardiology") && h.includes("30 min consultation") && h.includes("MD, FACC") && !h.includes("PhD"), "4. Doctor cards show name, specialisation, duration and up to two qualifications");
  assert(h.includes('aria-label="Book an appointment with Dr. Michael Jones"') && h.includes(">All doctors<"), "5. Each card has a labelled Book action; 'All doctors' is available");
  const noSpec = html({ doctors: [{ id: "z", user: { firstName: "No", lastName: "Spec" } }] });
  assert(noSpec.includes("General practice") && !noSpec.includes("min consultation"), "6. Missing details degrade gracefully (nothing invented beyond a neutral label)");
  const docsLoading = html({ doctorsPhase: "loading", doctors: [] });
  assert(docsLoading.includes("Loading doctors") && !docsLoading.includes("No doctors available"), "7. Doctors loading state");
  const docsErr = html({ doctorsPhase: "error", doctors: [] });
  assert(docsErr.includes("Doctors could not be loaded.") && (docsErr.match(/>Retry</g) ?? []).length === 1, "8. Doctors error state with Retry");
  const docsEmpty = html({ doctors: [] });
  assert(docsEmpty.includes("No doctors available yet") && !docsEmpty.includes(">All doctors<"), "9. Doctors empty state");
  const allButtons = (h.match(/<button /g) ?? []).length;
  assert(allButtons === (h.match(/<button type="button"/g) ?? []).length, "10. Every button declares type=\"button\"");
  assert(!/<div[^>]*onClick|role="button"/.test(h), "11. No clickable divs");
}

function testCallbacks() {
  console.log("\n🧪 E. ACTIONS CALL THE DASHBOARD");
  const b = buttons();
  b.find("Book an appointment")!.props.onClick();
  b.find("View all")!.props.onClick();
  for (const q of ["Find Doctors", "Appointments", "Medications", "Notifications"]) {
    b.all.find((x) => x.props.className === "quick-action" && textOf(x.props.children).includes(q))!.props.onClick();
  }
  b.find("All doctors")!.props.onClick();
  assert(b.calls.map((c) => c[1]).join() === "doctors,appointments,doctors,appointments,medications,notifications,doctors", "1. Header, View all, quick actions and All doctors navigate to the right destinations");
  b.find("View appointment with Dr. Michael Jones on Thu 3 Dec at 09:00")!.props.onClick();
  b.find("Book an appointment with Dr. Ana Lopez")!.props.onClick();
  assert(JSON.stringify(b.calls.slice(-2)) === JSON.stringify([["view", "a-soon2"], ["book", "d3"]]), "2. A row opens that appointment; Book opens booking for that doctor");

  const e = buttons({ appointments: [], appointmentsPhase: "error", doctors: [], doctorsPhase: "error" });
  e.all.filter((x) => textOf(x.props.children).trim() === "Retry").forEach((x) => x.props.onClick());
  assert(JSON.stringify(e.calls.map((c) => c[0])) === JSON.stringify(["retryAppointments", "retryDoctors"]), "3. Each Retry reloads its own data");
  const empty = buttons({ appointments: [] });
  empty.find("Find a doctor")!.props.onClick();
  assert(empty.calls.at(-1)![1] === "doctors", "4. The empty-state action opens Find Doctors");
}

function testIntegration() {
  console.log("\n🧪 F. PATIENT DASHBOARD INTEGRATION");
  const web = join(dirname(fileURLToPath(import.meta.url)), "..");
  const src = readFileSync(join(web, "src", "pages", "patient", "Dashboard.tsx"), "utf8");
  assert(src.includes("<PatientOverview") && src.includes("calendar={<CalendarConnection />}"), "1. The Overview renders PatientOverview with the existing Google Calendar card");
  assert(src.includes('api.get("/api/doctors",token)') && src.includes('api.get("/api/appointments",token)'), "2. The existing API calls are unchanged");
  assert(src.includes("onViewAppointment={(id)=>void viewDetail(id)}") && src.includes("onBookDoctor={(d)=>selectDoc(d)}"), "3. Rows open the existing detail view; Book uses the existing booking flow");
  assert(src.includes("onNavigate={(to)=>{ setApptDetail(null); setView(to); }}"), "4. Navigation uses the existing views");
  assert(/setAppointmentsPhase\("loaded"\)/.test(src) && /setDoctorsPhase\("loaded"\)/.test(src) && /p==="loaded"\?p:"error"/.test(src), "5. Load state is tracked, and a failed refresh keeps data already shown");
  assert(src.includes('{id:"overview",icon:LayoutDashboard,label:"Overview"}') && src.includes("<NotificationsPanel/>") && src.includes("<MedicationsList />"), "6. Other patient views and navigation are kept");
  assert(!src.includes("Good morning, {user?.firstName}") && !src.includes('className="quick-action" onClick'), "7. The old overview markup (hard-coded greeting, clickable divs) is gone");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Patient Overview Dashboard Tests");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    testLogic();
    testWelcomeAndStats();
    testUpcoming();
    testActionsCalendarDoctors();
    testCallbacks();
    testIntegration();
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
