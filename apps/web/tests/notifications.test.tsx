/**
 * Notifications UI tests: parsing, paging, mark-as-read, unread badge, shared
 * refresh signal, rendered states and dashboard integration.
 *
 * Run: pnpm --filter @healthcare/web test:notifications
 * (the web package has no test runner; this reuses the API package's tsx, like the other UI tests)
 *
 * Uses a fake API client and synthetic data: nothing is marked read anywhere.
 */

import React from "react"; // tests/ is outside the tsconfig include, so tsx uses the classic JSX transform here
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import NotificationsView, { UnreadBadgeView, type NotificationsViewState } from "../src/components/NotificationsView";
import {
  PAGE_SIZE,
  UNREAD_COUNT_URL,
  badgeLabel,
  createKeyedGuard,
  createUnreadEvents,
  deliveryNote,
  displayTitle,
  formatDate,
  isUnread,
  listUrl,
  loadPage,
  loadUnreadCount,
  markRead,
  mergePage,
  notificationContent,
  parseNotification,
  readUrl,
  replaceItem,
  typeLabel,
  type ApiResult,
  type AppNotification,
  type NotificationsApi,
} from "../src/components/notifications.logic";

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

const TZ = "Asia/Kolkata";
const ok = (data: unknown): ApiResult => ({ data, error: null });
const err = (code: string, message: string): ApiResult => ({ data: null, error: { code, message } });

const note = (i: number, over: Partial<AppNotification> = {}): AppNotification => ({
  id: `n-${i}`,
  type: "BOOKING_CONFIRMATION",
  subject: `Subject ${i}`,
  body: `Body ${i}`,
  status: "SENT",
  createdAt: new Date(Date.UTC(2026, 11, 2, 2, 30) - i * 60_000).toISOString(),
  readAt: null,
  ...over,
});
const page = (from: number, count: number) => Array.from({ length: count }, (_, k) => note(from + k));

type Call = { method: "GET" | "PATCH"; url: string };
function fakeApi(handler: (c: Call) => ApiResult | Promise<ApiResult>) {
  const calls: Call[] = [];
  const api: NotificationsApi = {
    get: async (url) => { const c: Call = { method: "GET", url }; calls.push(c); return handler(c); },
    patch: async (url) => { const c: Call = { method: "PATCH", url }; calls.push(c); return handler(c); },
  };
  return { api, calls };
}
const throwing: NotificationsApi = {
  get: async () => { throw new Error("boom internal db detail"); },
  patch: async () => { throw new Error("boom internal db detail"); },
};

function render(state: Partial<NotificationsViewState>) {
  const full: NotificationsViewState = { phase: "loaded", items: [], hasMore: false, loadingMore: false, pending: [], notice: null, ...state };
  return renderToStaticMarkup(<NotificationsView state={full} onMarkRead={() => {}} onLoadMore={() => {}} onRetry={() => {}} timeZone={TZ} />);
}
const itemOf = (html: string, id: string) => {
  const start = html.indexOf(`data-notification="${id}"`);
  if (start < 0) return "";
  const next = html.indexOf("data-notification=", start + 10);
  return html.slice(start, next < 0 ? undefined : next);
};

