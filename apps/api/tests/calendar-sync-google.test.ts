/**
 * Per-user Google Calendar synchronization tests: provider selection, token
 * handling, create/update/delete, retries, races and doctor-leave cleanup.
 * Local test database; a fake fetch plays Google; fake users and tokens only.
 * Run: pnpm --filter @healthcare/api test:calendar-sync-google
 */
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/auth/password.js";
import {
  processPendingCalendarEvents,
  processPendingCalendarUpdates,
  processPendingCalendarDeletions,
} from "../src/calendar/calendar.sync.js";
import {
  createGoogleProviderResolver,
  createStaticProviderResolver,
  createDefaultProviderResolver,
} from "../src/calendar/calendar-provider.factory.js";
import { connectWithAuthorizationCode } from "../src/calendar/calendar-connection.service.js";
import { resetCalendarProvider, deterministicGoogleEventId, type CalendarProvider } from "../src/calendar/calendar.provider.js";
import { calendarBackoffMs } from "../src/calendar/calendar.retry.js";
import { decryptToken } from "../src/calendar/token-encryption.js";
import { GOOGLE_TOKEN_URL, REQUIRED_CALENDAR_SCOPE, type FetchLike } from "../src/calendar/google-oauth.client.js";
import { createLeave } from "../src/leaves/leave.service.js";

const prisma = new PrismaClient();

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.NODE_ENV = "test";
for (const k of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI", "CALENDAR_TOKEN_ENCRYPTION_KEY"]) delete process.env[k];

const OUT = { log: console.log.bind(console), error: console.error.bind(console) };
let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { OUT.log(`  ✅ ${m}`); passed++; } else { OUT.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const P = "m20t_";
const KEY = randomBytes(32);
const CONFIG = {
  clientId: "fake-client-id.apps.googleusercontent.com",
  clientSecret: "GOCSPX-fake-client-secret-value",
  redirectUri: "https://caresync-api.example.test/api/calendar/oauth/callback",
  encryptionKey: KEY,
};
const MIN = 60_000;
const SECRET_RE = /ya29\.|1\/\/|GOCSPX|fake-client-secret|fake-refresh|fake-access/;

// ---- fixtures ----
const users: Record<string, string> = {};
let doctorProfileId = "";
let otherDoctorProfileId = "";
let leaveDoctorProfileId = "";
const SECRET_NAME = "Zorblax Quimby"; // a patient name that must never reach a calendar
const SYMPTOMS = "synthetic chest pain symptoms";

// ---- fake Google (token endpoint + calendar API in one fetch) ----
interface Call { kind: "api" | "token"; method: string; url: string; token: string; body: any; form?: URLSearchParams }
let calls: Call[] = [];
let apiHandler: (c: Call) => Response | Promise<Response> = defaultApi;
const tokenMode = new Map<string, "ok" | "invalid_grant" | "network">(); // by refresh token
let refreshCounter = 0;
const json = (status: number, body: unknown = {}) => (status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
function defaultApi(c: Call): Response {
  if (c.method === "POST") return json(200, { id: c.body.id });
  if (c.method === "PATCH") return json(200, {});
  return json(204);
}
const gfetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url === GOOGLE_TOKEN_URL) {
    const form = new URLSearchParams(String(init?.body ?? ""));
    const call: Call = { kind: "token", method: "POST", url, token: form.get("refresh_token") ?? "", body: null, form };
    calls.push(call);
    const mode = tokenMode.get(call.token) ?? "ok";
    if (mode === "network") throw new Error("offline");
    if (mode === "invalid_grant") return json(400, { error: "invalid_grant" });
    const tag = /^1\/\/(\w+)-refresh/.exec(call.token)?.[1] ?? "x";
    return json(200, { access_token: `ya29.${tag}-refreshed-${++refreshCounter}`, expires_in: 3600, token_type: "Bearer" });
  }
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const call: Call = { kind: "api", method: String(init?.method), url, token: String(headers.Authorization ?? "").replace("Bearer ", ""), body: init?.body ? JSON.parse(String(init.body)) : null };
  calls.push(call);
  return apiHandler(call);
}) as FetchLike;
const apiCalls = () => calls.filter((c) => c.kind === "api");
const tokenCalls = () => calls.filter((c) => c.kind === "token");
const ownerOf = (token: string) => /^ya29\.(\w+)-/.exec(token)?.[1] ?? "?";

const google = () => createGoogleProviderResolver({ config: CONFIG, fetchImpl: gfetch, timeZone: "Asia/Kolkata" });

async function connectUser(tag: string, options: { expiresIn?: number } = {}) {
  const f = (async () => json(200, { access_token: `ya29.${tag}-access`, refresh_token: `1//${tag}-refresh`, expires_in: options.expiresIn ?? 3600, token_type: "Bearer", scope: REQUIRED_CALENDAR_SCOPE })) as FetchLike;
  await connectWithAuthorizationCode(users[tag], "code", "verifier", { config: CONFIG, fetchImpl: f });
}
const resetCalls = () => { calls = []; apiHandler = defaultApi; tokenMode.clear(); };

