/**
 * Patient portal fixes:
 *   A. Doctor profile view distinct from booking (demo details labelled, no invented credentials)
 *   B. All / Upcoming / Completed appointment filters
 *   C. Session persistence across a page refresh
 *
 * Run: pnpm --filter @healthcare/web test:patient-portal-fixes
 * (the web package has no test runner; this reuses the API package's tsx, like the other UI tests)
 *
 * Synthetic data only. No network: the API client and storage are fakes. The
 * hook-free components are called directly to reach their real click handlers.
 */
import React, { isValidElement, type ReactElement, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import DoctorProfileView from "../src/components/DoctorProfileView";
import AppointmentsList from "../src/components/AppointmentsList";
import AuthStatusScreen from "../src/components/AuthStatusScreen";
import {
  DEMO_DOCTOR_DETAILS,
  TEST_CLINICIAN_PROFILE_ID,
  DEMO_PROFILE_LABEL,
  NOT_PROVIDED,
  doctorProfileContent,
} from "../src/components/doctorProfile.logic";
import {
  FILTER_EMPTY,
  filterAppointments,
  filterCounts,
  isUpcoming,
  nextFilter,
  nowTime,
  type AppointmentFilter,
} from "../src/components/appointmentFilters.logic";
import {
  TOKEN_KEY,
  clearSession,
  homePath,
  initialAuth,
  isTokenExpired,
  postLoginPath,
  restoreSession,
  routeGate,
  saveSession,
  tokenExpiry,
  type SessionApi,
  type StorageLike,
} from "../src/context/auth.logic";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (p: string) => readFileSync(join(web, "src", p), "utf8");

/** Visit every element, expanding hook-free function components. */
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

// ─── Fixtures ───────────────────────────────────────────────────────────────
const SMITH = {
  id: "dp000000-0000-0000-0000-000000000001",
  user: { firstName: "Sarah", lastName: "Smith" },
  specialisation: { name: "Cardiology" },
  qualifications: ["MD", "FACC", "Board Certified Cardiologist"],
  bio: "Synthetic bio for tests.",
  consultationDurationMin: 30,
};
const JONES = {
  id: "dp000000-0000-0000-0000-000000000002",
  user: { firstName: "Michael", lastName: "Jones" },
  specialisation: { name: "Dermatology" },
  qualifications: ["MD", "Board Certified Dermatologist"],
  bio: "Another synthetic bio.",
  consultationDurationMin: 20,
};
const OTHER = {
  id: "11111111-2222-3333-4444-555555555555",
  user: { firstName: "Test", lastName: "Doctor" },
  specialisation: null,
  qualifications: [],
  bio: null,
  consultationDurationMin: 0,
};

/** Credential-like words that demo text must never contain. */
const CREDENTIAL_WORDS = /\b(MD|M\.D\.|MBBS|PhD|DO|FACC|FRCP|board|certif\w*|licen[cs]\w*|fellow\w*|diploma|degree|accredit\w*|qualif\w*|registered|years?)\b/i;

function appt(id: string, status: string, date: string, start: string, extra: Record<string, unknown> = {}) {
  return {
    id, status, slotDate: `${date}T00:00:00.000Z`, slotStartTime: start, slotEndTime: start,
    doctorProfile: { user: { firstName: "Sarah", lastName: "Smith" }, specialisation: { name: "Cardiology" } },
    ...extra,
  };
}

// Browser-local "now": 10 May 2026, 14:30.
const NOW = new Date(2026, 4, 10, 14, 30, 0);
const LIST = [
  appt("a-past-yesterday", "CONFIRMED", "2026-05-09", "16:00"),
  appt("a-today-early", "CONFIRMED", "2026-05-10", "09:00"),
  appt("a-today-now", "CONFIRMED", "2026-05-10", "14:30"),
  appt("a-today-later", "CONFIRMED", "2026-05-10", "14:31"),
  appt("a-tomorrow", "CONFIRMED", "2026-05-11", "08:00"),
  appt("a-next-month", "CONFIRMED", "2026-06-01", "10:00"),
  appt("a-completed-old", "COMPLETED", "2026-04-01", "10:00"),
  appt("a-completed-new", "COMPLETED", "2026-05-08", "11:00"),
  appt("a-cancelled-future", "CANCELLED", "2026-05-20", "10:00"),
  appt("a-held-future", "HELD", "2026-05-21", "10:00"),
];
const ids = (xs: { id: string }[]) => xs.map((x) => x.id).join(",");

// ─── Auth fakes ─────────────────────────────────────────────────────────────
function fakeStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => { data[k] = v; },
    removeItem: (k) => { delete data[k]; },
  };
}
const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function jwt(payload: Record<string, unknown>): string {
  return `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url(JSON.stringify(payload))}.fake-signature`;
}
const NOW_MS = Date.UTC(2026, 4, 10, 12, 0, 0);
const VALID = jwt({ sub: "u1", role: "PATIENT", exp: Math.floor(NOW_MS / 1000) + 3600 });
const EXPIRED = jwt({ sub: "u1", role: "PATIENT", exp: Math.floor(NOW_MS / 1000) - 1 });
const PATIENT = { id: "u1", email: "p@example.test", firstName: "Pat", lastName: "Ient", role: "PATIENT" };

