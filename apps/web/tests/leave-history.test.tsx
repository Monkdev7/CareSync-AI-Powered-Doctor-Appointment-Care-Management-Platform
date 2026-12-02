/**
 * Admin doctor leave history tests: loading per doctor, switching doctors,
 * empty / loading / error / retry states, refresh after creation, and date and
 * status presentation.
 *
 * Run: pnpm --filter @healthcare/web test:leave-history
 * (the web package has no test runner; this reuses the API package's tsx, like the other UI tests)
 *
 * Uses a fake API client and synthetic data: no leave is created anywhere.
 */

import React from "react"; // tests/ is outside the tsconfig include, so tsx uses the classic JSX transform here
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import LeaveHistoryView, { type LeaveHistoryViewState } from "../src/components/LeaveHistoryView";
import {
  createLatestOnly,
  formatCreated,
  formatDay,
  leaveDays,
  leaveStatus,
  leaveUrl,
  loadLeaves,
  parseLeave,
  sortNewestFirst,
  type ApiResult,
  type LeaveApi,
  type LeaveRecord,
} from "../src/components/leaveHistory.logic";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}

const TODAY = "2026-12-10";
const ok = (data: unknown): ApiResult => ({ data, error: null });
const row = (id: string, start: string, end: string, reason: string | null = "Conference", createdAt = "2026-12-01T09:00:00.000Z") => ({
  id, doctorProfileId: "doc-a", startDate: `${start}T00:00:00.000Z`, endDate: `${end}T00:00:00.000Z`, reason, createdBy: "admin-user-id", createdAt,
});
const DOC_A = [row("l-past", "2026-11-01", "2026-11-03", "Holiday"), row("l-now", "2026-12-09", "2026-12-11", "Conference"), row("l-next", "2026-12-24", "2026-12-24", null)];
const DOC_B = [row("b-1", "2027-01-05", "2027-01-09", "Training")];

function fakeApi(handler: (url: string) => ApiResult | Promise<ApiResult>) {
  const calls: string[] = [];
  const api: LeaveApi = { get: async (url) => { calls.push(url); return handler(url); } };
  return { api, calls };
}
const byDoctor = (url: string) => ok(url.includes("doc-a") ? DOC_A : url.includes("doc-b") ? DOC_B : []);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function render(over: Partial<LeaveHistoryViewState>) {
  const base: LeaveHistoryViewState = { doctorName: "Dr. Dana Doc", phase: "loaded", leaves: [], error: null, today: TODAY };
  return renderToStaticMarkup(<LeaveHistoryView state={{ ...base, ...over }} onRetry={() => {}} timeZone="Asia/Kolkata" />);
}
const itemOf = (html: string, id: string) => {
  const start = html.indexOf(`data-leave="${id}"`);
  if (start < 0) return "";
  const next = html.indexOf("data-leave=", start + 5);
  return html.slice(start, next < 0 ? undefined : next);
};

async function testLoading() {
  console.log("\n🧪 A. LOADING A DOCTOR'S LEAVE");
  const f = fakeApi(byDoctor);
  const r = await loadLeaves(f.api, "t", "doc-a");
  assert(f.calls.length === 1 && f.calls[0] === "/api/doctors/doc-a/leave" && leaveUrl("a/b") === "/api/doctors/a%2Fb/leave", "1. Loads GET /api/doctors/:doctorId/leave for the selected doctor");
  assert(r.ok && r.leaves.length === 3, "2. All of the doctor's leave records are returned");
  assert(r.ok && r.leaves.map((l) => l.id).join() === "l-next,l-now,l-past", "3. Records are shown newest first");
  const unordered = await loadLeaves(fakeApi(() => ok([DOC_A[0], DOC_A[2], DOC_A[1]])).api, "t", "doc-a");
  assert(unordered.ok && unordered.leaves.map((l) => l.id).join() === "l-next,l-now,l-past", "4. Newest-first ordering does not depend on the API order");
  const tie = sortNewestFirst([parseLeave(row("x1", "2026-12-24", "2026-12-24", "a", "2026-12-01T09:00:00Z"))!, parseLeave(row("x2", "2026-12-24", "2026-12-24", "b", "2026-12-05T09:00:00Z"))!]);
  assert(tie[0].id === "x2", "5. Same dates: the most recently created comes first");
  const parsed = parseLeave(DOC_A[1])!;
  assert(parsed.startDate === "2026-12-09" && parsed.endDate === "2026-12-11" && parsed.reason === "Conference", "6. Dates are plain calendar dates and the reason is kept");
  assert(!JSON.stringify(parsed).includes("admin-user-id") && !("doctorProfileId" in parsed), "7. Internal ids (creator, doctor profile) are not kept");
  assert(parseLeave({ id: "x", startDate: "not a date", endDate: "2026-12-01" }) === null && parseLeave(null) === null, "8. Malformed records are dropped");
  assert(parseLeave(row("e", "2026-12-01", "2026-12-01", "   "))!.reason === null, "9. A blank reason counts as none");

  const none = await loadLeaves(fakeApi(byDoctor).api, "t", "doc-empty");
  assert(none.ok && none.leaves.length === 0, "10. A doctor without leave gives an empty list");
  const apiErr = await loadLeaves(fakeApi(() => ({ data: null, error: { code: "UNAUTHORIZED", message: "Authentication required" } })).api, "t", "doc-a");
  assert(!apiErr.ok && apiErr.message === "Authentication required", "11. An API error is reported");
  const net = await loadLeaves({ get: async () => { throw new Error("boom internal"); } }, "t", "doc-a");
  assert(!net.ok && !net.message.includes("boom"), "12. A network failure is generic");
  assert(!(await loadLeaves(fakeApi(() => ok({ leaves: [] })).api, "t", "doc-a")).ok, "13. A non-array response is an error");
}

