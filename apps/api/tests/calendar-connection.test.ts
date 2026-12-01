/**
 * Calendar connection lifecycle tests (token persistence, refresh, disconnect).
 * Local test database; a fake fetch answers every Google call; fake credentials.
 * Run: pnpm --filter @healthcare/api test:calendar-connection
 */
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/auth/password.js";
import {
  connectWithAuthorizationCode,
  getConnectionStatus,
  disconnectCalendar,
  getValidAccessToken,
  refreshConnectionTokens,
  startConnection,
  CalendarConnectionError,
  REFRESH_LEEWAY_MS,
  REAUTHORIZATION_REASON,
  type ConnectionDeps,
} from "../src/calendar/calendar-connection.service.js";
import { decryptToken, TokenEncryptionError } from "../src/calendar/token-encryption.js";
import { createOAuthState, hashOAuthState } from "../src/calendar/oauth-state.js";
import { GoogleOAuthError, REQUIRED_CALENDAR_SCOPE, GOOGLE_TOKEN_URL, GOOGLE_REVOKE_URL, type FetchLike } from "../src/calendar/google-oauth.client.js";

const prisma = new PrismaClient();

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.NODE_ENV = "test";

const OUT = { log: console.log.bind(console), error: console.error.bind(console) };
let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { OUT.log(`  ✅ ${m}`); passed++; } else { OUT.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const P = "m18t_";
const KEY = randomBytes(32);
const CONFIG = {
  clientId: "fake-client-id.apps.googleusercontent.com",
  clientSecret: "GOCSPX-fake-client-secret-value",
  redirectUri: "https://caresync-api.example.test/api/calendar/oauth/callback",
  encryptionKey: KEY,
};
const T0 = new Date("2026-10-12T10:00:00.000Z");
const SECOND = 1000;
const ctxAccess = (u: string) => `calendar-access-token:${u}`;
const ctxRefresh = (u: string) => `calendar-refresh-token:${u}`;

let userA = "";
let userB = "";
let doctorUserId = "";
let doctorProfileId = "";

interface Recorded { url: string; form: URLSearchParams }
function fakeFetch(handler: (c: Recorded, n: number) => Response | Promise<Response>) {
  const calls: Recorded[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const c = { url: String(input), form: new URLSearchParams(String(init?.body ?? "")) };
    calls.push(c);
    return handler(c, calls.length);
  }) as FetchLike;
  return { impl, calls };
}
const reply = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const tok = (o: Record<string, unknown> = {}) => ({ access_token: "ya29.fake-access-1", refresh_token: "1//fake-refresh-1", expires_in: 3600, token_type: "Bearer", scope: REQUIRED_CALENDAR_SCOPE, ...o });
const deps = (fetchImpl: FetchLike, now: Date = T0): ConnectionDeps => ({ config: CONFIG, fetchImpl, now });
const errorOf = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return e; } };
const rowOf = (userId: string) => prisma.calendarConnection.findUnique({ where: { userId } });

async function cleanup() {
  await prisma.calendarEvent.deleteMany({ where: { appointment: { patient: { email: { startsWith: P } } } } });
  await prisma.appointment.deleteMany({ where: { patient: { email: { startsWith: P } } } });
  await prisma.calendarConnection.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.calendarOAuthState.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.doctorProfile.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
  await prisma.specialisation.deleteMany({ where: { name: { startsWith: P } } });
}
async function reset() { await prisma.calendarConnection.deleteMany({ where: { user: { email: { startsWith: P } } } }); }

async function connectFresh(userId: string, body = tok()) {
  const f = fakeFetch(() => reply(200, body));
  await connectWithAuthorizationCode(userId, "fake-code", "fake-verifier", deps(f.impl));
  return f;
}