let dayCounter = 0;
/** A confirmed appointment (patient + doctor) with a calendar event for each side. */
async function mkAppt(patientTag: string, opts: { doctorProfile?: string; doctorTag?: string; date?: Date; start?: string; status?: "CONFIRMED" | "CANCELLED"; state?: "PENDING" | "SYNCED" | "PENDING_UPDATE" | "PENDING_DELETE"; withIds?: boolean } = {}) {
  const date = opts.date ?? new Date(Date.UTC(2099, 0, 1 + ++dayCounter));
  const start = opts.start ?? "09:00";
  const appt = await prisma.appointment.create({
    data: { patientId: users[patientTag], doctorProfileId: opts.doctorProfile ?? doctorProfileId, slotDate: date, slotStartTime: start, slotEndTime: start === "09:00" ? "09:30" : "10:30", status: opts.status ?? "CONFIRMED" },
  });
  await prisma.symptomSubmission.create({ data: { appointmentId: appt.id, patientId: users[patientTag], symptoms: SYMPTOMS } });
  const state = opts.state ?? "PENDING";
  const mkEvent = (userId: string) =>
    prisma.calendarEvent.create({ data: { appointmentId: appt.id, userId, syncStatus: state, googleEventId: opts.withIds || state !== "PENDING" ? `remote-${userId.slice(0, 8)}-${appt.id.slice(0, 6)}` : null } });
  const patientEvent = await mkEvent(users[patientTag]);
  const doctorEvent = await mkEvent(users[opts.doctorTag ?? "D1"]);
  return { appt, patientEvent, doctorEvent, date };
}
const evOf = (id: string) => prisma.calendarEvent.findUniqueOrThrow({ where: { id } });
const scopeOf = (...ids: string[]) => ({ id: { in: ids } });
const errorOf = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return e; } };

async function cleanup() {
  await prisma.notification.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.calendarEvent.deleteMany({ where: { appointment: { OR: [{ patient: { email: { startsWith: P } } }, { doctorProfile: { user: { email: { startsWith: P } } } }] } } });
  await prisma.symptomSubmission.deleteMany({ where: { patient: { email: { startsWith: P } } } });
  await prisma.appointment.deleteMany({ where: { OR: [{ patient: { email: { startsWith: P } } }, { doctorProfile: { user: { email: { startsWith: P } } } }] } });
  await prisma.doctorLeave.deleteMany({ where: { doctorProfile: { user: { email: { startsWith: P } } } } });
  await prisma.calendarConnection.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.doctorProfile.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
  await prisma.specialisation.deleteMany({ where: { name: { startsWith: P } } });
}