async function testSwitchingAndRetry() {
  console.log("\n🧪 B. SWITCHING DOCTORS, RETRY AND REFRESH");
  // Doctor A answers slowly, doctor B quickly: the admin switched to B, so A's late answer is ignored
  const latest = createLatestOnly();
  const slowApi = fakeApi(async (url) => { await sleep(url.includes("doc-a") ? 30 : 5); return byDoctor(url); });
  let shown: LeaveRecord[] = [];
  const pa = latest.run(() => loadLeaves(slowApi.api, "t", "doc-a"), (r) => { if (r.ok) shown = r.leaves; });
  const pb = latest.run(() => loadLeaves(slowApi.api, "t", "doc-b"), (r) => { if (r.ok) shown = r.leaves; });
  const [appliedA, appliedB] = await Promise.all([pa, pb]);
  assert(!appliedA && appliedB && shown.map((l) => l.id).join() === "b-1", "1. After switching doctors, only the current doctor's records are shown");
  let afterCancel = false;
  const pc = latest.run(() => loadLeaves(slowApi.api, "t", "doc-a"), () => { afterCancel = true; });
  latest.cancel();
  await pc;
  assert(!afterCancel, "2. Clearing the selection ignores a pending response");

  let attempt = 0;
  const flaky = fakeApi(() => (++attempt === 1 ? { data: null, error: { code: "INTERNAL_ERROR", message: "Failed" } } : ok(DOC_A)));
  const first = await loadLeaves(flaky.api, "t", "doc-a");
  const retry = await loadLeaves(flaky.api, "t", "doc-a");
  assert(!first.ok && retry.ok && retry.leaves.length === 3 && flaky.calls.length === 2, "3. Retry after a failure loads the records");

  // Refresh after creation: the next load includes the new record
  const records = [...DOC_A];
  const live = fakeApi(() => ok(records));
  const before = await loadLeaves(live.api, "t", "doc-a");
  records.push(row("l-new", "2027-02-01", "2027-02-03", "New conference", "2026-12-10T08:00:00.000Z"));
  const after = await loadLeaves(live.api, "t", "doc-a");
  assert(before.ok && after.ok && after.leaves.length === before.leaves.length + 1 && after.leaves[0].id === "l-new", "4. Reloading after creation shows the new leave first");
}