async function runTests() {
  console.log("\n🧪 TOKEN PERSISTENCE AND ENCRYPTION");
  const f1 = fakeFetch(() => reply(200, tok()));
  await connectWithAuthorizationCode(userA, "fake-code", "fake-verifier", deps(f1.impl));
  const row = (await rowOf(userA))!;
  assert(f1.calls.length === 1 && f1.calls[0].url === GOOGLE_TOKEN_URL && f1.calls[0].form.get("code") === "fake-code" && f1.calls[0].form.get("code_verifier") === "fake-verifier", "1. The authorization code and PKCE verifier were sent to the token endpoint");
  assert(row.encryptedAccessToken.startsWith("v1:") && row.encryptedRefreshToken.startsWith("v1:"), "1b. Both tokens are stored as versioned encrypted values");
  assert(decryptToken(row.encryptedAccessToken, KEY, ctxAccess(userA)) === "ya29.fake-access-1" && decryptToken(row.encryptedRefreshToken, KEY, ctxRefresh(userA)) === "1//fake-refresh-1", "1c. They decrypt with their own contexts");
  assert(!!(await errorOf(Promise.resolve().then(() => decryptToken(row.encryptedAccessToken, KEY, ctxRefresh(userA))))), "1d. The access token cannot be decrypted with the refresh token's context");
  assert(!!(await errorOf(Promise.resolve().then(() => decryptToken(row.encryptedRefreshToken, KEY, ctxRefresh(userB))))), "1e. A token is bound to its user (another user's context fails)");
  assert(!JSON.stringify(row).includes("fake-access-1") && !JSON.stringify(row).includes("fake-refresh-1"), "1f. No plaintext token in the stored row");
  assert(row.tokenExpiry.getTime() === T0.getTime() + 3600 * SECOND, "1g. tokenExpiry = now + expires_in");
  assert(row.isConnected === true && row.disconnectedReason === null, "1h. The connection is marked connected");
  const f1b = fakeFetch(() => reply(200, tok({ expires_in: 1800 })));
  await connectWithAuthorizationCode(userA, "c", "v", deps(f1b.impl, new Date(T0.getTime() + 90 * SECOND)));
  assert((await rowOf(userA))!.tokenExpiry.getTime() === T0.getTime() + 90 * SECOND + 1800 * SECOND, "1i. Expiry follows the expires_in value and clock of each connection");
  assert((await prisma.calendarConnection.count({ where: { user: { email: { startsWith: P } } } })) === 1, "1j. One connection per user (upsert, not a second row)");

  console.log("\n🧪 REFRESH TOKEN HANDLING ON FIRST AND REPEAT AUTHORIZATION");
  await reset();
  const noRefresh = await errorOf(connectWithAuthorizationCode(userA, "c", "v", deps(fakeFetch(() => reply(200, tok({ refresh_token: undefined }))).impl)));
  assert(noRefresh instanceof CalendarConnectionError && noRefresh.code === "missing_refresh_token" && (await rowOf(userA)) === null, "2. First connection without a refresh token is refused and nothing is stored");

  await connectFresh(userA);
  const before = (await rowOf(userA))!;
  await prisma.calendarConnection.update({ where: { userId: userA }, data: { disconnectedReason: "stale note" } });
  await connectWithAuthorizationCode(userA, "c", "v", deps(fakeFetch(() => reply(200, tok({ access_token: "ya29.fake-access-2", refresh_token: undefined, expires_in: 7200 }))).impl, new Date(T0.getTime() + 600 * SECOND)));
  const after = (await rowOf(userA))!;
  assert(after.encryptedRefreshToken === before.encryptedRefreshToken, "2b. Reauthorizing without a new refresh token preserves the stored one (unchanged ciphertext)");
  assert(decryptToken(after.encryptedAccessToken, KEY, ctxAccess(userA)) === "ya29.fake-access-2" && after.tokenExpiry.getTime() === T0.getTime() + 600 * SECOND + 7200 * SECOND, "2c. The access token and expiry are updated");
  assert(after.isConnected === true && after.disconnectedReason === null, "2d. A previous disconnectedReason is cleared");
  await connectWithAuthorizationCode(userA, "c", "v", deps(fakeFetch(() => reply(200, tok({ refresh_token: "1//fake-refresh-NEW" }))).impl));
  assert(decryptToken((await rowOf(userA))!.encryptedRefreshToken, KEY, ctxRefresh(userA)) === "1//fake-refresh-NEW", "2e. A new refresh token replaces the old one");

  await prisma.calendarConnection.update({ where: { userId: userA }, data: { isConnected: false, disconnectedReason: "revoked" } });
  const revokedBefore = (await rowOf(userA))!;
  const revokedErr = await errorOf(connectWithAuthorizationCode(userA, "c", "v", deps(fakeFetch(() => reply(200, tok({ refresh_token: undefined }))).impl)));
  const revokedAfter = (await rowOf(userA))!;
  assert(revokedErr instanceof CalendarConnectionError && revokedErr.code === "missing_refresh_token" && revokedAfter.encryptedRefreshToken === revokedBefore.encryptedRefreshToken && revokedAfter.isConnected === false, "2f. A revoked connection is not revived with its dead refresh token");

  console.log("\n🧪 GRANTED SCOPE");
  await reset();
  for (const [label, scope] of [["missing", undefined], ["unrelated scopes only", "openid email profile"], ["read-only calendar", "https://www.googleapis.com/auth/calendar.readonly"]] as const) {
    const e = await errorOf(connectWithAuthorizationCode(userA, "c", "v", deps(fakeFetch(() => reply(200, tok({ scope }))).impl)));
    assert(e instanceof CalendarConnectionError && e.code === "insufficient_scope" && (await rowOf(userA)) === null, `3. ${label} scope: rejected and nothing stored`);
  }
  for (const [label, scope] of [["required scope alone", REQUIRED_CALENDAR_SCOPE], ["required scope among others", `openid ${REQUIRED_CALENDAR_SCOPE}`], ["calendar.events (broader)", "https://www.googleapis.com/auth/calendar.events"], ["calendar (broader)", "https://www.googleapis.com/auth/calendar"]] as const) {
    await reset();
    await connectWithAuthorizationCode(userA, "c", "v", deps(fakeFetch(() => reply(200, tok({ scope }))).impl));
    assert((await rowOf(userA)) !== null, `3b. Accepted: ${label}`);
  }

  console.log("\n🧪 FAILED EXCHANGES LEAVE THE EXISTING CONNECTION UNTOUCHED");
  await reset();
  await connectFresh(userA);
  const snapshot = JSON.stringify(await rowOf(userA));
  const failures2: Array<[string, FetchLike]> = [
    ["HTTP 400 invalid_grant", fakeFetch(() => reply(400, { error: "invalid_grant" })).impl],
    ["HTTP 500", fakeFetch(() => reply(500, "x")).impl],
    ["network error", (async () => { throw new Error("offline"); }) as FetchLike],
    ["invalid response body", fakeFetch(() => reply(200, { access_token: "" })).impl],
  ];
  for (const [label, impl] of failures2) {
    const e = await errorOf(connectWithAuthorizationCode(userA, "c", "v", deps(impl)));
    assert(e instanceof GoogleOAuthError && JSON.stringify(await rowOf(userA)) === snapshot, `4. ${label}: error raised, stored connection byte-for-byte unchanged`);
  }
  const insufficient = await errorOf(connectWithAuthorizationCode(userA, "c", "v", deps(fakeFetch(() => reply(200, tok({ scope: "openid" }))).impl)));
  assert(insufficient instanceof CalendarConnectionError && JSON.stringify(await rowOf(userA)) === snapshot, "4b. An insufficient-scope response also leaves it unchanged");

  console.log("\n🧪 STATUS");
  await reset();
  const none = await getConnectionStatus(userA);
  assert(JSON.stringify(none) === JSON.stringify({ connected: false, isConnected: false, disconnectedReason: null, createdAt: null, updatedAt: null }), "5. No connection: a consistent disconnected response");
  await connectFresh(userA);
  const st = await getConnectionStatus(userA);
  assert(st.connected && st.isConnected && st.disconnectedReason === null && st.createdAt instanceof Date && st.updatedAt instanceof Date, "5b. Connected status");
  assert(Object.keys(st).sort().join() === "connected,createdAt,disconnectedReason,isConnected,updatedAt" && !/fake|token|v1:/i.test(JSON.stringify(st)), "5c. Only safe fields, no token material");
  assert(!(await getConnectionStatus(userB)).connected, "5d. Status is per user");

  console.log("\n🧪 DISCONNECT AND REVOCATION");
  await reset();
  await connectFresh(userA);
  await connectFresh(userB, tok({ refresh_token: "1//fake-refresh-B" }));
  const appt = await prisma.appointment.create({ data: { patientId: userA, doctorProfileId, slotDate: new Date("2026-11-02T00:00:00Z"), slotStartTime: "09:00", slotEndTime: "09:30", status: "CONFIRMED" } });
  await prisma.calendarEvent.create({ data: { appointmentId: appt.id, userId: userA, syncStatus: "PENDING_UPDATE", googleEventId: "gevent-1" } });
  const rv = fakeFetch(() => reply(200, {}));
  const res = await disconnectCalendar(userA, deps(rv.impl));
  assert(res.disconnected && res.hadConnection && (await rowOf(userA)) === null, "6. The local connection is deleted");
  assert(rv.calls.length === 1 && rv.calls[0].url === GOOGLE_REVOKE_URL && rv.calls[0].form.get("token") === "1//fake-refresh-1", "6b. Google was asked to revoke the decrypted refresh token");
  assert((await rowOf(userB)) !== null, "6c. Other users' connections are untouched");
  const ev = await prisma.calendarEvent.findFirst({ where: { appointmentId: appt.id } });
  assert(!!ev && ev.syncStatus === "PENDING_UPDATE" && ev.googleEventId === "gevent-1" && !!(await prisma.appointment.findUnique({ where: { id: appt.id } })), "6d. CalendarEvent history and the appointment are preserved");
  const again = await disconnectCalendar(userA, deps(rv.impl));
  assert(again.disconnected && !again.hadConnection && rv.calls.length === 1, "6e. Disconnecting again succeeds and makes no Google call");

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => { warnings.push(a.map(String).join(" ")); };
  await connectFresh(userA);
  const down = fakeFetch(() => { throw new Error("network down with 1//fake-refresh-1 inside"); });
  const downRes = await disconnectCalendar(userA, deps(down.impl));
  assert(downRes.disconnected && (await rowOf(userA)) === null, "7. A revocation network failure still removes the local credentials");
  assert(warnings.length === 1 && warnings[0].includes("network_error") && !warnings[0].includes("fake-refresh") && !warnings[0].includes("ya29"), "7b. A single sanitized warning is logged");
  await connectFresh(userA);
  const bad = await disconnectCalendar(userA, deps(fakeFetch(() => reply(400, { error: "invalid_token" })).impl));
  assert(bad.disconnected && (await rowOf(userA)) === null, "7c. An already-invalid token does not block disconnection");
  await connectFresh(userA);
  const wrongKey = fakeFetch(() => reply(200, {}));
  const wk = await disconnectCalendar(userA, { ...deps(wrongKey.impl), key: randomBytes(32) });
  assert(wk.disconnected && wrongKey.calls.length === 0 && (await rowOf(userA)) === null, "7d. An undecryptable refresh token still allows local removal (no Google call)");
  console.warn = origWarn;

  console.log("\n🧪 TOKEN REFRESH");
  await reset();
  await connectFresh(userA); // access token valid for 3600s from T0
  const exp = (await rowOf(userA))!.tokenExpiry.getTime();
  const rf = fakeFetch(() => reply(200, { access_token: "ya29.refreshed-1", expires_in: 3600, token_type: "Bearer" }));
  assert((await getValidAccessToken(userA, deps(rf.impl, new Date(exp - 61 * SECOND)))) === "ya29.fake-access-1" && rf.calls.length === 0, "8. 61 seconds before expiry: the stored token is used, no refresh");
  assert(REFRESH_LEEWAY_MS === 60 * SECOND, "8b. The refresh window is 60 seconds");
  const atBoundary = new Date(exp - 60 * SECOND);
  assert((await getValidAccessToken(userA, deps(rf.impl, atBoundary))) === "ya29.refreshed-1" && rf.calls.length === 1, "8c. 60 seconds before expiry: refreshed");
  const afterRow = (await rowOf(userA))!;
  assert(rf.calls[0].url === GOOGLE_TOKEN_URL && rf.calls[0].form.get("grant_type") === "refresh_token" && rf.calls[0].form.get("refresh_token") === "1//fake-refresh-1", "8d. The refresh used the decrypted refresh token");
  assert(decryptToken(afterRow.encryptedAccessToken, KEY, ctxAccess(userA)) === "ya29.refreshed-1" && afterRow.tokenExpiry.getTime() === atBoundary.getTime() + 3600 * SECOND, "8e. The new encrypted access token and expiry are persisted");
  assert(decryptToken(afterRow.encryptedRefreshToken, KEY, ctxRefresh(userA)) === "1//fake-refresh-1", "8f. The refresh token is preserved when Google does not rotate it");
  assert((await getValidAccessToken(userA, deps(rf.impl, atBoundary))) === "ya29.refreshed-1" && rf.calls.length === 1, "8g. Right after, the new token is reused without another refresh");

  const rot = fakeFetch(() => reply(200, { access_token: "ya29.refreshed-2", refresh_token: "1//rotated-refresh", expires_in: 3600, token_type: "Bearer" }));
  const later = new Date(atBoundary.getTime() + 3600 * SECOND);
  await getValidAccessToken(userA, deps(rot.impl, later));
  assert(decryptToken((await rowOf(userA))!.encryptedRefreshToken, KEY, ctxRefresh(userA)) === "1//rotated-refresh", "9. A rotated refresh token is stored");
  const expired = fakeFetch(() => reply(200, { access_token: "ya29.refreshed-3", expires_in: 3600, token_type: "Bearer" }));
  assert((await getValidAccessToken(userA, deps(expired.impl, new Date(later.getTime() + 10 * 3600 * SECOND)))) === "ya29.refreshed-3", "9b. A long-expired token is refreshed");

  console.log("\n🧪 CONCURRENT REFRESH");
  await reset();
  await connectFresh(userA);
  const exp2 = (await rowOf(userA))!.tokenExpiry.getTime();
  const near = new Date(exp2 - 10 * SECOND);
  const slowFetch = fakeFetch(async (_c, n) => { await new Promise((r) => setTimeout(r, 80)); return reply(200, { access_token: `ya29.concurrent-${n}`, expires_in: 3600, token_type: "Bearer" }); });
  const shared = await Promise.all(Array.from({ length: 5 }, () => getValidAccessToken(userA, deps(slowFetch.impl, near))));
  assert(slowFetch.calls.length === 1 && new Set(shared).size === 1, "10. Five simultaneous callers in one process share a single refresh");
  await reset();
  await connectFresh(userA);
  const slow2 = fakeFetch(async (_c, n) => { await new Promise((r) => setTimeout(r, 80)); return reply(200, { access_token: `ya29.race-${n}`, expires_in: 3600, token_type: "Bearer" }); });
  const near2 = new Date((await rowOf(userA))!.tokenExpiry.getTime() - 10 * SECOND);
  const raced = await Promise.all(Array.from({ length: 3 }, () => refreshConnectionTokens(userA, deps(slow2.impl, near2))));
  const stored = decryptToken((await rowOf(userA))!.encryptedAccessToken, KEY, ctxAccess(userA));
  assert(slow2.calls.length >= 2 && new Set(raced).size === 1 && raced[0] === stored, "10b. Racing refreshes (no in-process sharing): exactly one result is stored and every caller adopts it");

  console.log("\n🧪 INVALID_GRANT, FAILURES AND NOT-CONNECTED");
  await reset();
  await connectFresh(userA);
  const near3 = new Date((await rowOf(userA))!.tokenExpiry.getTime() - 10 * SECOND);
  const revokedFetch = fakeFetch(() => reply(400, { error: "invalid_grant", error_description: "Token has been expired or revoked 1//fake-refresh-1" }));
  const ig = await errorOf(getValidAccessToken(userA, deps(revokedFetch.impl, near3)));
  const igRow = (await rowOf(userA))!;
  assert(ig instanceof CalendarConnectionError && ig.code === "reauthorization_required", "11. invalid_grant raises reauthorization_required");
  assert(igRow.isConnected === false && igRow.disconnectedReason === REAUTHORIZATION_REASON, "11b. The connection is marked disconnected with a reason");
  assert(!String((ig as Error).message).includes("fake-refresh") && !JSON.stringify(igRow.disconnectedReason).includes("fake"), "11c. No token material in the error or the stored reason");
  const calls = revokedFetch.calls.length;
  const nc = await errorOf(getValidAccessToken(userA, deps(revokedFetch.impl, near3)));
  assert(nc instanceof CalendarConnectionError && nc.code === "not_connected" && revokedFetch.calls.length === calls, "11d. Afterwards it reports not_connected without calling Google again");
  await reset();
  await connectFresh(userA);
  const near4 = new Date((await rowOf(userA))!.tokenExpiry.getTime() - 10 * SECOND);
  const netErr = await errorOf(getValidAccessToken(userA, deps((async () => { throw new Error("offline"); }) as FetchLike, near4)));
  assert(netErr instanceof GoogleOAuthError && (await rowOf(userA))!.isConnected === true, "12. A network failure during refresh leaves the connection connected");
  const missing = await errorOf(getValidAccessToken(userB, deps(rf.impl)));
  assert(missing instanceof CalendarConnectionError && missing.code === "not_connected", "12b. A user without a connection gets not_connected");
  const tampered = (await rowOf(userA))!;
  await prisma.calendarConnection.update({ where: { userId: userA }, data: { encryptedAccessToken: tampered.encryptedAccessToken.slice(0, -6) + "AAAAAA" } });
  const tamperedErr = await errorOf(getValidAccessToken(userA, deps(rf.impl, T0)));
  assert(tamperedErr instanceof TokenEncryptionError, "12c. A tampered stored token fails authentication");

  console.log("\n🧪 STARTING A CONNECTION");
  await prisma.calendarOAuthState.deleteMany({ where: { user: { email: { startsWith: P } } } });
  const oldState = await createOAuthState(userA, { now: new Date(T0.getTime() - 3 * 3600 * SECOND), key: KEY });
  const url = new URL(await startConnection(userA, deps(rf.impl, T0)));
  const sent = url.searchParams.get("state")!;
  assert(sent.length === 43 && !!(await prisma.calendarOAuthState.findUnique({ where: { stateHash: hashOAuthState(sent) } })) && !JSON.stringify(await prisma.calendarOAuthState.findMany({ where: { userId: userA } })).includes(sent), "13. A one-time state is created; only its hash is stored");
  assert(!(await prisma.calendarOAuthState.findUnique({ where: { stateHash: hashOAuthState(oldState.state) } })), "13b. Long-expired states are cleared opportunistically");
}