async function runTests() {
  console.log("\n🧪 PER-USER PROVIDER SELECTION");
  await connectUser("P1");
  await connectUser("D1");
  const a1 = await mkAppt("P1");           // patient P1 (connected) + doctor D1 (connected)
  const a2 = await mkAppt("P2");           // patient P2 (NOT connected) + doctor D1
  resetCalls();
  const r1 = await processPendingCalendarEvents(scopeOf(a1.patientEvent.id, a1.doctorEvent.id, a2.patientEvent.id, a2.doctorEvent.id), { resolver: google() });
  const created = apiCalls().filter((c) => c.method === "POST");
  assert(r1.synced === 3 && created.length === 3 && r1.processed === 3, "1. One pass served three events for two Google accounts (the unconnected user's event is not even selected)");
  const byEvent = (id: string) => created.find((c) => c.body.id === deterministicGoogleEventId(id));
  assert(ownerOf(byEvent(a1.patientEvent.id)!.token) === "P1", "1b. The patient's event was created with the PATIENT's access token");
  assert(ownerOf(byEvent(a1.doctorEvent.id)!.token) === "D1" && ownerOf(byEvent(a2.doctorEvent.id)!.token) === "D1", "1c. Doctor events were created with the DOCTOR's access token");
  const p1ev = await evOf(a1.patientEvent.id);
  assert(p1ev.syncStatus === "SYNCED" && p1ev.googleEventId === deterministicGoogleEventId(a1.patientEvent.id) && p1ev.retryCount === 0, "1d. SYNCED with the deterministic Google event id");
  const p2ev = await evOf(a2.patientEvent.id);
  assert(p2ev.syncStatus === "PENDING" && p2ev.retryCount === 0 && p2ev.lastSyncAt === null && p2ev.errorMessage === null && p2ev.googleEventId === null, "2. The unconnected user's event stays PENDING: no attempt consumed, no error recorded");
  assert(!apiCalls().some((c) => c.body?.id === deterministicGoogleEventId(a2.patientEvent.id)), "2b. No Google call (and no mock) was made for the unconnected user");
  for (let i = 0; i < 5; i++) await processPendingCalendarEvents(scopeOf(a2.patientEvent.id), { resolver: google(), now: new Date(Date.now() + (i + 1) * 120 * MIN) });
  const p2after = await evOf(a2.patientEvent.id);
  assert(p2after.syncStatus === "PENDING" && p2after.retryCount === 0, "2c. Repeated passes never consume attempts or fail an unconnected user's event");

  await connectUser("P3");
  await prisma.calendarConnection.update({ where: { userId: users.P3 }, data: { isConnected: false, disconnectedReason: "revoked" } });
  const a3 = await mkAppt("P3");
  resetCalls();
  const r3 = await processPendingCalendarEvents(scopeOf(a3.patientEvent.id), { resolver: google() });
  const p3ev = await evOf(a3.patientEvent.id);
  assert(r3.processed === 0 && r3.synced === 0 && apiCalls().length === 0 && p3ev.syncStatus === "PENDING" && p3ev.retryCount === 0, "3. A disconnected user's event stays PENDING without any call or attempt");

  console.log("\n🧪 EVENT CONTENT: TIME ZONE AND PRIVACY");
  const body = byEvent(a1.patientEvent.id)!.body;
  assert(body.start.dateTime === `${a1.date.toISOString().slice(0, 10)}T09:00:00` && body.end.dateTime === `${a1.date.toISOString().slice(0, 10)}T09:30:00`, "4. The appointment's local date and times are sent unchanged");
  assert(body.start.timeZone === "Asia/Kolkata" && body.end.timeZone === "Asia/Kolkata", "4b. Start and end carry the clinic time zone");
  const allBodies = JSON.stringify(apiCalls().map((c) => c.body));
  assert(!allBodies.includes("UTC"), "4c. Nothing is labelled UTC");
  assert(body.summary === "Medical Appointment - Dr. D1" && body.description === "Healthcare appointment", "4d. The generic title and description are used (doctor's surname only)");
  assert(!allBodies.includes(SECRET_NAME) && !allBodies.includes("Zorblax") && !allBodies.includes("chest pain") && !/diagnos|prescri|symptom/i.test(allBodies), "4e. No patient name, symptom, diagnosis or prescription appears in any calendar event");

  console.log("\n🧪 DEFAULT PROVIDER SELECTION WITHOUT GOOGLE CONFIGURATION");
  resetCalendarProvider();
  const mockEv = await mkAppt("P2");
  for (const env of ["test", "development"]) {
    process.env.NODE_ENV = env;
    const fresh = await mkAppt("P2");
    const r = await processPendingCalendarEvents(scopeOf(fresh.patientEvent.id, fresh.doctorEvent.id));
    const rows = [await evOf(fresh.patientEvent.id), await evOf(fresh.doctorEvent.id)];
    assert(r.synced === 2 && rows.every((e) => e.syncStatus === "SYNCED" && e.googleEventId?.startsWith("mock-gcal-event")), `5. NODE_ENV=${env}, Google not configured: the mock provider is used (local development and tests keep working)`);
  }
  process.env.NODE_ENV = "production";
  const warned: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => { warned.push(a.map(String).join(" ")); };
  const rProd = await processPendingCalendarEvents(scopeOf(mockEv.patientEvent.id, mockEv.doctorEvent.id));
  await processPendingCalendarEvents(scopeOf(mockEv.patientEvent.id, mockEv.doctorEvent.id));
  console.warn = origWarn;
  const prodRows = [await evOf(mockEv.patientEvent.id), await evOf(mockEv.doctorEvent.id)];
  assert(rProd.synced === 0 && prodRows.every((e) => e.syncStatus === "PENDING" && e.googleEventId === null && e.retryCount === 0 && e.errorMessage === null), "5b. Production without Google configured: events stay PENDING, never marked synced by a fake provider");
  assert(warned.length === 1 && warned[0].includes("not configured") && !SECRET_RE.test(warned[0]), "5c. One sanitized configuration warning is logged (not on every pass)");
  const delProd = await mkAppt("P2", { state: "PENDING_DELETE" });
  const rDelProd = await processPendingCalendarDeletions(scopeOf(delProd.patientEvent.id));
  assert(rDelProd.deleted === 0 && (await evOf(delProd.patientEvent.id)).syncStatus === "PENDING_DELETE", "5d. Deletions also wait in production without Google");
  process.env.NODE_ENV = "test";
  const injectedResolver = createDefaultProviderResolver();
  assert((await injectedResolver.serviceableUserIds()) === null, "5e. The default resolver serves everyone through the mock in tests");

  console.log("\n🧪 TOKEN HANDLING");
  await connectUser("P4");
  await prisma.calendarConnection.update({ where: { userId: users.P4 }, data: { tokenExpiry: new Date(Date.now() + 30_000) } });
  const t1 = await mkAppt("P4");
  resetCalls();
  await processPendingCalendarEvents(scopeOf(t1.patientEvent.id), { resolver: google() });
  assert(tokenCalls().length === 1 && tokenCalls()[0].token === "1//P4-refresh", "6. A token expiring within 60 seconds is refreshed before the Google call");
  assert(/^ya29\.P4-refreshed-/.test(apiCalls()[0].token), "6b. The event call used the refreshed token");
  const p4row = (await prisma.calendarConnection.findUnique({ where: { userId: users.P4 } }))!;
  assert(decryptToken(p4row.encryptedAccessToken, KEY, `calendar-access-token:${users.P4}`).startsWith("ya29.P4-refreshed-") && p4row.tokenExpiry.getTime() > Date.now() + 50 * MIN, "6c. The refreshed token and new expiry were persisted");
  assert(decryptToken(p4row.encryptedRefreshToken, KEY, `calendar-refresh-token:${users.P4}`) === "1//P4-refresh", "6d. The refresh token was preserved");

  const t2 = await mkAppt("P4");
  resetCalls();
  apiHandler = (c) => (/refreshed/.test(c.token) ? json(200, { id: c.body.id }) : json(401));
  const t2Stored = decryptToken((await prisma.calendarConnection.findUnique({ where: { userId: users.P4 } }))!.encryptedAccessToken, KEY, `calendar-access-token:${users.P4}`);
  await prisma.calendarConnection.update({ where: { userId: users.P4 }, data: { encryptedAccessToken: (await import("../src/calendar/token-encryption.js")).encryptToken("ya29.P4-stale-token", KEY, `calendar-access-token:${users.P4}`) } });
  await processPendingCalendarEvents(scopeOf(t2.patientEvent.id), { resolver: google() });
  assert(apiCalls().length === 2 && apiCalls()[0].token === "ya29.P4-stale-token" && /refreshed/.test(apiCalls()[1].token) && tokenCalls().length === 1, "7. HTTP 401: the token is refreshed and the operation retried exactly once with the new token");
  assert((await evOf(t2.patientEvent.id)).syncStatus === "SYNCED" && t2Stored.length > 0, "7b. The event is then SYNCED");

  const t3 = await mkAppt("P4");
  resetCalls();
  apiHandler = () => json(401);
  await processPendingCalendarEvents(scopeOf(t3.patientEvent.id), { resolver: google() });
  const t3ev = await evOf(t3.patientEvent.id);
  assert(apiCalls().length === 2 && tokenCalls().length === 1, "7c. A persistent 401 does not loop: two API requests and one refresh in total");
  assert(t3ev.syncStatus === "PENDING" && t3ev.retryCount === 1 && t3ev.errorMessage === "[create] Google Calendar request failed (unauthorized 401)", "7d. It counts as one failed attempt with a sanitized error");

  await connectUser("P5");
  await prisma.calendarConnection.update({ where: { userId: users.P5 }, data: { tokenExpiry: new Date(Date.now() + 10_000) } });
  await prisma.calendarConnection.update({ where: { userId: users.D1 }, data: { tokenExpiry: new Date(Date.now() + 3600_000) } });
  const g1 = await mkAppt("P5");
  resetCalls();
  tokenMode.set("1//P5-refresh", "invalid_grant");
  const rg = await processPendingCalendarEvents(scopeOf(g1.patientEvent.id, g1.doctorEvent.id), { resolver: google() });
  const p5 = (await prisma.calendarConnection.findUnique({ where: { userId: users.P5 } }))!;
  const d1c = (await prisma.calendarConnection.findUnique({ where: { userId: users.D1 } }))!;
  assert(p5.isConnected === false && !!p5.disconnectedReason && !SECRET_RE.test(p5.disconnectedReason), "8. invalid_grant disconnects that user with a sanitized reason");
  assert(d1c.isConnected === true, "8b. Another user's connection is not affected");
  const g1p = await evOf(g1.patientEvent.id);
  const g1d = await evOf(g1.doctorEvent.id);
  assert(g1p.syncStatus === "PENDING" && g1p.retryCount === 0 && g1p.errorMessage === null && rg.skipped === 1, "8c. The disconnected user's event stays PENDING (not FAILED, no attempt consumed)");
  assert(g1d.syncStatus === "SYNCED", "8d. The other user's event in the same pass was still synchronized");

  await connectUser("P6");
  await prisma.calendarConnection.update({ where: { userId: users.P6 }, data: { tokenExpiry: new Date(Date.now() + 10_000) } });
  const n1 = await mkAppt("P6");
  resetCalls();
  tokenMode.set("1//P6-refresh", "network");
  await processPendingCalendarEvents(scopeOf(n1.patientEvent.id), { resolver: google() });
  const p6 = (await prisma.calendarConnection.findUnique({ where: { userId: users.P6 } }))!;
  const n1ev = await evOf(n1.patientEvent.id);
  assert(p6.isConnected === true && p6.disconnectedReason === null, "9. A network failure during refresh does not disconnect the user");
  assert(n1ev.syncStatus === "PENDING" && n1ev.retryCount === 1 && n1ev.errorMessage === "[create] Google token refresh failed (network_error)" && apiCalls().length === 0, "9b. It is a retryable failed attempt with a sanitized error, and no calendar call was made");

  console.log("\n🧪 CREATE, UPDATE AND DELETE");
  const dupA = await mkAppt("P1");
  resetCalls();
  apiHandler = () => json(409, { error: { message: "identifier exists" } });
  const rd = await processPendingCalendarEvents(scopeOf(dupA.patientEvent.id), { resolver: google() });
  const dupRow = await evOf(dupA.patientEvent.id);
  assert(rd.synced === 1 && dupRow.syncStatus === "SYNCED" && dupRow.googleEventId === deterministicGoogleEventId(dupA.patientEvent.id), "10. A duplicate create (409 for the deterministic id) counts as a successful synchronization");

  const u1 = await mkAppt("P1", { state: "PENDING_UPDATE" });
  resetCalls();
  await processPendingCalendarUpdates(scopeOf(u1.patientEvent.id, u1.doctorEvent.id), { resolver: google() });
  const patches = apiCalls().filter((c) => c.method === "PATCH");
  assert(patches.length === 2 && patches.some((c) => ownerOf(c.token) === "P1") && patches.some((c) => ownerOf(c.token) === "D1"), "11. Each update uses its own user's access token");
  assert(patches.every((c) => c.body.start.timeZone === "Asia/Kolkata" && c.body.end.timeZone === "Asia/Kolkata"), "11b. Updates carry the clinic time zone");
  assert((await evOf(u1.patientEvent.id)).syncStatus === "SYNCED" && (await evOf(u1.patientEvent.id)).retryCount === 0, "11c. Updated events are SYNCED");

  const u2 = await mkAppt("P1", { state: "PENDING_UPDATE" });
  resetCalls();
  apiHandler = (c) => (c.method === "PATCH" ? json(404) : json(200, { id: c.body.id }));
  await processPendingCalendarUpdates(scopeOf(u2.patientEvent.id), { resolver: google() });
  const u2ev = await evOf(u2.patientEvent.id);
  assert(apiCalls().length === 2 && apiCalls()[1].method === "POST" && apiCalls()[1].body.id === deterministicGoogleEventId(u2.patientEvent.id), "12. A remote event that no longer exists (404) is recreated under the deterministic id");
  assert(u2ev.syncStatus === "SYNCED" && u2ev.googleEventId === deterministicGoogleEventId(u2.patientEvent.id), "12b. The new googleEventId is stored");
  const u3 = await mkAppt("P1", { state: "PENDING_UPDATE" });
  resetCalls();
  apiHandler = (c) => (c.method === "PATCH" && !c.body.status ? json(404) : c.method === "POST" ? json(409) : json(200, {}));
  await processPendingCalendarUpdates(scopeOf(u3.patientEvent.id), { resolver: google() });
  assert(apiCalls().length === 3 && apiCalls()[2].body.status === "confirmed" && (await evOf(u3.patientEvent.id)).googleEventId === deterministicGoogleEventId(u3.patientEvent.id), "12c. A conflict during recreation is handled idempotently (the event is restored)");
  const u4 = await mkAppt("P1", { state: "PENDING_UPDATE" });
  resetCalls();
  apiHandler = () => json(500);
  await processPendingCalendarUpdates(scopeOf(u4.patientEvent.id), { resolver: google() });
  const u4ev = await evOf(u4.patientEvent.id);
  assert(u4ev.syncStatus === "PENDING_UPDATE" && u4ev.retryCount === 1 && u4ev.errorMessage === "[update] Google Calendar request failed (server_error 500)", "12d. A failed update stays PENDING_UPDATE with a sanitized error and a scheduled retry");

  for (const status of [404, 410, 200, 204]) {
    const d = await mkAppt("P1", { state: "PENDING_DELETE" });
    resetCalls();
    apiHandler = () => json(status);
    const r = await processPendingCalendarDeletions(scopeOf(d.patientEvent.id, d.doctorEvent.id), { resolver: google() });
    const dels = apiCalls().filter((c) => c.method === "DELETE");
    const rows = [await evOf(d.patientEvent.id), await evOf(d.doctorEvent.id)];
    assert(r.deleted === 2 && rows.every((e) => e.syncStatus === "DELETED" && e.googleEventId === null), `13. Delete answered ${status}: both events DELETED`);
    assert(dels.length === 2 && dels.some((c) => ownerOf(c.token) === "P1") && dels.some((c) => ownerOf(c.token) === "D1"), `13b. (${status}) Each deletion used its own user's token`);
  }
  const d500 = await mkAppt("P1", { state: "PENDING_DELETE" });
  resetCalls();
  apiHandler = () => json(500);
  await processPendingCalendarDeletions(scopeOf(d500.patientEvent.id), { resolver: google() });
  const d500ev = await evOf(d500.patientEvent.id);
  assert(d500ev.syncStatus === "PENDING_DELETE" && d500ev.retryCount === 1 && d500ev.googleEventId !== null && d500ev.errorMessage === "[delete] Google Calendar request failed (server_error 500)", "13c. A failed delete stays PENDING_DELETE and keeps the remote id");
  const noRemote = await mkAppt("P1", { state: "PENDING_DELETE" });
  await prisma.calendarEvent.update({ where: { id: noRemote.patientEvent.id }, data: { googleEventId: null } });
  resetCalls();
  await processPendingCalendarDeletions(scopeOf(noRemote.patientEvent.id), { resolver: google() });
  assert(apiCalls().length === 0 && (await evOf(noRemote.patientEvent.id)).syncStatus === "DELETED", "13d. A queued deletion without a remote id is closed without any Google call");
  const waiting = await mkAppt("P2", { state: "PENDING_DELETE" });
  resetCalls();
  await processPendingCalendarDeletions(scopeOf(waiting.patientEvent.id), { resolver: google() });
  const waitingEv = await evOf(waiting.patientEvent.id);
  assert(apiCalls().length === 0 && waitingEv.syncStatus === "PENDING_DELETE" && waitingEv.retryCount === 0, "13e. A queued deletion for an unconnected user waits (no attempt consumed)");

  console.log("\n🧪 RETRY BACKOFF AND MAXIMUM ATTEMPTS");
  const expectedMinutes = [2, 4, 8, 16, 32, 60, 60];
  for (const op of ["create", "update", "delete"] as const) {
    const fx = await mkAppt("P1", { state: op === "create" ? "PENDING" : op === "update" ? "PENDING_UPDATE" : "PENDING_DELETE" });
    const id = fx.patientEvent.id;
    resetCalls();
    apiHandler = () => json(503);
    const run = (now: Date) => op === "create" ? processPendingCalendarEvents(scopeOf(id), { resolver: google(), now }) : op === "update" ? processPendingCalendarUpdates(scopeOf(id), { resolver: google(), now }) : processPendingCalendarDeletions(scopeOf(id), { resolver: google(), now });
    let t = new Date(Date.now() + 10 * 24 * 60 * MIN);
    let ok = true;
    await run(t);
    for (let k = 0; k < expectedMinutes.length; k++) {
      const before = apiCalls().length;
      const early = await run(new Date(t.getTime() + expectedMinutes[k] * MIN - 1));
      if (early.processed !== 0 || apiCalls().length !== before) ok = false;
      t = new Date(t.getTime() + expectedMinutes[k] * MIN);
      await run(t);
    }
    const ev = await evOf(id);
    assert(ok && apiCalls().length === 8, `14. ${op}: exactly 8 attempts, each only after its backoff (2, 4, 8, 16, 32, 60, 60 minutes)`);
    assert(ev.syncStatus === "FAILED" && ev.retryCount === 8 && ev.errorMessage?.startsWith(`[${op}] Google Calendar request failed (server_error 503)`) === true, `14b. ${op}: FAILED after the 8th attempt, with a sanitized error naming the operation`);
    if (op !== "create") assert(ev.googleEventId !== null, `14c. ${op}: the remote id is kept for follow-up`);
    const countBefore = apiCalls().length;
    await run(new Date(t.getTime() + 100 * 24 * 60 * MIN));
    assert(apiCalls().length === countBefore, `14d. ${op}: a FAILED event is never retried again`);
  }
  assert([1, 2, 3, 4, 5, 6, 7].map((k) => calendarBackoffMs(k) / MIN).join() === expectedMinutes.join(), "14e. The shared backoff table matches the policy");

  console.log("\n🧪 STALE-WRITE GUARDS AND RACES (injected provider)");
  const mkProvider = (hooks: { onCreate?: (id: string) => Promise<void>; onUpdate?: () => Promise<void>; deleted?: string[]; failDelete?: boolean; createdId?: string; updateResult?: string }): CalendarProvider => ({
    createEvent: async (d) => { const id = hooks.createdId ?? d.eventId!; await hooks.onCreate?.(id); return id; },
    updateEvent: async () => { await hooks.onUpdate?.(); return hooks.updateResult; },
    deleteEvent: async (id) => { if (hooks.failDelete) throw new Error("boom"); hooks.deleted?.push(id); },
  });
  const s1 = await mkAppt("P1", { state: "PENDING_UPDATE" });
  await processPendingCalendarUpdates(scopeOf(s1.patientEvent.id), { resolver: createStaticProviderResolver(mkProvider({ onUpdate: async () => { await prisma.calendarEvent.update({ where: { id: s1.patientEvent.id }, data: { errorMessage: "second reschedule" } }); } })) });
  assert((await evOf(s1.patientEvent.id)).syncStatus === "PENDING_UPDATE", "15. An update whose row changed mid-call is not marked SYNCED (updatedAt guard)");
  const s2 = await mkAppt("P1");
  await processPendingCalendarEvents(scopeOf(s2.patientEvent.id), { resolver: createStaticProviderResolver(mkProvider({ onCreate: async () => { await prisma.calendarEvent.update({ where: { id: s2.patientEvent.id }, data: { errorMessage: "rescheduled" } }); } })) });
  const s2ev = await evOf(s2.patientEvent.id);
  assert(s2ev.syncStatus === "PENDING_UPDATE" && s2ev.googleEventId === deterministicGoogleEventId(s2.patientEvent.id), "15b. A reschedule during creation keeps the new remote event and queues an update");
  const deleted: string[] = [];
  const s3 = await mkAppt("P1");
  await processPendingCalendarEvents(scopeOf(s3.patientEvent.id), { resolver: createStaticProviderResolver(mkProvider({ deleted, onCreate: async () => { await prisma.calendarEvent.update({ where: { id: s3.patientEvent.id }, data: { syncStatus: "DELETED" } }); } })) });
  const s3ev = await evOf(s3.patientEvent.id);
  assert(deleted.includes(deterministicGoogleEventId(s3.patientEvent.id)) && s3ev.syncStatus === "DELETED" && s3ev.googleEventId === null, "15c. Cancellation during creation: the freshly created remote event is deleted, not left active");
  const s4 = await mkAppt("P1");
  await processPendingCalendarEvents(scopeOf(s4.patientEvent.id), { resolver: createStaticProviderResolver(mkProvider({ failDelete: true, onCreate: async () => { await prisma.calendarEvent.update({ where: { id: s4.patientEvent.id }, data: { syncStatus: "DELETED" } }); } })) });
  const s4ev = await evOf(s4.patientEvent.id);
  assert(s4ev.syncStatus === "PENDING_DELETE" && s4ev.googleEventId === deterministicGoogleEventId(s4.patientEvent.id), "15d. If that cleanup delete fails it is queued as PENDING_DELETE with the remote id");
  const s5 = await mkAppt("P1", { state: "PENDING_UPDATE" });
  const oldRemote = (await evOf(s5.patientEvent.id)).googleEventId!;
  const recreated = deterministicGoogleEventId(s5.patientEvent.id);
  await processPendingCalendarUpdates(scopeOf(s5.patientEvent.id), { resolver: createStaticProviderResolver(mkProvider({ updateResult: recreated, onUpdate: async () => { await prisma.calendarEvent.update({ where: { id: s5.patientEvent.id }, data: { syncStatus: "PENDING_DELETE" } }); } })) });
  const s5ev = await evOf(s5.patientEvent.id);
  assert(s5ev.syncStatus === "PENDING_DELETE" && s5ev.googleEventId === recreated && oldRemote !== recreated, "15e. Cancellation during an update that recreated the event: the queued deletion now targets the recreated event");

  console.log("\n🧪 DOCTOR LEAVE QUEUES REMOTE DELETION");
  await connectUser("DL");
  await connectUser("PL");
  const adminId = users.ADMIN;
  const leaveDate = new Date(Date.UTC(2098, 5, 10));
  const otherDate = new Date(Date.UTC(2098, 5, 17));
  const la = await mkAppt("PL", { doctorProfile: leaveDoctorProfileId, doctorTag: "DL", date: leaveDate, start: "09:00", state: "SYNCED" });
  const lb = await mkAppt("P2", { doctorProfile: leaveDoctorProfileId, doctorTag: "DL", date: leaveDate, start: "10:00", state: "PENDING" });
  const lc = await mkAppt("PL", { doctorProfile: leaveDoctorProfileId, doctorTag: "DL", date: otherDate, start: "09:00", state: "SYNCED" });
  const lo = await mkAppt("PL", { doctorProfile: otherDoctorProfileId, doctorTag: "D2", date: leaveDate, start: "09:00", state: "SYNCED" });
  await createLeave({ doctorProfileId: leaveDoctorProfileId, startDate: "2098-06-10", endDate: "2098-06-10", reason: "Conference" }, adminId);
  const laRows = [await evOf(la.patientEvent.id), await evOf(la.doctorEvent.id)];
  assert(laRows.every((e) => e.syncStatus === "PENDING_DELETE" && e.googleEventId !== null && e.retryCount === 0 && e.errorMessage === null), "16. Leave cancellation queues remote deletion (PENDING_DELETE) for events that exist in Google, for both patient and doctor");
  const lbRows = [await evOf(lb.patientEvent.id), await evOf(lb.doctorEvent.id)];
  assert(lbRows.every((e) => e.syncStatus === "DELETED" && e.googleEventId === null), "16b. Events that never reached Google become DELETED");
  const unrelated = [await evOf(lc.patientEvent.id), await evOf(lc.doctorEvent.id), await evOf(lo.patientEvent.id), await evOf(lo.doctorEvent.id)];
  assert(unrelated.every((e) => e.syncStatus === "SYNCED" && e.googleEventId !== null), "16c. Another date and another doctor's events are untouched");
  assert((await prisma.appointment.findUnique({ where: { id: la.appt.id } }))!.status === "CANCELLED" && (await prisma.appointment.findUnique({ where: { id: lc.appt.id } }))!.status === "CONFIRMED", "16d. Only the appointments inside the leave were cancelled");
  const leaveNotifs = await prisma.notification.findMany({ where: { type: "DOCTOR_LEAVE", referenceId: { in: [la.appt.id, lb.appt.id, lc.appt.id, lo.appt.id] } } });
  assert(leaveNotifs.length === 2 && leaveNotifs.every((n) => [users.PL, users.P2].includes(n.userId)), "16e. Notifications are unchanged: only the two affected patients are told");
  resetCalls();
  const delRun = await processPendingCalendarDeletions(scopeOf(la.patientEvent.id, la.doctorEvent.id), { resolver: google() });
  const leaveDeletes = apiCalls().filter((c) => c.method === "DELETE");
  assert(delRun.deleted === 2 && leaveDeletes.length === 2 && leaveDeletes.some((c) => ownerOf(c.token) === "PL") && leaveDeletes.some((c) => ownerOf(c.token) === "DL"), "16f. The deletion worker removes both remote events, each with its owner's token");

  console.log("\n🧪 SECURITY");
  // (the race tests above write their own marker text into errorMessage to bump a row; those are not worker output)
  const storedErrors = (await prisma.calendarEvent.findMany({ where: { errorMessage: { not: null }, appointment: { patient: { email: { startsWith: P } } } }, select: { errorMessage: true } }))
    .map((e) => e.errorMessage)
    .filter((m) => m !== "second reschedule" && m !== "rescheduled");
  assert(storedErrors.length > 5 && storedErrors.every((m) => !SECRET_RE.test(m ?? "") && /^\[(create|update|delete)\]/.test(m ?? "")), "17. Every stored error is a sanitized, operation-tagged description (no tokens or raw messages)");
  const connections = JSON.stringify(await prisma.calendarConnection.findMany({ where: { user: { email: { startsWith: P } } } }));
  assert(!SECRET_RE.test(connections), "17b. No plaintext token is stored in any connection row");
  const bodiesSent = JSON.stringify(apiCalls().concat(calls).map((c) => c.body));
  assert(!SECRET_RE.test(bodiesSent), "17c. No token appears in any calendar request body");
}