function testParsing() {
  console.log("\n🧪 A. PARSING, TYPES AND DATES");
  const full = parseNotification({ id: "n-1", type: "CANCELLATION", subject: "S", body: "B", status: "FAILED", createdAt: "2026-12-02T02:30:00.000Z", readAt: null, referenceId: "r", referenceType: "appointment", userId: "u-1", attempts: 3, errorMessage: "smtp secret", sentAt: "x" })!;
  assert(Object.keys(full).sort().join() === "body,createdAt,id,readAt,status,subject,type", "1. Only documented fields are kept (no userId, attempts, errorMessage, sentAt)");
  assert(parseNotification({ id: "x" }) === null && parseNotification(null) === null && parseNotification({ id: "x", createdAt: "not a date" }) === null, "2. Malformed notifications are rejected");
  assert(parseNotification({ id: "x", createdAt: "2026-12-02T00:00:00Z", readAt: "garbage" })!.readAt === null, "3. An unparseable readAt counts as unread");
  assert(isUnread(note(1)) && !isUnread(note(1, { readAt: "2026-12-02T03:00:00.000Z" })), "4. readAt null is unread; a read time is read");
  assert(isUnread(note(1, { status: "SENT" })) && !isUnread(note(2, { status: "PENDING", readAt: "2026-12-02T03:00:00.000Z" })), "5. Email delivery status never decides read state");
  assert(typeLabel("BOOKING_CONFIRMATION") === "Booking confirmed" && typeLabel("CANCELLATION") === "Appointment cancelled" && typeLabel("APPOINTMENT_RESCHEDULED") === "Appointment rescheduled", "6. Appointment types have friendly labels");
  assert(typeLabel("MEDICATION_REMINDER") === "Medication reminder" && typeLabel("APPOINTMENT_REMINDER") === "Appointment reminder" && typeLabel("DOCTOR_LEAVE") === "Doctor unavailable", "7. Reminder and leave types have friendly labels");
  assert(typeLabel("NEW_THING") === "New thing" && typeLabel("") === "Notification", "8. Unknown types degrade gracefully");
  assert(formatDate("2026-12-02T02:30:00.000Z", TZ) === "2 Dec 2026, 08:00", "9. Dates are formatted in the given time zone (08:00 IST)");
  assert(formatDate("2026-12-02T02:30:00.000Z", "UTC") === "2 Dec 2026, 02:30", "10. The same instant formats differently per time zone");
  assert(formatDate("nope") === "", "11. An invalid date formats as empty");
  assert(deliveryNote(note(1, { status: "FAILED" })) === "Email not delivered" && deliveryNote(note(1, { status: "SENT" })) === null && deliveryNote(note(1, { status: "PENDING" })) === null, "12. Only a failed email gets a neutral delivery note");
}

async function testPaging() {
  console.log("\n🧪 B. PAGING AND DUPLICATES");
  assert(PAGE_SIZE === 20 && listUrl(0) === "/api/notifications?limit=20&offset=0" && listUrl(40) === "/api/notifications?limit=20&offset=40", "1. Pages of 20 with an offset");
  const f1 = fakeApi(() => ok(page(1, 20)));
  const p1 = await loadPage(f1.api, "t", 0);
  assert(p1.ok && p1.items.length === 20 && p1.received === 20 && p1.hasMore && f1.calls[0].url === listUrl(0), "2. A full first page means there may be more");
  const short = await loadPage(fakeApi(() => ok(page(1, 7))).api, "t", 0);
  assert(short.ok && !short.hasMore && short.items.length === 7, "3. A short page means there is no more");
  const none = await loadPage(fakeApi(() => ok([])).api, "t", 0);
  assert(none.ok && none.items.length === 0 && !none.hasMore, "4. An empty first page");
  const withJunk = await loadPage(fakeApi(() => ok([...page(1, 19), { bogus: true }])).api, "t", 0);
  assert(withJunk.ok && withJunk.items.length === 19 && withJunk.received === 20 && withJunk.hasMore, "5. A malformed row is dropped but still counts toward the offset");

  // Simulate the panel: first page, then "load more" with an offset of rows received
  let offset = 0;
  const server = page(1, 45);
  const pagedApi = fakeApi((c) => { const o = Number(new URL(`http://x${c.url}`).searchParams.get("offset")); return ok(server.slice(o, o + 20)); });
  let items: AppNotification[] = [];
  let more = true;
  while (more) {
    const r = await loadPage(pagedApi.api, "t", offset);
    if (!r.ok) break;
    offset += r.received;
    items = mergePage(items, r.items);
    more = r.hasMore;
  }
  assert(items.length === 45 && new Set(items.map((n) => n.id)).size === 45 && pagedApi.calls.length === 3, "6. Load more appends pages until a short page (45 items in 3 requests)");
  assert(pagedApi.calls.map((c) => c.url).join() === [listUrl(0), listUrl(20), listUrl(40)].join(), "7. Offsets advance by the rows received");
  assert(items[0].id === "n-1" && items[44].id === "n-45", "8. Order is preserved (newest first)");

  const shifted = mergePage(page(1, 20), [note(19), note(20), note(21)]);
  assert(shifted.length === 21 && shifted.filter((n) => n.id === "n-20").length === 1, "9. Items repeated across pages (offset shift) are not duplicated");
  assert(mergePage([], [note(1), note(1), note(2)]).length === 2, "10. Duplicates inside one page are removed too");
  const readCopy = mergePage([note(1, { readAt: "2026-12-02T03:00:00.000Z" })], [note(1)]);
  assert(readCopy.length === 1 && readCopy[0].readAt !== null, "11. A later page never overwrites an item already shown (local read state is kept)");

  const apiErr = await loadPage(fakeApi(() => err("VALIDATION_ERROR", "Invalid query parameters")).api, "t", 0);
  assert(!apiErr.ok && apiErr.message === "Invalid query parameters", "12. An API error is reported");
  const net = await loadPage(throwing, "t", 0);
  assert(!net.ok && !net.message.includes("boom"), "13. A network failure is generic");
  assert(!(await loadPage(fakeApi(() => ok({ items: [] })).api, "t", 0)).ok, "14. A non-array response is an error");
}

