/**
 * Calendar OAuth route tests (connect, callback, status, disconnect).
 * Fastify inject + local test database + a fake fetch for every Google call.
 * No real Google account, credential or network call is involved.
 * Run: pnpm --filter @healthcare/api test:calendar-oauth-routes
 */
import Fastify, { type FastifyInstance } from "fastify";
import { createHash, randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { authRoutes } from "../src/auth/auth.routes.js";
import { hashPassword } from "../src/auth/password.js";
import { calendarRoutes, type CalendarRoutesOptions } from "../src/calendar/calendar.routes.js";
import { createOAuthState, hashOAuthState } from "../src/calendar/oauth-state.js";
import { decryptToken } from "../src/calendar/token-encryption.js";
import { REQUIRED_CALENDAR_SCOPE, GOOGLE_TOKEN_URL, GOOGLE_REVOKE_URL, type FetchLike } from "../src/calendar/google-oauth.client.js";

const prisma = new PrismaClient();

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.JWT_SECRET = "dev-only-secret-change-in-production-min16chars";
process.env.JWT_EXPIRES_IN = "1h";
process.env.NODE_ENV = "test";

const OUT = { log: console.log.bind(console), error: console.error.bind(console) };
let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { OUT.log(`  ✅ ${m}`); passed++; } else { OUT.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const P = "m19t_";
const KEY = randomBytes(32);
const FRONT = "https://caresync-web.example.test";
const CONFIG = {
  clientId: "fake-client-id.apps.googleusercontent.com",
  clientSecret: "GOCSPX-fake-client-secret-value",
  redirectUri: "https://caresync-api.example.test/api/calendar/oauth/callback",
  encryptionKey: KEY,
};
const CODE = "4/0AfakeAuthorizationCode-route-test";
const ACCESS = "ya29.fake-route-access-token";
const REFRESH = "1//fake-route-refresh-token";
const sha256b64url = (s: string) => createHash("sha256").update(s, "ascii").digest("base64url");

let app: FastifyInstance;
let tokens = { patient: "", doctor: "", admin: "", patient2: "" };
let ids = { patient: "", doctor: "", admin: "", patient2: "" };

// One mutable fake Google: tests change `google` to script the response
interface Call { url: string; form: URLSearchParams }
let googleCalls: Call[] = [];
let google: (c: Call) => Response | Promise<Response> = () => new Response("{}", { status: 200 });
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const tokenBody = (o: Record<string, unknown> = {}) => ({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600, token_type: "Bearer", scope: REQUIRED_CALENDAR_SCOPE, ...o });
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const c = { url: String(input), form: new URLSearchParams(String(init?.body ?? "")) };
  googleCalls.push(c);
  return google(c);
}) as FetchLike;
const exchangeCalls = () => googleCalls.filter((c) => c.url === GOOGLE_TOKEN_URL);
const revokeCalls = () => googleCalls.filter((c) => c.url === GOOGLE_REVOKE_URL);

async function build(options: CalendarRoutesOptions): Promise<FastifyInstance> {
  const a = Fastify({ logger: false });
  await a.register(authRoutes);
  await a.register(calendarRoutes, options);
  await a.ready();
  return a;
}
const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const login = async (a: FastifyInstance, email: string) => JSON.parse((await a.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: "ValidPass123" } })).body).data.token as string;
const connect = async (token: string, a: FastifyInstance = app) => {
  const r = await a.inject({ method: "GET", url: "/api/calendar/connect", headers: auth(token) });
  const url = new URL(JSON.parse(r.body).data.url);
  return { r, url, state: url.searchParams.get("state")!, challenge: url.searchParams.get("code_challenge")! };
};
const callback = (query: string, a: FastifyInstance = app) => a.inject({ method: "GET", url: `/api/calendar/oauth/callback?${query}` });
const loc = (r: { headers: Record<string, unknown> }) => String(r.headers.location ?? "");
const connRow = (userId: string) => prisma.calendarConnection.findUnique({ where: { userId } });
const leakDump: string[] = []; // every Location header and response body seen, checked for secrets at the end