async function main() {
  OUT.log("══════════════════════════════════════════════════");
  OUT.log("  Per-User Google Calendar Synchronization Tests");
  OUT.log("══════════════════════════════════════════════════");
  const logged: string[] = [];
  try {
    await cleanup();
    const hash = await hashPassword("ValidPass123");
    const spec = await prisma.specialisation.create({ data: { name: `${P}Spec` } });
    const mk = async (tag: string, role: "PATIENT" | "DOCTOR" | "ADMIN", first = tag, last = "T") => {
      users[tag] = (await prisma.user.create({ data: { email: `${P}${tag.toLowerCase()}@t.dev`, passwordHash: hash, firstName: first, lastName: last, role } })).id;
    };
    for (const tag of ["P1", "P2", "P3", "P4", "P5", "P6", "PL"]) await mk(tag, "PATIENT", "Zorblax", "Quimby");
    for (const tag of ["D1", "D2", "DL"]) await mk(tag, "DOCTOR", "Dana", tag);
    await mk("ADMIN", "ADMIN");
    const profile = async (tag: string) => (await prisma.doctorProfile.create({ data: { userId: users[tag], specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } })).id;
    doctorProfileId = await profile("D1");
    otherDoctorProfileId = await profile("D2");
    leaveDoctorProfileId = await profile("DL");
    resetCalendarProvider();

    const origLog = console.log;
    console.log = (...a: unknown[]) => { const line = a.map(String).join(" "); if (line.startsWith("\n🧪")) OUT.log(line); else if (!line.startsWith("prisma:")) logged.push(line); };
    try { await runTests(); } finally { console.log = origLog; }
    assert(!logged.some((l) => SECRET_RE.test(l)) && logged.length === 0, "18. The synchronization code wrote nothing sensitive (or anything at all) to console.log");
  } catch (e) { console.error("\n💥", e); failed++; } finally {
    process.env.NODE_ENV = "test";
    await cleanup();
    await prisma.$disconnect();
  }
  OUT.log(`\n══════════════════════════════════════════════════`);
  OUT.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length) failures.forEach((f) => OUT.log(`    - ${f}`));
  OUT.log("══════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}
main();