async function testMarkRead() {
  console.log("\n🧪 C. MARK AS READ");
  const readAt = "2026-12-02T03:00:00.000Z";
  const f1 = fakeApi(() => ok({ ...note(1), readAt }));
  const r1 = await markRead(f1.api, "t", "n-1");
  assert(r1.ok && r1.notification.readAt === readAt && f1.calls[0].method === "PATCH" && f1.calls[0].url === "/api/notifications/n-1/read", "1. Marks read with PATCH /api/notifications/:id/read and returns the read time");
  assert(readUrl("a/b") === "/api/notifications/a%2Fb/read", "2. The id is URL-encoded");
  const items = [note(1), note(2)];
  const after = r1.ok ? replaceItem(items, r1.notification) : items;
  assert(!isUnread(after[0]) && isUnread(after[1]), "3. Only the marked item changes locally");

  const notFound = await markRead(fakeApi(() => err("NOT_FOUND", "Notification not found")).api, "t", "n-9");
  assert(!notFound.ok && notFound.code === "NOT_FOUND" && /no longer available/.test(notFound.message), "4. A 404 is reported and the item is not marked read");
  const server = await markRead(fakeApi(() => err("INTERNAL_ERROR", "Failed to mark notification as read")).api, "t", "n-1");
  assert(!server.ok && server.message.includes("Failed to mark"), "5. A server error is reported");
  const net = await markRead(throwing, "t", "n-1");
  assert(!net.ok && !net.message.includes("boom"), "6. A network failure is generic");
  assert(!(await markRead(fakeApi(() => ok({ ...note(1), readAt: null })).api, "t", "n-1")).ok, "7. A response that is still unread is not treated as success");
  assert(!(await markRead(fakeApi(() => ok({ ...note(2), readAt })).api, "t", "n-1")).ok, "8. A response for a different id is not treated as success");
  assert(!(await markRead(fakeApi(() => ok(null)).api, "t", "n-1")).ok, "9. An empty response is not treated as success");

  // Duplicate clicks: one request per id while it is in flight, other ids are independent
  const guard = createKeyedGuard();
  const slow = fakeApi(async () => { await new Promise((r) => setTimeout(r, 15)); return ok({ ...note(1), readAt }); });
  await Promise.all([
    guard.run("n-1", () => markRead(slow.api, "t", "n-1")),
    guard.run("n-1", () => markRead(slow.api, "t", "n-1")),
    guard.run("n-1", () => markRead(slow.api, "t", "n-1")),
    guard.run("n-2", () => markRead(slow.api, "t", "n-1")),
  ]);
  assert(slow.calls.length === 2, "10. Triple-clicking one notification sends one request; another notification is not blocked");
  assert(!guard.has("n-1") && (await guard.run("n-1", async () => "again")) === "again", "11. The guard is released afterwards");
  await guard.run("n-3", async () => { throw new Error("x"); }).catch(() => {});
  assert(!guard.has("n-3"), "12. The guard is released after a failure");
}