function fakeApi(reply: () => Promise<{ data: any; error: any }>): SessionApi & { calls: { url: string; token?: string | null }[] } {
  const calls: { url: string; token?: string | null }[] = [];
  return { calls, get: (url, token) => { calls.push({ url, token }); return reply(); } };
}

async function run() {
  try {
    // ═══ A. Doctor profile ═════════════════════════════════════════════════
    console.log("\nA. Doctor profile content");
    const smith = doctorProfileContent(SMITH);
    assert(smith.name === "Dr. Sarah Smith" && smith.initials === "SS", "name and initials from the record");
    assert(smith.specialisation === "Cardiology", "specialisation from the record");
    assert(smith.duration === "30 min consultation", "consultation duration from the record");
    assert(JSON.stringify(smith.qualifications) === JSON.stringify(SMITH.qualifications), "qualifications are exactly the stored ones");
    assert(smith.introduction === SMITH.bio, "introduction is the stored bio");
    assert(smith.isDemo && smith.areasOfInterest.length > 0 && smith.languages.length > 0, "seeded demo doctor gets demo interests and languages");
    const jones = doctorProfileContent(JONES);
    assert(jones.isDemo && JSON.stringify(jones.qualifications) === JSON.stringify(JONES.qualifications), "second seeded doctor: demo details, stored qualifications only");

    const other = doctorProfileContent(OTHER);
    assert(!other.isDemo, "non-seeded doctor is not marked demo");
    assert(other.areasOfInterest.length === 0 && other.languages.length === 0, "non-seeded doctor: no interests or languages invented");
    assert(other.experience === NOT_PROVIDED, "non-seeded doctor: experience 'Not provided'");
    assert(other.specialisation === NOT_PROVIDED && other.duration === NOT_PROVIDED, "missing specialisation / duration fall back to 'Not provided'");
    assert(other.qualifications.length === 0, "no qualifications invented when none are stored");
    assert(/not added a profile introduction/.test(other.introduction), "missing bio gets a neutral fallback");
    assert(doctorProfileContent({ ...SMITH, qualifications: null }).qualifications.length === 0, "null qualifications handled");

    console.log("\nA2. Demo details claim no credentials");
    const demoIds = Object.keys(DEMO_DOCTOR_DETAILS);
    assert(demoIds.length === 3 && demoIds.includes(SMITH.id) && demoIds.includes(JONES.id) && demoIds.includes(TEST_CLINICIAN_PROFILE_ID), "demo details exist only for the two seeded doctor ids and the Test Clinician id");
    for (const id of demoIds) {
      const d = DEMO_DOCTOR_DETAILS[id];
      const text = [...d.areasOfInterest, ...d.languages, d.experience].join(" | ");
      assert(!CREDENTIAL_WORDS.test(text), `demo text for ${id.slice(-1)} has no credential-like words`);
      assert(/demo/i.test(d.experience), `demo experience text for ${id.slice(-1)} says it is a demo`);
    }
    const demoKeys = Object.keys(DEMO_DOCTOR_DETAILS[SMITH.id]).sort().join(",");
    assert(demoKeys === "areasOfInterest,experience,languages", "demo data has no qualification / certification fields");

    console.log("\nA3. Profile view rendering");
    const smithHtml = renderToStaticMarkup(<DoctorProfileView doctor={SMITH} onBack={() => {}} onBook={() => {}} />);
    assert(smithHtml.includes("Dr. Sarah Smith") && smithHtml.includes("Cardiology") && smithHtml.includes("30 min consultation"), "shows name, specialisation, duration");
    assert(SMITH.qualifications.every((q) => smithHtml.includes(q)), "shows stored qualifications");
    assert(smithHtml.includes(SMITH.bio), "shows the introduction");
    assert(smithHtml.includes(DEMO_PROFILE_LABEL) && smithHtml.includes('data-testid="demo-label"'), "seeded doctor: 'Demo profile information' label shown");
    assert(smithHtml.includes("Areas of interest") && smithHtml.includes("Languages") && smithHtml.includes("Experience"), "shows interests, languages, experience rows");
    const otherHtml = renderToStaticMarkup(<DoctorProfileView doctor={OTHER} onBack={() => {}} onBook={() => {}} />);
    assert(!otherHtml.includes(DEMO_PROFILE_LABEL), "non-seeded doctor: no demo label");
    assert((otherHtml.match(/Not provided/g) || []).length >= 5, "non-seeded doctor: graceful 'Not provided' fallbacks");
    assert(!/Board|FACC|Certified/.test(otherHtml), "non-seeded doctor: no credentials shown");
    assert(smithHtml.includes("<h2") && smithHtml.includes('type="button"'), "heading and real buttons");

    let booked = 0, back = 0;
    const tree = DoctorProfileView({ doctor: SMITH, onBack: () => back++, onBook: () => booked++ });
    const bookBtn = find(tree, (el) => el.type === "button" && el.props["data-testid"] === "profile-book")[0];
    bookBtn?.props.onClick();
    assert(booked === 1 && back === 0, "profile 'Book appointment' calls onBook only");
    const backBtn = find(tree, (el) => el.type === "button" && el.props["data-testid"] !== "profile-book")[0];
    backBtn?.props.onClick();
    assert(back === 1 && booked === 1, "Back to doctors calls onBack only");

    console.log("\nA4. Dashboard wiring: Profile vs Book");
    const dash = src("pages/patient/Dashboard.tsx");
    // Stage 2B moved the cards into DoctorDirectory; the dashboard passes the same handlers down.
    const dir = src("components/DoctorDirectory.tsx");
    assert(dash.includes("onBook={selectDoc} onProfile={openProfile}"), "Dashboard wires Book to selectDoc and Profile to openProfile");
    assert(/onClick=\{\(\) => onProfile\(d\)\}[^>]*>.*View profile<\/button>/.test(dir), "Profile button calls onProfile(d)");
    assert(/onClick=\{\(\) => onBook\(d\)\}[^>]*>.*Book<\/button>/.test(dir), "Book button still calls onBook(d)");
    assert(!/onBook\(d\)\}[^>]*>[^<]*<[^>]*>View profile</.test(dir), "Profile does not call onBook");
    const openProfile = dash.match(/const openProfile=\(d:any\)=>\{([^}]*)\}/)?.[1] ?? "";
    assert(openProfile.includes('setView("profile")') && !/selectDoc|loadSlots|api\./.test(openProfile), "openProfile only shows the profile (no booking, no API call)");
    assert(dash.includes('<DoctorProfileView doctor={profileDoctor} onBack={()=>setView("doctors")} onBook={()=>selectDoc(profileDoctor)}/>'), "profile view books through the existing selectDoc flow");
    assert(dash.includes('view==="profile"?"Doctor Profile"'), "topbar title for the profile view");

    // ═══ B. Appointment filters ════════════════════════════════════════════
    console.log("\nB. Filters");
    assert(ids(filterAppointments(LIST, "all", NOW)).split(",").length === LIST.length, "All shows every appointment");
    assert(filterAppointments(LIST, "all", NOW).some((a) => a.status === "CANCELLED") && filterAppointments(LIST, "all", NOW).some((a) => a.status === "HELD"), "All includes other statuses");
    const up = filterAppointments(LIST, "upcoming", NOW);
    assert(ids(up) === "a-today-later,a-tomorrow,a-next-month", "Upcoming = future CONFIRMED, soonest first");
    assert(!up.some((a) => a.id === "a-past-yesterday"), "past-date CONFIRMED excluded from Upcoming");
    assert(!up.some((a) => a.id === "a-today-early"), "earlier today CONFIRMED excluded from Upcoming");
    assert(!up.some((a) => a.id === "a-today-now"), "CONFIRMED starting this exact minute excluded");
    assert(up.some((a) => a.id === "a-today-later"), "CONFIRMED one minute from now included");
    assert(!up.some((a) => a.status !== "CONFIRMED"), "Upcoming excludes cancelled / held / completed");
    const done = filterAppointments(LIST, "completed", NOW);
    assert(ids(done) === "a-completed-new,a-completed-old", "Completed = COMPLETED only, newest first");
    assert(ids(filterAppointments(LIST, "all", NOW)).startsWith("a-next-month,a-held-future,a-cancelled-future"), "All sorted newest first");
    const counts = filterCounts(LIST, NOW);
    assert(counts.all === 10 && counts.upcoming === 3 && counts.completed === 2, "tab counts");

    console.log("\nB2. Date / time boundaries (no UTC shift)");
    const late = new Date(2026, 4, 10, 23, 59, 0);
    assert(isUpcoming(appt("x", "CONFIRMED", "2026-05-11", "00:00"), late), "23:59 today: tomorrow 00:00 is upcoming");
    assert(!isUpcoming(appt("x", "CONFIRMED", "2026-05-10", "23:59"), late), "23:59 today: today 23:59 is not");
    const nye = new Date(2026, 11, 31, 23, 30, 0);
    assert(isUpcoming(appt("x", "CONFIRMED", "2027-01-01", "00:00"), nye), "year boundary: 1 Jan next year is upcoming");
    assert(isUpcoming(appt("x", "CONFIRMED", "2026-12-31", "23:45"), nye) && !isUpcoming(appt("x", "CONFIRMED", "2026-12-31", "23:30"), nye), "year boundary: same-day times compared");
    const midnight = new Date(2026, 4, 11, 0, 5, 0);
    assert(!isUpcoming(appt("x", "CONFIRMED", "2026-05-10", "23:00"), midnight), "just after midnight: yesterday's late slot is past");
    assert(isUpcoming({ id: "x", status: "CONFIRMED", slotDate: "2026-05-11", slotStartTime: "09:00" }, NOW), "date-only slotDate string supported");
    assert(nowTime(new Date(2026, 0, 1, 7, 5)) === "07:05", "local time is zero-padded HH:mm");
    const fromLocal = new Date(2026, 4, 11, 0, 30, 0); // local just after midnight
    assert(isUpcoming(appt("x", "CONFIRMED", "2026-05-11", "09:00"), fromLocal), "local date used for 'today' (no toISOString)");

    console.log("\nB3. Stable ordering");
    const ties = [appt("t-b", "CONFIRMED", "2026-05-12", "10:00"), appt("t-a", "CONFIRMED", "2026-05-12", "10:00"), appt("t-c", "CONFIRMED", "2026-05-12", "09:00")];
    const snapshot = ids(ties);
    assert(ids(filterAppointments(ties, "upcoming", NOW)) === "t-c,t-a,t-b", "same start time: tie broken by id");
    assert(ids(filterAppointments(ties, "all", NOW)) === "t-a,t-b,t-c", "All: newest first, ties by id");
    assert(ids(filterAppointments([...ties].reverse(), "all", NOW)) === "t-a,t-b,t-c", "order independent of input order");
    assert(ids(ties) === snapshot, "input array not modified");

    console.log("\nB4. Tabs markup and accessibility");
    const htmlAll = renderToStaticMarkup(<AppointmentsList appointments={LIST} filter="all" onFilterChange={() => {}} onOpen={() => {}} onFindDoctor={() => {}} now={NOW} />);
    assert(htmlAll.includes('role="tablist"') && (htmlAll.match(/role="tab"/g) || []).length === 3, "tablist with three tabs");
    assert((htmlAll.match(/aria-selected="true"/g) || []).length === 1 && /class="tab active"[^>]*>All|aria-selected="true"[^>]*class="tab active"[^>]*>All/.test(htmlAll), "only All is selected and styled active");
    assert((htmlAll.match(/tabindex="0"/g) || []).length === 1 && (htmlAll.match(/tabindex="-1"/g) || []).length === 2, "roving tabindex");
    assert(htmlAll.includes('role="tabpanel"') && htmlAll.includes('aria-controls="appt-tabpanel"') && htmlAll.includes('aria-labelledby="appt-tab-all"'), "tabs control a labelled tabpanel");
    assert((htmlAll.match(/class="appt-row appt-row-button"/g) || []).length === 10, "every appointment is a button row");
    const htmlUp = renderToStaticMarkup(<AppointmentsList appointments={LIST} filter="upcoming" onFilterChange={() => {}} onOpen={() => {}} onFindDoctor={() => {}} now={NOW} />);
    assert(/aria-selected="true"[^>]*class="tab active"[^>]*data-filter="upcoming"/.test(htmlUp), "Upcoming tab active when selected");
    assert((htmlUp.match(/appt-row-button/g) || []).length === 3, "Upcoming renders 3 rows");
    assert(htmlAll.includes(">10<") || htmlAll.includes("(10)"), "count shown in tab");
    assert(htmlAll.includes("2026-05-11") && htmlAll.includes(">11<") && htmlAll.includes(">May<"), "row date read from the stored date text");

    for (const f of ["all", "upcoming", "completed"] as AppointmentFilter[]) {
      const source = f === "all" ? [] : [appt("only-cancelled", "CANCELLED", "2026-05-20", "10:00")];
      const h = renderToStaticMarkup(<AppointmentsList appointments={source} filter={f} onFilterChange={() => {}} onOpen={() => {}} onFindDoctor={() => {}} now={NOW} />);
      assert(h.includes(`data-testid="appt-empty-${f}"`) && h.includes(FILTER_EMPTY[f].title), `empty state for ${f}`);
    }
    assert(new Set(Object.values(FILTER_EMPTY).map((e) => e.title)).size === 3, "each filter has its own empty-state title");

    console.log("\nB5. Interaction");
    let opened = "", changed: AppointmentFilter | "" = "", findDoc = 0, focused = "";
    const listTree = AppointmentsList({ appointments: LIST, filter: "all", onFilterChange: (f) => { changed = f; }, onOpen: (id) => { opened = id; }, onFindDoctor: () => findDoc++, now: NOW });
    const rows = find(listTree, (el) => el.type === "button" && String(el.props.className).includes("appt-row-button"));
    rows.find((r) => r.props["data-appt-id"] === "a-tomorrow")?.props.onClick();
    assert(opened === "a-tomorrow", "clicking a row opens that appointment's detail");
    const tabs = find(listTree, (el) => el.props?.role === "tab");
    tabs.find((t) => t.props["data-filter"] === "completed")?.props.onClick();
    assert(changed === "completed", "clicking a tab changes the filter");
    let prevented = false;
    const ev = (key: string) => ({ key, preventDefault: () => { prevented = true; }, currentTarget: { parentElement: { querySelector: (sel: string) => ({ focus: () => { focused = sel; } }) } } });
    tabs[0].props.onKeyDown(ev("ArrowRight"));
    assert(changed === "upcoming" && prevented && focused.includes("upcoming"), "ArrowRight selects and focuses the next tab");
    tabs[0].props.onKeyDown(ev("ArrowLeft"));
    assert(changed === "completed", "ArrowLeft wraps to the last tab");
    changed = ""; prevented = false;
    tabs[0].props.onKeyDown(ev("a"));
    assert(changed === "" && !prevented, "other keys ignored");
    assert(nextFilter("completed", "ArrowRight") === "all" && nextFilter("upcoming", "Home") === "all" && nextFilter("all", "End") === "completed", "wrap, Home and End");
    const emptyTree = AppointmentsList({ appointments: [], filter: "all", onFilterChange: () => {}, onOpen: () => {}, onFindDoctor: () => findDoc++, now: NOW });
    find(emptyTree, (el) => el.type === "button" && String(el.props.className).includes("btn-accent"))[0]?.props.onClick();
    assert(findDoc === 1, "empty state 'Find a doctor' works");

    console.log("\nB6. Dashboard wiring: filters");
    assert(dash.includes('<AppointmentsList appointments={appointments} filter={apptFilter} onFilterChange={setApptFilter} onOpen={(id)=>void viewDetail(id)}'), "Dashboard uses AppointmentsList with viewDetail");
    assert(!dash.includes('<button className="tab active">All</button>'), "static tabs removed");
    const listSrc = src("components/AppointmentsList.tsx") + src("components/appointmentFilters.logic.ts");
    assert(!/new Date\(a\.slotDate|toISOString|getUTC/.test(listSrc), "no Date parsing of slotDate / UTC conversion in the list");

    // ═══ C. Session persistence ════════════════════════════════════════════
    console.log("\nC. Token checks");
    assert(typeof tokenExpiry(VALID) === "number", "expiry read from a valid token");
    assert(!isTokenExpired(VALID, NOW_MS), "valid token not expired");
    assert(isTokenExpired(EXPIRED, NOW_MS), "expired token detected");
    assert(isTokenExpired(jwt({ sub: "u1", exp: NOW_MS / 1000 }), NOW_MS), "token expiring exactly now treated as expired");
    assert(isTokenExpired(jwt({ sub: "u1", exp: "soon" }), NOW_MS), "non-numeric exp treated as malformed");
    assert(isTokenExpired("not-a-jwt", NOW_MS) && isTokenExpired("a.%%%.c", NOW_MS) && isTokenExpired(`a.${b64url("[1]")}.c`, NOW_MS), "malformed tokens treated as expired");
    assert(tokenExpiry(jwt({ sub: "x" })) === null && !isTokenExpired(jwt({ sub: "x" }), NOW_MS), "token without exp left to the server to judge");

    console.log("\nC2. Refresh with a valid session");
    const store = fakeStorage({ [TOKEN_KEY]: VALID });
    const init = initialAuth(store, NOW_MS);
    assert(init.status === "restoring" && init.token === VALID, "refresh with a saved token starts 'restoring'");
    assert(routeGate(init.status, null, ["PATIENT"]) === "loading", "protected route shows loading, not login, while restoring");
    assert(routeGate(init.status, null) === "loading", "home route waits while restoring");
    const okApi = fakeApi(async () => ({ data: PATIENT, error: null }));
    const restored = await restoreSession(okApi, init.token!, NOW_MS);
    assert(okApi.calls.length === 1 && okApi.calls[0].url === "/api/users/me" && okApi.calls[0].token === VALID, "token confirmed with GET /api/users/me");
    assert(restored.kind === "authenticated" && restored.kind === "authenticated" && restored.user.id === "u1", "session restored with the server's user");
    assert(routeGate("authenticated", PATIENT, ["PATIENT"]) === "allow", "patient page allowed after restore");
    assert(store.data[TOKEN_KEY] === VALID, "token kept after restore");
    assert(routeGate("authenticated", PATIENT, ["ADMIN"]) === "forbidden", "wrong role is forbidden, not logged out");

    console.log("\nC3. Invalid or expired session");
    const expStore = fakeStorage({ [TOKEN_KEY]: EXPIRED });
    const expInit = initialAuth(expStore, NOW_MS);
    assert(expInit.status === "anonymous" && expInit.token === null && !(TOKEN_KEY in expStore.data), "expired token removed before first render");
    assert(routeGate(expInit.status, null, ["PATIENT"]) === "login", "expired session redirects to login");
    const badStore = fakeStorage({ [TOKEN_KEY]: "garbage" });
    assert(initialAuth(badStore, NOW_MS).status === "anonymous" && !(TOKEN_KEY in badStore.data), "malformed token removed");
    assert(initialAuth(fakeStorage(), NOW_MS).status === "anonymous", "no token: anonymous");
    const r401 = await restoreSession(fakeApi(async () => ({ data: null, error: { code: "UNAUTHORIZED", message: "Authentication required" } })), VALID, NOW_MS);
    assert(r401.kind === "invalid", "server 401 (bad signature / revoked / deactivated) ends the session");
    const r404 = await restoreSession(fakeApi(async () => ({ data: null, error: { code: "NOT_FOUND" } })), VALID, NOW_MS);
    assert(r404.kind === "invalid", "user no longer exists ends the session");
    const expApi = fakeApi(async () => ({ data: PATIENT, error: null }));
    assert((await restoreSession(expApi, EXPIRED, NOW_MS)).kind === "invalid" && expApi.calls.length === 0, "expired token never sent");

    console.log("\nC4. Server unreachable keeps the session");
    assert((await restoreSession(fakeApi(async () => { throw new TypeError("Failed to fetch"); }), VALID, NOW_MS)).kind === "unavailable", "network error: unavailable, not logged out");
    assert((await restoreSession(fakeApi(async () => ({ data: null, error: { code: "INTERNAL_ERROR" } })), VALID, NOW_MS)).kind === "unavailable", "server error: unavailable");
    assert((await restoreSession(fakeApi(async () => ({ data: null, error: { message: "Request failed" } })), VALID, NOW_MS)).kind === "unavailable", "unknown error: unavailable");
    assert((await restoreSession(fakeApi(async () => ({ data: { nope: 1 }, error: null })), VALID, NOW_MS)).kind === "unavailable", "unexpected payload: unavailable");
    assert(routeGate("unavailable", null, ["PATIENT"]) === "unavailable", "route shows the retry screen");
    const unavailableHtml = renderToStaticMarkup(<AuthStatusScreen kind="unavailable" onRetry={() => {}} onSignOut={() => {}} />);
    assert(unavailableHtml.includes("Try again") && unavailableHtml.includes("Sign out") && unavailableHtml.includes('data-testid="auth-unavailable"'), "retry screen offers Try again and Sign out");
    const loadingHtml = renderToStaticMarkup(<AuthStatusScreen kind="loading" />);
    assert(loadingHtml.includes('data-testid="auth-loading"') && loadingHtml.includes('role="status"') && !loadingHtml.includes("Sign in"), "loading screen (no login form flash)");

    console.log("\nC5. Login, logout and redirects");
    const s2 = fakeStorage();
    saveSession(s2, VALID);
    assert(s2.data[TOKEN_KEY] === VALID, "login saves the token");
    clearSession(s2);
    assert(!(TOKEN_KEY in s2.data), "logout clears the token");
    assert(initialAuth(s2, NOW_MS).status === "anonymous", "after logout a refresh stays signed out");
    assert(routeGate("anonymous", null, ["PATIENT"]) === "login", "signed out: redirect to login");
    assert(homePath(PATIENT) === "/patient" && homePath({ ...PATIENT, role: "DOCTOR" }) === "/doctor" && homePath({ ...PATIENT, role: "ADMIN" }) === "/admin" && homePath(null) === "/login", "portal per role");
    assert(postLoginPath("/patient", PATIENT) === "/patient" && postLoginPath("/patient/x", PATIENT) === "/patient/x", "returns to the page the user came from");
    assert(postLoginPath("/admin", PATIENT) === "/patient", "never returns into another role's portal");
    assert(postLoginPath("https://evil.example/patient", PATIENT) === "/patient" && postLoginPath("//evil.example", PATIENT) === "/patient" && postLoginPath(undefined, PATIENT) === "/patient", "external or missing 'from' ignored");

    console.log("\nC6. Wiring");
    const main = src("main.tsx");
    const ctx = src("context/AuthContext.tsx");
    const login = src("pages/Login.tsx");
    const protectedFn = main.match(/function ProtectedRoute[\s\S]*?\n}\n/)?.[0] ?? "";
    assert(protectedFn.includes("routeGate(status, user, roles)"), "ProtectedRoute uses routeGate with the auth status");
    assert(protectedFn.indexOf('kind="loading"') > -1 && protectedFn.indexOf('kind="loading"') < protectedFn.indexOf('to="/login"'), "loading screen handled before the login redirect");
    assert(!/if \(!user\) return <Navigate to="\/login"/.test(main), "no redirect on a missing user alone");
    assert(protectedFn.includes("state={{ from: location.pathname }}"), "login redirect remembers the page");
    const homeFn = main.match(/function Home[\s\S]*?\n}\n/)?.[0] ?? "";
    assert(homeFn.includes('kind="loading"'), "Home waits while restoring");
    assert(ctx.includes("useState(() => initialAuth(storage(), Date.now()))"), "auth state initialised from storage before first render");
    assert(ctx.includes('else if (result.kind === "invalid") logout();') && ctx.includes('else setStatus("unavailable")'), "only an invalid session logs out");
    assert(/const logout = useCallback\(\(\) => \{\s*clearSession\(storage\(\)\);[\s\S]*?setUser\(null\);[\s\S]*?setStatus\("anonymous"\);/.test(ctx), "logout clears storage, user and status");
    assert(login.includes('if (status === "restoring") return <AuthStatusScreen kind="loading" />;'), "login page waits while restoring");
    assert(login.includes('status === "authenticated" && user') && login.includes("postLoginPath("), "signed-in user on /login is sent to the portal");
    assert(login.includes("setError(err.message)"), "login errors still shown");
    const apiSrc = src("api.ts");
    assert(apiSrc.includes("Authorization = `Bearer ${token}`"), "token still sent as a Bearer header (server validates)");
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