async function main() {
  OUT.log("══════════════════════════════════════════════════");
  OUT.log("  Calendar Connection Lifecycle Tests");
  OUT.log("══════════════════════════════════════════════════");
  const logged: string[] = [];
  try {
    await cleanup();
    const hash = await hashPassword("ValidPass123");
    const spec = await prisma.specialisation.create({ data: { name: `${P}Spec` } });
    userA = (await prisma.user.create({ data: { email: `${P}a@t.dev`, passwordHash: hash, firstName: "A", lastName: "T", role: "PATIENT" } })).id;
    userB = (await prisma.user.create({ data: { email: `${P}b@t.dev`, passwordHash: hash, firstName: "B", lastName: "T", role: "PATIENT" } })).id;
    doctorUserId = (await prisma.user.create({ data: { email: `${P}d@t.dev`, passwordHash: hash, firstName: "D", lastName: "T", role: "DOCTOR" } })).id;
    doctorProfileId = (await prisma.doctorProfile.create({ data: { userId: doctorUserId, specialisationId: spec.id, qualifications: ["MD"], consultationDurationMin: 30 } })).id;
    // Anything the code logs (other than the one expected, captured warning) must be empty
    const origLog = console.log;
    // Section headings are the test's own output; anything else is application logging
    console.log = (...a: unknown[]) => { const line = a.map(String).join(" "); if (!line.startsWith("\n🧪")) logged.push(line); else OUT.log(line); };
    try { await runTests(); } finally { console.log = origLog; }
    // (Prisma's own debug query lines, if enabled in this environment, are not application logging)
    const appLogs = logged.filter((l) => !l.startsWith("prisma:"));
    if (appLogs.length) OUT.error(`     unexpected console.log output (${appLogs.length}): ${JSON.stringify(appLogs.slice(0, 3).map((l) => l.slice(0, 80)))}`);
    assert(appLogs.length === 0, "14. The lifecycle code wrote nothing to console.log");
  } catch (e) { console.error("\n💥", e); failed++; } finally {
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