async function testBadge() {
  console.log("\n🧪 D. UNREAD BADGE");
  assert(badgeLabel(0) === null && badgeLabel(-3) === null && badgeLabel(NaN) === null, "1. Zero (or invalid) hides the badge");
  assert(badgeLabel(1) === "1" && badgeLabel(7) === "7" && badgeLabel(99) === "99", "2. Exact counts from 1 to 99");
  assert(badgeLabel(100) === "99+" && badgeLabel(5000) === "99+", "3. Above 99 shows 99+");
  assert(renderToStaticMarkup(<UnreadBadgeView count={0} />) === "", "4. The badge renders nothing at 0");
  const one = renderToStaticMarkup(<UnreadBadgeView count={1} />);
  assert(one.includes(">1<") && one.includes('aria-label="1 unread notifications"'), "5. The badge shows 1 with an accessible label");
  assert(renderToStaticMarkup(<UnreadBadgeView count={42} />).includes(">42<"), "6. A regular count is shown");
  assert(renderToStaticMarkup(<UnreadBadgeView count={150} />).includes(">99+<"), "7. A large count shows 99+");

  const f = fakeApi(() => ok({ count: 4 }));
  const c = await loadUnreadCount(f.api, "t");
  assert(c.ok && c.count === 4 && f.calls[0].url === UNREAD_COUNT_URL && UNREAD_COUNT_URL === "/api/notifications/unread-count", "8. The count comes from GET /api/notifications/unread-count");
  assert(!(await loadUnreadCount(fakeApi(() => err("UNAUTHORIZED", "x")).api, "t")).ok, "9. An API error yields no count (the last known count is kept)");
  assert(!(await loadUnreadCount(fakeApi(() => ok({ count: "4" })).api, "t")).ok && !(await loadUnreadCount(fakeApi(() => ok({ count: -1 })).api, "t")).ok, "10. A malformed count is rejected");
  assert(!(await loadUnreadCount(throwing, "t")).ok, "11. A network failure yields no count");

  const events = createUnreadEvents();
  let refreshes = 0;
  const off = events.subscribe(() => { refreshes++; });
  events.subscribe(() => { throw new Error("bad subscriber"); });
  events.emit();
  events.emit();
  assert(refreshes === 2, "12. Each emit triggers a badge refresh (and a failing subscriber does not stop it)");
  off();
  events.emit();
  assert(refreshes === 2 && events.size() === 1, "13. Unsubscribing stops refreshes");
}