function testPresentation() {
  console.log("\n🧪 C. DATES AND STATUS");
  assert(leaveStatus({ startDate: "2026-11-01", endDate: "2026-11-03" }, TODAY) === "PAST", "1. Leave that ended before today is PAST");
  assert(leaveStatus({ startDate: "2026-12-09", endDate: "2026-12-11" }, TODAY) === "CURRENT", "2. Leave covering today is CURRENT");
  assert(leaveStatus({ startDate: TODAY, endDate: TODAY }, TODAY) === "CURRENT" && leaveStatus({ startDate: "2026-12-01", endDate: TODAY }, TODAY) === "CURRENT", "3. The start and end days are inclusive");
  assert(leaveStatus({ startDate: "2026-12-11", endDate: "2026-12-12" }, TODAY) === "UPCOMING", "4. Leave starting tomorrow is UPCOMING");
  assert(leaveDays({ startDate: "2026-12-09", endDate: "2026-12-11" }) === 3 && leaveDays({ startDate: "2026-12-24", endDate: "2026-12-24" }) === 1, "5. Days are counted inclusively");
  assert(leaveDays({ startDate: "2027-03-27", endDate: "2027-03-29" }) === 3, "6. Day counts are not affected by daylight-saving changes");
  assert(formatDay("2026-12-24") === "24 Dec 2026" && formatDay("bad") === "", "7. Calendar dates are formatted without shifting the day");
  assert(formatCreated("2026-11-30T20:00:00.000Z", "Asia/Kolkata") === "1 Dec 2026" && formatCreated("2026-11-30T20:00:00.000Z", "UTC") === "30 Nov 2026", "8. The creation date uses the given time zone");

  const leaves = [parseLeave(DOC_A[2])!, parseLeave(DOC_A[1])!, parseLeave(DOC_A[0])!];
  const html = render({ leaves });
  assert(html.includes("Leave history: Dr. Dana Doc"), "9. The heading shows which doctor's leave is displayed");
  const now = itemOf(html, "l-now");
  assert(now.includes('data-status="CURRENT"') && now.includes("On leave now") && now.includes("badge-pending"), "10. Current leave has the On leave now badge");
  assert(itemOf(html, "l-next").includes("Upcoming") && itemOf(html, "l-next").includes("badge-confirmed"), "11. Upcoming leave has the Upcoming badge");
  const past = itemOf(html, "l-past");
  assert(past.includes(">Past<") && past.includes("badge-completed") && past.includes("opacity:0.75"), "12. Past leave has the Past badge and is muted");
  assert(now.includes("9 Dec 2026 – 11 Dec 2026") && now.includes("3 days"), "13. A range shows its start and end dates and its length");
  assert(itemOf(html, "l-next").includes("24 Dec 2026") && !itemOf(html, "l-next").includes("–") && /\b1 day(?!s)/.test(itemOf(html, "l-next")), "14. A single day shows one date and '1 day'");
  assert(now.includes("Conference") && itemOf(html, "l-next").includes("No reason given"), "15. The reason is shown, or 'No reason given'");
  assert(now.includes("created 1 Dec 2026"), "16. The creation date is shown");
  assert(html.indexOf('data-leave="l-next"') < html.indexOf('data-leave="l-now"') && html.indexOf('data-leave="l-now"') < html.indexOf('data-leave="l-past"'), "17. Records render newest first");
  assert(html.includes("status is based on 10 Dec 2026"), "18. The date used for the status is stated");
  assert(render({ leaves: [parseLeave(row("z", "2026-12-01", "2026-12-01", "<b>x</b>"))!] }).includes("&lt;b&gt;"), "19. Reason text is escaped");
}

function testStates() {
  console.log("\n🧪 D. EMPTY, LOADING AND ERROR STATES");
  const idle = render({ doctorName: null, phase: "idle" });
  assert(idle.includes("Select a doctor to see their leave periods") && !idle.includes("data-leave"), "1. Before a doctor is chosen, a prompt is shown");
  const loading = render({ phase: "loading" });
  assert(loading.includes("Loading leave records") && !loading.includes("data-leave"), "2. Loading state");
  const empty = render({ phase: "loaded", leaves: [] });
  assert(empty.includes("No leave recorded") && empty.includes("Dr. Dana Doc has no leave periods"), "3. Empty state names the doctor");
  const error = render({ phase: "error", error: "Could not reach the server. Please try again." });
  assert(error.includes("alert-error") && error.includes("Could not reach the server") && /<button[^>]*>Retry<\/button>/.test(error), "4. Error state with a Retry button");
  assert(render({ phase: "error", error: null }).includes("Could not load leave records"), "5. The error state has a fallback message");
  assert(!render({ phase: "error", error: "x" }).includes("No leave recorded"), "6. An error is never shown as an empty history");
}

function testIntegration() {
  console.log("\n🧪 E. ADMIN DASHBOARD INTEGRATION");
  const web = join(dirname(fileURLToPath(import.meta.url)), "..");
  const admin = readFileSync(join(web, "src", "pages", "admin", "Dashboard.tsx"), "utf8");
  const container = readFileSync(join(web, "src", "components", "LeaveHistory.tsx"), "utf8");
  assert(admin.includes("<LeaveHistory doctorId={leaveForm.doctorId}"), "1. The history follows the doctor selected in the leave form");
  assert(/Leave created\. Affected appointments cancelled\."\);setMsgType\("success"\);setLeaveRefresh\(k=>k\+1\);/.test(admin), "2. A successful creation refreshes the history");
  assert(/else\{setMsg\(r\.error\?\.message\|\|"Failed"\);setMsgType\("error"\);\}/.test(admin), "3. A failed creation does not refresh it");
  assert(admin.includes("<form onSubmit={createLeave}>") && admin.includes("required/></div><div className=\"form-group\"><label className=\"form-label\">End date</label>"), "4. The existing leave form and its required fields are kept");
  assert(admin.includes('gridTemplateColumns:"repeat(auto-fit,minmax(320px,1fr))"'), "5. Form and history sit side by side and stack on narrow screens");
  assert(container.includes("[load, refreshKey]") && container.includes("createLatestOnly"), "6. The history reloads on doctor change or refresh, applying only the latest response");
  assert(!/api\.(post|patch|put|delete)\(/.test(container), "7. The history only reads; it never changes leave");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Admin Doctor Leave History Tests");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    await testLoading();
    await testSwitchingAndRetry();
    testPresentation();
    testStates();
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