async function cleanup() {
  await prisma.calendarConnection.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.calendarOAuthState.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
}
async function resetData() {
  await prisma.calendarConnection.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.calendarOAuthState.deleteMany({ where: { user: { email: { startsWith: P } } } });
  googleCalls = [];
  google = () => new Response("{}", { status: 200 });
}

async function runTests() {
  console.log("\n🧪 AUTHENTICATION AND ROLES");
  for (const [method, url] of [["GET", "/api/calendar/connect"], ["GET", "/api/calendar/connection"], ["DELETE", "/api/calendar/connection"]] as const) {
    assert((await app.inject({ method, url })).statusCode === 401, `1. Unauthenticated ${method} ${url} returns 401`);
    assert((await app.inject({ method, url, headers: auth("not.a.token") })).statusCode === 401, `1b. Invalid token on ${method} ${url} returns 401`);
  }
  const unauthCb = await callback("state=abc");
  assert(unauthCb.statusCode === 302, "1c. The OAuth callback is reachable without a Bearer token (it redirects, never 401)");
  for (const [method, url] of [["GET", "/api/calendar/connect"], ["GET", "/api/calendar/connection"], ["DELETE", "/api/calendar/connection"]] as const) {
    assert((await app.inject({ method, url, headers: auth(tokens.admin) })).statusCode === 403, `2. Admin gets 403 on ${method} ${url}`);
  }
  assert((await app.inject({ method: "GET", url: "/api/calendar/connection", headers: auth(tokens.patient) })).statusCode === 200, "2b. A patient can read their own status");
  assert((await app.inject({ method: "GET", url: "/api/calendar/connection", headers: auth(tokens.doctor) })).statusCode === 200, "2c. A doctor can read their own status");

  console.log("\n🧪 CONNECT");
  await resetData();
  const c = await connect(tokens.patient);
  const body = JSON.parse(c.r.body);
  assert(c.r.statusCode === 200 && Object.keys(body).join() === "data" && Object.keys(body.data).join() === "url", "3. Returns exactly { data: { url } }");
  const q = c.url.searchParams;
  assert(`${c.url.origin}${c.url.pathname}` === "https://accounts.google.com/o/oauth2/v2/auth" && q.get("client_id") === CONFIG.clientId && q.get("redirect_uri") === CONFIG.redirectUri, "3b. Google's authorization URL with the configured client and redirect URI");
  assert(q.get("scope") === REQUIRED_CALENDAR_SCOPE && q.get("access_type") === "offline" && q.get("prompt") === "consent" && q.get("include_granted_scopes") === "true" && q.get("response_type") === "code", "3c. Calendar scope, offline access, consent prompt");
  assert(q.get("code_challenge_method") === "S256" && q.get("code_challenge")!.length === 43, "3d. PKCE S256 challenge");
  const stored = await prisma.calendarOAuthState.findMany({ where: { userId: ids.patient } });
  assert(stored.length === 1 && stored[0].stateHash === hashOAuthState(c.state) && !JSON.stringify(stored).includes(c.state), "3e. The state is stored only as a hash, bound to the signed-in user");
  assert(!c.r.body.includes(stored[0].stateHash) && !c.r.body.includes(stored[0].encryptedCodeVerifier) && !c.r.body.includes(CONFIG.clientSecret), "3f. The response exposes no state hash, verifier record or client secret");
  const dc = await connect(tokens.doctor);
  assert(dc.r.statusCode === 200 && dc.state !== c.state, "3g. A doctor can start a connection too, with a different state");
  const unconfiguredApp = await build({ googleConfig: null, fetchImpl: fakeFetch, frontendUrl: FRONT });
  const nc = await unconfiguredApp.inject({ method: "GET", url: "/api/calendar/connect", headers: auth(tokens.patient) });
  assert(nc.statusCode === 503 && JSON.parse(nc.body).error.code === "CALENDAR_NOT_CONFIGURED", "3h. Without Google configuration: 503 CALENDAR_NOT_CONFIGURED");

  console.log("\n🧪 CALLBACK: SUCCESS");
  await resetData();
  google = (call) => (call.url === GOOGLE_TOKEN_URL ? reply(200, tokenBody()) : reply(200, {}));
  const ok = await connect(tokens.patient);
  const cb = await callback(`code=${encodeURIComponent(CODE)}&state=${ok.state}`);
  leakDump.push(loc(cb), cb.body);
  assert(cb.statusCode === 302 && loc(cb) === `${FRONT}/patient?calendar=connected`, "4. A patient is redirected to /patient?calendar=connected");
  assert(cb.headers["cache-control"] === "no-store" && cb.headers["referrer-policy"] === "no-referrer", "4b. The redirect is not cacheable and sends no Referer");
  const ex = exchangeCalls();
  assert(ex.length === 1 && ex[0].form.get("code") === CODE && sha256b64url(ex[0].form.get("code_verifier")!) === ok.challenge, "4c. The code was exchanged once, with the PKCE verifier matching the challenge sent in the URL");
  const row = (await connRow(ids.patient))!;
  assert(decryptToken(row.encryptedAccessToken, KEY, `calendar-access-token:${ids.patient}`) === ACCESS && decryptToken(row.encryptedRefreshToken, KEY, `calendar-refresh-token:${ids.patient}`) === REFRESH, "4d. The tokens were stored encrypted for the initiating user");
  assert(!JSON.stringify(row).includes("fake-route") && row.isConnected && row.userId === ids.patient, "4e. No plaintext tokens in the database row");
  assert(!loc(cb).includes(CODE) && !loc(cb).includes(ok.state) && !loc(cb).includes("fake") && !cb.body.includes(ACCESS), "4f. The redirect carries no code, state or token");
  const dOk = await connect(tokens.doctor);
  const dCb = await callback(`code=${CODE}&state=${dOk.state}`);
  leakDump.push(loc(dCb));
  assert(loc(dCb) === `${FRONT}/doctor?calendar=connected` && (await connRow(ids.doctor)) !== null, "4g. A doctor is redirected to /doctor?calendar=connected and gets their own connection");
  const st = await app.inject({ method: "GET", url: "/api/calendar/connection", headers: auth(tokens.patient) });
  leakDump.push(st.body);
  const stBody = JSON.parse(st.body).data;
  assert(stBody.connected === true && stBody.isConnected === true && stBody.disconnectedReason === null && Object.keys(stBody).sort().join() === "connected,createdAt,disconnectedReason,isConnected,updatedAt", "5. Status shows only the safe fields");
  assert(!/fake|token|v1:|encrypted/i.test(st.body), "5b. The status response contains no token material");
  assert(JSON.parse((await app.inject({ method: "GET", url: "/api/calendar/connection", headers: auth(tokens.patient2) })).body).data.connected === false, "5c. Another user's status is independent (disconnected, consistent shape)");

  console.log("\n🧪 CALLBACK: DENIED AND GOOGLE ERRORS");
  await resetData();
  const den = await connect(tokens.patient);
  const denied = await callback(`error=access_denied&state=${den.state}`);
  leakDump.push(loc(denied));
  assert(loc(denied) === `${FRONT}/patient?calendar=denied` && googleCalls.length === 0 && (await connRow(ids.patient)) === null, "6. access_denied: redirected with calendar=denied, nothing exchanged or stored");
  const replayDenied = await callback(`code=${CODE}&state=${den.state}`);
  assert(loc(replayDenied) === `${FRONT}/?calendar=error` && googleCalls.length === 0, "6b. The state was consumed by the denial and cannot be reused");
  const other = await connect(tokens.patient);
  const otherErr = await callback(`error=server_error&error_description=${encodeURIComponent("secret detail " + CODE)}&state=${other.state}`);
  assert(loc(otherErr) === `${FRONT}/patient?calendar=error` && !loc(otherErr).includes("secret") && !loc(otherErr).includes("server_error"), "6c. Other Google errors give a generic error redirect without the details");

  console.log("\n🧪 CALLBACK: INVALID STATES");
  await resetData();
  const good = await connect(tokens.patient);
  const flip = good.state.slice(0, 5) + (good.state[5] === "A" ? "B" : "A") + good.state.slice(6);
  const expiredState = await createOAuthState(ids.patient, { now: new Date(Date.now() - 11 * 60_000), key: KEY });
  const cases: Array<[string, string]> = [
    ["unknown state", `code=${CODE}&state=${randomBytes(32).toString("base64url")}`],
    ["tampered state", `code=${CODE}&state=${flip}`],
    ["expired state", `code=${CODE}&state=${expiredState.state}`],
    ["missing state", `code=${CODE}`],
    ["malformed state", `code=${CODE}&state=short`],
    ["repeated state parameter", `code=${CODE}&state=${good.state}&state=${good.state}`],
    ["empty request", ""],
  ];
  for (const [label, query] of cases) {
    const r = await callback(query);
    leakDump.push(loc(r));
    assert(r.statusCode === 302 && loc(r) === `${FRONT}/?calendar=error`, `7. ${label}: generic error redirect`);
  }
  assert(googleCalls.length === 0 && (await connRow(ids.patient)) === null, "7b. No code was exchanged and nothing was stored for any invalid state");
  google = () => reply(200, tokenBody());
  const first = await callback(`code=${CODE}&state=${good.state}`);
  const replay = await callback(`code=${CODE}&state=${good.state}`);
  assert(loc(first) === `${FRONT}/patient?calendar=connected` && loc(replay) === `${FRONT}/?calendar=error` && exchangeCalls().length === 1, "7c. A replayed state is rejected and the code is not exchanged a second time");

  console.log("\n🧪 CALLBACK: FAILED EXCHANGES");
  await resetData();
  google = () => reply(200, tokenBody());
  const base = await connect(tokens.patient);
  await callback(`code=${CODE}&state=${base.state}`);
  const snapshot = JSON.stringify(await connRow(ids.patient));
  const scenarios: Array<[string, (c: Call) => Response | Promise<Response>]> = [
    ["Google invalid_grant", () => reply(400, { error: "invalid_grant", error_description: `bad ${CODE}` })],
    ["Google server error", () => reply(500, "internal")],
    ["network failure", () => { throw new Error(`offline ${CODE}`); }],
    ["invalid token response", () => reply(200, { access_token: "" })],
    ["insufficient scope", () => reply(200, tokenBody({ scope: "openid email" }))],
  ];
  for (const [label, handler] of scenarios) {
    google = handler;
    const attempt = await connect(tokens.patient);
    const r = await callback(`code=${CODE}&state=${attempt.state}`);
    leakDump.push(loc(r), r.body);
    assert(loc(r) === `${FRONT}/patient?calendar=error`, `8. ${label}: generic error redirect for the user`);
    assert(JSON.stringify(await connRow(ids.patient)) === snapshot, `8b. ${label}: the existing connection is untouched`);
    const retry = await callback(`code=${CODE}&state=${attempt.state}`);
    assert(loc(retry) === `${FRONT}/?calendar=error`, `8c. ${label}: the state was consumed, a new attempt is required`);
  }
  await resetData();
  google = () => reply(200, tokenBody({ refresh_token: undefined }));
  const nr = await connect(tokens.doctor);
  const nrCb = await callback(`code=${CODE}&state=${nr.state}`);
  assert(loc(nrCb) === `${FRONT}/doctor?calendar=error` && (await connRow(ids.doctor)) === null, "8d. No refresh token on a first connection: error redirect and no connection is created");
  const miss = await connect(tokens.patient);
  const missCb = await callback(`state=${miss.state}`);
  assert(loc(missCb) === `${FRONT}/patient?calendar=error`, "8e. A valid state without a code gives an error redirect");

  console.log("\n🧪 REDIRECT SAFETY");
  await resetData();
  google = () => reply(200, tokenBody());
  const rs = await connect(tokens.patient);
  const evil = await callback(`code=${CODE}&state=${rs.state}&redirect=https://evil.test&redirect_uri=https://evil.test/x&next=//evil.test&returnTo=https://evil.test`);
  assert(loc(evil).startsWith(`${FRONT}/`) && !loc(evil).includes("evil.test"), "9. Redirect parameters in the callback query are ignored");
  const slashApp = await build({ googleConfig: CONFIG, fetchImpl: fakeFetch, frontendUrl: `${FRONT}/` });
  const sc = await connect(tokens.patient, slashApp);
  assert(loc(await callback(`code=${CODE}&state=${sc.state}`, slashApp)) === `${FRONT}/patient?calendar=connected`, "9b. A trailing slash on the frontend URL is handled");
  const adminState = await createOAuthState(ids.admin, { key: KEY });
  googleCalls = [];
  assert(loc(await callback(`code=${CODE}&state=${adminState.state}`)) === `${FRONT}/?calendar=error` && exchangeCalls().length === 0 && (await connRow(ids.admin)) === null, "9c. A state belonging to a non-patient/doctor user is rejected: no exchange, no connection, neutral page");

  console.log("\n🧪 DISCONNECT");
  await resetData();
  google = (c) => (c.url === GOOGLE_TOKEN_URL ? reply(200, tokenBody()) : reply(200, {}));
  const dc1 = await connect(tokens.patient);
  await callback(`code=${CODE}&state=${dc1.state}`);
  googleCalls = [];
  const del = await app.inject({ method: "DELETE", url: "/api/calendar/connection", headers: auth(tokens.patient) });
  assert(del.statusCode === 200 && JSON.parse(del.body).data.disconnected === true && (await connRow(ids.patient)) === null, "10. DELETE removes the connection and reports success");
  assert(revokeCalls().length === 1 && revokeCalls()[0].form.get("token") === REFRESH, "10b. The refresh token was revoked at Google");
  const del2 = await app.inject({ method: "DELETE", url: "/api/calendar/connection", headers: auth(tokens.patient) });
  assert(del2.statusCode === 200 && revokeCalls().length === 1, "10c. Disconnecting again succeeds without another revocation");
  const dc2 = await connect(tokens.patient);
  await callback(`code=${CODE}&state=${dc2.state}`);
  googleCalls = [];
  google = () => { throw new Error(`network down ${REFRESH}`); };
  const warned: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => { warned.push(a.map(String).join(" ")); };
  const del3 = await app.inject({ method: "DELETE", url: "/api/calendar/connection", headers: auth(tokens.patient) });
  console.warn = origWarn;
  leakDump.push(del3.body, ...warned);
  assert(del3.statusCode === 200 && (await connRow(ids.patient)) === null, "10d. A revocation network failure still returns success and removes the local credentials");
  assert(warned.length === 1 && !warned[0].includes("fake") && !warned[0].includes(REFRESH), "10e. A single sanitized warning was logged");
  await prisma.calendarConnection.create({ data: { userId: ids.doctor, encryptedAccessToken: "v1:x:y:z", encryptedRefreshToken: "v1:x:y:z", tokenExpiry: new Date() } });
  googleCalls = [];
  const del4 = await unconfiguredApp.inject({ method: "DELETE", url: "/api/calendar/connection", headers: auth(tokens.doctor) });
  assert(del4.statusCode === 200 && (await connRow(ids.doctor)) === null && googleCalls.length === 0, "10f. Without Google configuration, local credentials can still be removed (no Google call)");

  console.log("\n🧪 NO SECRET LEAKS");
  const secrets = [CODE, ACCESS, REFRESH, CONFIG.clientSecret, "fake-route", "invalid_grant"];
  const joined = leakDump.join("\n");
  assert(leakDump.length > 10 && secrets.every((s) => !joined.includes(s)), "11. No redirect, response body or warning contained a code, token, client secret or Google error detail");
}

async function main() {
  OUT.log("══════════════════════════════════════════════════");
  OUT.log("  Calendar OAuth Route Tests");
  OUT.log("══════════════════════════════════════════════════");
  try {
    await cleanup();
    const hash = await hashPassword("ValidPass123");
    const mk = async (name: string, role: "PATIENT" | "DOCTOR" | "ADMIN") =>
      (await prisma.user.create({ data: { email: `${P}${name}@t.dev`, passwordHash: hash, firstName: name, lastName: "T", role } })).id;
    ids = { patient: await mk("pat", "PATIENT"), doctor: await mk("doc", "DOCTOR"), admin: await mk("admin", "ADMIN"), patient2: await mk("pat2", "PATIENT") };
    app = await build({ googleConfig: CONFIG, fetchImpl: fakeFetch, frontendUrl: FRONT });
    tokens = { patient: await login(app, `${P}pat@t.dev`), doctor: await login(app, `${P}doc@t.dev`), admin: await login(app, `${P}admin@t.dev`), patient2: await login(app, `${P}pat2@t.dev`) };
    await runTests();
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