function testRendering() {
  console.log("\n🧪 E. RENDERED STATES");
  const loading = render({ phase: "loading" });
  assert(loading.includes("Loading notifications") && !loading.includes("data-notification"), "1. Loading state");
  const error = render({ phase: "error", notice: { type: "error", text: "Could not reach the server. Please try again." } });
  assert(error.includes("alert-error") && error.includes("Could not reach the server") && /<button[^>]*>Try again<\/button>/.test(error), "2. Error state with a retry button");
  assert(render({ phase: "error" }).includes("Could not load notifications"), "3. The error state has a fallback message");
  const empty = render({ items: [] });
  assert(empty.includes("No notifications") && !empty.includes("data-notification"), "4. Empty state");

  const items = [note(1), note(2, { readAt: "2026-12-02T03:00:00.000Z", type: "MEDICATION_REMINDER", subject: "CareSync — Medication Reminder", body: "You have a medication reminder due now.", status: "FAILED" })];
  const html = render({ items });
  const unread = itemOf(html, "n-1");
  const read = itemOf(html, "n-2");
  assert(unread.includes('data-unread="true"') && read.includes('data-unread="false"'), "5. Read and unread items are marked distinctly");
  assert(unread.includes(">New<") && !read.includes(">New<"), "6. Only unread items show the New indicator");
  assert(unread.includes("border-left:3px solid var(--accent)") && read.includes("border-left:3px solid transparent"), "7. Unread items have an accent border; read items do not");
  assert(unread.includes("font-weight:600") && read.includes("font-weight:500"), "8. Unread subjects are bold; read ones are not");
  assert(unread.includes(">Mark as read<") && !read.includes("Mark as read"), "9. Only unread items have a Mark as read control");
  // Redesign: the whole card is no longer a button (that nested the controls inside a button).
  // Each item has a native expand/collapse button instead; opening an unread item marks it read.
  assert(/<button[^>]*aria-expanded="false"[^>]*aria-controls="notif-details-n-1"/.test(unread) && /<button[^>]*aria-expanded="false"[^>]*aria-controls="notif-details-n-2"/.test(read) && !html.includes('role="button"'), "10. Every item has an accessible expand/collapse button and no nested interactive card");
  assert(/id="notif-details-n-1" hidden=""/.test(unread), "10b. Details are collapsed by default");
  assert(unread.includes("Subject 1") && unread.includes("Body 1") && unread.includes("Booking confirmed") && unread.includes("2 Dec 2026, 07:59"), "11. Subject, full body, type and date are shown");
  assert(read.includes("Medication reminder") && read.includes("Email not delivered"), "12. A failed email shows the neutral delivery note");
  const text = html.replace(/<[^>]+>/g, " ").toLowerCase();
  assert(!/\b(taken|took|adherence)\b/.test(text) && !html.includes(">FAILED<") && !html.includes(">SENT<"), "13. No dose-taken wording and no raw delivery status badges");
  const long = "x".repeat(500);
  assert(render({ items: [note(3, { body: long })] }).includes(long), "14. The full body is shown (not truncated)");
  assert(render({ items: [note(4, { body: "<img src=x onerror=alert(1)>" })] }).includes("&lt;img"), "15. Notification text is escaped");

  const pendingHtml = render({ items, pending: ["n-1"] });
  assert(/<button[^>]*disabled=""[^>]*>Marking…<\/button>/.test(itemOf(pendingHtml, "n-1")), "16. A notification being marked shows a disabled Marking… control");
  const notice = render({ items, notice: { type: "error", text: "This notification is no longer available." } });
  assert(notice.includes("alert-error") && notice.includes("no longer available") && itemOf(notice, "n-1").includes('data-unread="true"'), "17. A mark-read failure shows an error and the item stays unread");

  const more = render({ items, hasMore: true });
  assert(/<button[^>]*>Load more<\/button>/.test(more), "18. Load more appears when a full page was returned");
  assert(!render({ items, hasMore: false }).includes("Load more"), "19. No Load more after a short page");
  assert(/<button[^>]*disabled=""[^>]*>Loading…<\/button>/.test(render({ items, hasMore: true, loadingMore: true })), "20. Load more is disabled while loading");
  assert(render({ items }).includes("1 unread shown") && render({ items: [items[1]] }).includes("All shown notifications are read"), "21. A summary of unread items on screen (no invented total)");

  // Email-style bodies are shown as a notification, not as the raw email.
  const ID = "3f1c2b9e-1111-4222-8333-944455556666";
  const email = [
    "Hello Pat Patient,", "", "Your appointment with Dr. Sarah Smith has been confirmed.", "",
    "Date: Monday, 7 December 2026", "Time: 09:00 to 09:30 (Asia/Kolkata, clinic local time)", "Doctor: Dr. Sarah Smith",
    `Reference: ${ID}`, "", "View your appointments in CareSync: http://localhost:5173", "", "--",
    "This is an automated message from CareSync. Please do not reply to this email.",
  ].join("\n");
  const content = notificationContent(email);
  assert(content.summary === "Your appointment with Dr. Sarah Smith has been confirmed.", "22. The preview is the first meaningful sentence");
  const flat = JSON.stringify(content.blocks);
  assert(!flat.includes(ID) && !flat.includes("localhost") && !flat.includes("Hello Pat") && !flat.includes("automated message"), "23. Greeting, reference id, app link and signature are left out");
  assert(content.blocks.some((b) => b.kind === "field" && b.label === "Doctor" && b.value === "Dr. Sarah Smith") && flat.includes("09:00 to 09:30") && flat.includes("Monday, 7 December 2026"), "24. Doctor, date and time are kept");
  const moved = notificationContent(["Hello,", "Your appointment has moved to a new time.", "Previous appointment:", "  Date: Monday, 7 December 2026", "  Time: 09:00 to 09:30", "New appointment:", "  Date: Tuesday, 8 December 2026", "  Time: 10:00 to 10:30"].join("\n"));
  assert(moved.blocks.filter((b) => b.kind === "heading").length === 2 && moved.blocks.filter((b) => b.kind === "field").length === 4, "25. Rescheduled previous and new times stay grouped");
  assert(notificationContent("You have a medication reminder due now.").summary === "You have a medication reminder due now.", "26. Plain bodies are shown as they are");
  assert(displayTitle("CareSync — Medication Reminder") === "Medication Reminder" && displayTitle("Appointment confirmed: Mon 7 Dec 2026, 09:00") === "Appointment confirmed: Mon 7 Dec 2026, 09:00", "27. Titles drop only the product prefix");
  const rich = itemOf(render({ items: [note(9, { body: email })] }), "n-9");
  assert(rich.includes('class="notif-preview">Your appointment with Dr. Sarah Smith has been confirmed.</p>') && !rich.includes(ID) && !rich.includes("localhost") && rich.includes("<dt>Doctor</dt><dd>Dr. Sarah Smith</dd>"), "28. The card shows the preview and structured details without raw email noise");
}

function testIntegration() {
  console.log("\n🧪 F. PATIENT AND DOCTOR INTEGRATION");
  const web = join(dirname(fileURLToPath(import.meta.url)), "..");
  const patient = readFileSync(join(web, "src", "pages", "patient", "Dashboard.tsx"), "utf8");
  const doctor = readFileSync(join(web, "src", "pages", "doctor", "Dashboard.tsx"), "utf8");
  const panel = readFileSync(join(web, "src", "components", "NotificationsPanel.tsx"), "utf8");
  const badge = readFileSync(join(web, "src", "components", "UnreadBadge.tsx"), "utf8");

  assert(patient.includes("<NotificationsPanel/>") && !patient.includes('api.get("/api/notifications"'), "1. The patient page uses the shared panel instead of its own list");
  assert(/setView\("notifications"\)\}><Bell size=\{14\}\/><UnreadBadge\/><\/button>/.test(patient), "2. The patient header bell opens Notifications and shows the unread badge");
  assert(patient.includes('{id:"notifications",icon:Bell,label:"Notifications"}'), "3. The patient Notifications navigation is preserved");
  assert(/refreshAfterChange=async\(id:string\)=>\{ unreadEvents\.emit\(\);/.test(patient), "4. After cancelling or rescheduling, the patient unread count is refreshed");

  // The view union now also lists the Patients / Visit Notes / Prescriptions sections.
  assert(/type View = [^;]*"notifications"/.test(doctor) && doctor.includes("useState<View>"), "5. The doctor dashboard has a notifications view");
  assert(/sidebar-link \$\{view==="notifications"\?"active":""\}`\} onClick=\{\(\)=>\{setView\("notifications"\)/.test(doctor), "6. The doctor sidebar has a Notifications item");
  assert(doctor.includes("<Bell size={14}/><UnreadBadge/>") && doctor.includes('className="topbar-right"'), "7. The doctor header has a bell with the unread badge");
  assert(doctor.includes('{view==="notifications"&&(<>') && doctor.includes("<NotificationsPanel/>"), "8. The doctor notifications view renders the shared panel");
  assert(doctor.includes('setView("schedule");setSelected(null);') && doctor.includes("selectAppt") && doctor.includes("<CalendarConnection />"), "9. Existing doctor schedule navigation and appointment handling are kept");

  assert(/useEffect\(\(\) => \{\s*void loadFirst\(\);\s*unreadEvents\.emit\(\);/.test(panel), "10. Opening Notifications loads the latest page and refreshes the badge");
  assert(/if \(result\.ok\) unreadEvents\.emit\(\);/.test(panel), "11. The badge refreshes only after a successful mark-as-read");
  assert(badge.includes("unreadEvents.subscribe") && badge.includes('"visibilitychange"'), "12. The badge refreshes on the shared signal and when the tab becomes visible");
  assert(!/setInterval|setTimeout/.test(badge + panel), "13. No timer polling in the badge or panel");
  assert(!/read-all|readAll|markAll/i.test(panel + readFileSync(join(web, "src", "components", "notifications.logic.ts"), "utf8")), "14. No mark-all-as-read is implemented");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Notifications UI Tests");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    testParsing();
    await testPaging();
    await testMarkRead();
    await testBadge();
    testRendering();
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
