/**
 * GoogleCalendarProvider and retry-policy tests. A fake fetch answers every
 * request: nothing here contacts Google, and all tokens are fake.
 * Run: pnpm --filter @healthcare/api test:google-calendar-provider
 */
import { randomUUID } from "node:crypto";
import { GoogleCalendarProvider, GoogleCalendarApiError } from "../src/calendar/google.provider.js";
import { deterministicGoogleEventId, type CalendarEventData } from "../src/calendar/calendar.provider.js";
import {
  calendarBackoffMs,
  isCalendarOperationDue,
  isRetryExhausted,
  describeCalendarError,
  MAX_CALENDAR_ATTEMPTS,
} from "../src/calendar/calendar.retry.js";
import { GoogleOAuthError, type FetchLike } from "../src/calendar/google-oauth.client.js";
import { TokenEncryptionError } from "../src/calendar/token-encryption.js";
import { CalendarConnectionError } from "../src/calendar/calendar-connection.service.js";

const OUT = { log: console.log.bind(console), error: console.error.bind(console) };
let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { OUT.log(`  ✅ ${m}`); passed++; } else { OUT.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const TOKEN = "ya29.fake-token-one";
const TOKEN2 = "ya29.fake-token-two";
const EVENT_ID = deterministicGoogleEventId("11111111-2222-3333-4444-555555555555");
const DATA: CalendarEventData = {
  eventId: EVENT_ID,
  summary: "Medical Appointment - Dr. Rao",
  startDateTime: "2026-10-12T09:00:00",
  endDateTime: "2026-10-12T09:30:00",
  description: "Healthcare appointment",
};
const BASE = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

interface Call { method: string; url: string; auth: string; body: any }
function fakeFetch(handler: (c: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const c: Call = { method: String(init?.method), url: String(input), auth: String((init?.headers as Record<string, string>)?.Authorization ?? ""), body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(c);
    return handler(c, calls.length);
  }) as FetchLike;
  return { impl, calls };
}
const res = (status: number, body: unknown = {}) => (status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
const errOf = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return e; } };

async function main() {
  const logged: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  const quiet = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  for (const k of ["log", "warn", "error", "info"] as const) console[k] = quiet;
  const say = (t: string) => OUT.log(t);

  say("\n🧪 DETERMINISTIC EVENT IDS");
  const uuid = randomUUID();
  const id1 = deterministicGoogleEventId(uuid);
  assert(/^[0-9a-f]{64}$/.test(id1) && /^[a-v0-9]{5,1024}$/.test(id1), "1. A 64-character SHA-256 hex digest, valid base32hex (a-v, 0-9) and within Google's length limits");
  assert(!id1.includes("-") && !id1.includes(uuid), "1b. Never the raw UUID (hyphens are not allowed by Google)");
  assert(deterministicGoogleEventId(uuid) === id1 && deterministicGoogleEventId(randomUUID()) !== id1, "1c. Stable for the same CalendarEvent, different for another");

  say("\n🧪 CREATE");
  const ok = fakeFetch((c) => res(200, { id: c.body.id, status: "confirmed" }));
  const created = await new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: ok.impl, timeZone: "Asia/Kolkata" }).createEvent(DATA);
  const c0 = ok.calls[0];
  assert(c0.method === "POST" && c0.url === BASE && c0.auth === `Bearer ${TOKEN}`, "2. POSTs to the primary calendar with the user's bearer token");
  assert(c0.body.id === EVENT_ID && created === EVENT_ID, "2b. Sends the deterministic id and returns it");
  assert(c0.body.start.dateTime === "2026-10-12T09:00:00" && c0.body.end.dateTime === "2026-10-12T09:30:00", "2c. The local wall-clock times are sent unchanged (no offset conversion)");
  assert(c0.body.start.timeZone === "Asia/Kolkata" && c0.body.end.timeZone === "Asia/Kolkata", "2d. Both start and end carry the clinic IANA time zone");
  assert(!JSON.stringify(c0.body).includes("UTC") && !/[Zz]$|[+-]\d\d:\d\d$/.test(c0.body.start.dateTime), "2e. Nothing is labelled UTC and no offset is appended");
  assert(c0.body.summary === DATA.summary && c0.body.description === "Healthcare appointment" && !JSON.stringify(c0.body).includes(TOKEN), "2f. Generic title and description; no token in the body");
  const ny = fakeFetch((c) => res(200, { id: c.body.id }));
  await new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: ny.impl, timeZone: "America/New_York" }).createEvent(DATA);
  assert(ny.calls[0].body.start.timeZone === "America/New_York", "2g. The configured clinic time zone is used");
  const dflt = fakeFetch((c) => res(200, { id: c.body.id }));
  await new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: dflt.impl }).createEvent(DATA);
  assert(dflt.calls[0].body.start.timeZone === "Asia/Kolkata", "2h. Without configuration the time zone defaults to Asia/Kolkata");
  const dup = fakeFetch(() => res(409, { error: { message: "The requested identifier already exists." } }));
  assert((await new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: dup.impl }).createEvent(DATA)) === EVENT_ID, "3. HTTP 409 for the same deterministic id counts as a successful, idempotent create");
  const dupNoId = await errOf(new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: dup.impl }).createEvent({ ...DATA, eventId: undefined }));
  assert(dupNoId instanceof GoogleCalendarApiError && dupNoId.kind === "conflict", "3b. A conflict without a deterministic id is an error");

  say("\n🧪 ERRORS ARE CLASSIFIED AND SANITIZED");
  for (const [status, kind] of [[400, "bad_request"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "server_error"], [503, "server_error"]] as const) {
    const e = await errOf(new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: fakeFetch(() => res(status, { error: { message: `secret detail ${TOKEN}` } })).impl }).createEvent(DATA));
    assert(e instanceof GoogleCalendarApiError && e.kind === kind && e.status === status && !e.message.includes("secret") && !e.message.includes(TOKEN), `4. HTTP ${status} -> ${kind}, message carries no response body or token`);
  }
  const badBody = await errOf(new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: fakeFetch(() => res(200, { nope: 1 })).impl }).createEvent(DATA));
  assert(badBody instanceof GoogleCalendarApiError && badBody.kind === "invalid_response", "4b. A 200 without an event id is rejected");
  const net = await errOf(new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: (async () => { throw new Error(`down ${TOKEN}`); }) as FetchLike }).createEvent(DATA));
  assert(net instanceof GoogleCalendarApiError && net.kind === "network_error" && !net.message.includes(TOKEN), "4c. A network failure is reported without details");
  const never = (async (_u: string | URL | Request, init?: RequestInit) => new Promise<Response>((_r, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))))) as FetchLike;
  const slow = await errOf(new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: never, timeoutMs: 50 }).createEvent(DATA));
  assert(slow instanceof GoogleCalendarApiError && slow.kind === "timeout", "4d. An unanswered request times out");

  say("\n🧪 HTTP 401: REFRESH AND RETRY ONCE");
  let refreshes = 0;
  const unauthorizedOnce = fakeFetch((c) => (c.auth === `Bearer ${TOKEN}` ? res(401) : res(200, { id: c.body.id })));
  const p401 = new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: unauthorizedOnce.impl, refreshAccessToken: async () => { refreshes++; return TOKEN2; } });
  assert((await p401.createEvent(DATA)) === EVENT_ID && refreshes === 1 && unauthorizedOnce.calls.length === 2, "5. A 401 triggers one refresh and one retry, which succeeds");
  assert(unauthorizedOnce.calls[0].auth === `Bearer ${TOKEN}` && unauthorizedOnce.calls[1].auth === `Bearer ${TOKEN2}`, "5b. The retry uses the refreshed token");
  await p401.createEvent(DATA);
  assert(unauthorizedOnce.calls[2].auth === `Bearer ${TOKEN2}` && refreshes === 1, "5c. Later calls keep using the refreshed token (no further refresh)");
  refreshes = 0;
  const alwaysUnauthorized = fakeFetch(() => res(401));
  const e401 = await errOf(new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: alwaysUnauthorized.impl, refreshAccessToken: async () => { refreshes++; return TOKEN2; } }).createEvent(DATA));
  assert(e401 instanceof GoogleCalendarApiError && e401.kind === "unauthorized" && alwaysUnauthorized.calls.length === 2 && refreshes === 1, "5d. A second 401 is an error: exactly one refresh and two requests (never a loop)");
  const noRefresh = fakeFetch(() => res(401));
  const eNo = await errOf(new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: noRefresh.impl }).deleteEvent("abc"));
  assert(eNo instanceof GoogleCalendarApiError && eNo.kind === "unauthorized" && noRefresh.calls.length === 1, "5e. Without a refresh callback a 401 is reported after one request");
  const boom = new CalendarConnectionError("reauthorization_required");
  const eRef = await errOf(new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: fakeFetch(() => res(401)).impl, refreshAccessToken: async () => { throw boom; } }).createEvent(DATA));
  assert(eRef === boom, "5f. A refresh failure (for example a revoked grant) propagates unchanged");

  say("\n🧪 UPDATE");
  const upd = fakeFetch(() => res(200, {}));
  const updated = await new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: upd.impl, timeZone: "Asia/Kolkata" }).updateEvent("remote-1", DATA);
  assert(upd.calls.length === 1 && upd.calls[0].method === "PATCH" && upd.calls[0].url === `${BASE}/remote-1` && updated === undefined, "6. PATCHes the existing event and returns nothing");
  assert(upd.calls[0].body.start.timeZone === "Asia/Kolkata" && upd.calls[0].body.end.timeZone === "Asia/Kolkata" && upd.calls[0].body.start.dateTime === "2026-10-12T09:00:00", "6b. The update carries the clinic time zone on start and end");
  for (const missing of [404, 410]) {
    const rec = fakeFetch((c) => (c.method === "PATCH" ? res(missing) : res(200, { id: c.body.id })));
    const result = await new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: rec.impl }).updateEvent("legacy-id", DATA);
    assert(result === EVENT_ID && rec.calls.length === 2 && rec.calls[1].method === "POST" && rec.calls[1].body.id === EVENT_ID, `7. HTTP ${missing} on update: the event is recreated under the deterministic id and that id is returned`);
  }
  const restore = fakeFetch((c) => (c.method === "PATCH" && c.url.endsWith("/legacy-id") ? res(404) : c.method === "POST" ? res(409) : res(200, {})));
  const restored = await new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: restore.impl }).updateEvent("legacy-id", DATA);
  assert(restored === EVENT_ID && restore.calls.length === 3 && restore.calls[2].method === "PATCH" && restore.calls[2].url === `${BASE}/${EVENT_ID}` && restore.calls[2].body.status === "confirmed", "7b. A conflict while recreating is handled idempotently: the existing/deleted event is restored with status confirmed");
  const restoreFails = fakeFetch((c) => (c.method === "POST" ? res(409) : res(404)));
  assert((await errOf(new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: restoreFails.impl }).updateEvent("legacy-id", DATA))) instanceof GoogleCalendarApiError, "7c. If restoring also fails the error is reported");
  const upd500 = fakeFetch(() => res(500));
  assert((await errOf(new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: upd500.impl }).updateEvent("remote-1", DATA))) instanceof GoogleCalendarApiError && upd500.calls.length === 1, "7d. Other errors on update are reported without recreating");
  const noId = fakeFetch((c) => (c.method === "PATCH" ? res(404) : res(200, { id: c.body.id })));
  const fallbackId = await new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: noId.impl }).updateEvent("old-remote-id", { ...DATA, eventId: undefined });
  assert(fallbackId === "old-remote-id", "7e. Without a deterministic id the previous id is reused when recreating");

  say("\n🧪 DELETE");
  for (const status of [200, 204, 404, 410]) {
    const d = fakeFetch(() => res(status));
    await new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: d.impl }).deleteEvent("remote-1");
    assert(d.calls[0].method === "DELETE" && d.calls[0].url === `${BASE}/remote-1`, `8. HTTP ${status} on delete is success`);
  }
  assert((await errOf(new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: fakeFetch(() => res(500)).impl }).deleteEvent("remote-1"))) instanceof GoogleCalendarApiError, "8b. A server error on delete is reported");
  const delRefresh = fakeFetch((c) => (c.auth === `Bearer ${TOKEN}` ? res(401) : res(204)));
  await new GoogleCalendarProvider(TOKEN, "primary", { fetchImpl: delRefresh.impl, refreshAccessToken: async () => TOKEN2 }).deleteEvent("remote-1");
  assert(delRefresh.calls.length === 2, "8c. Delete also refreshes and retries once on 401");

  say("\n🧪 RETRY POLICY");
  const minutes = [1, 2, 3, 4, 5, 6, 7, 8].map((k) => calendarBackoffMs(k) / 60_000);
  assert(minutes.join() === "2,4,8,16,32,60,60,60" && MAX_CALENDAR_ATTEMPTS === 8, "9. Backoff after each failure: 2, 4, 8, 16, 32, then capped at 60 minutes; 8 attempts maximum");
  const t = new Date("2026-10-12T10:00:00Z");
  assert(isCalendarOperationDue({ retryCount: 0, lastSyncAt: null }, t) && isCalendarOperationDue({ retryCount: 3, lastSyncAt: null }, t), "9b. A fresh operation is due immediately");
  assert(!isCalendarOperationDue({ retryCount: 1, lastSyncAt: t }, new Date(t.getTime() + 2 * 60_000 - 1)) && isCalendarOperationDue({ retryCount: 1, lastSyncAt: t }, new Date(t.getTime() + 2 * 60_000)), "9c. Due exactly when the backoff has elapsed");
  assert(!isRetryExhausted(7) && isRetryExhausted(8) && isRetryExhausted(9), "9d. Exhausted from the 8th failed attempt");
  const msgs = [
    describeCalendarError("create", new GoogleCalendarApiError("server_error", 503)),
    describeCalendarError("update", new GoogleOAuthError("network_error")),
    describeCalendarError("delete", new TokenEncryptionError("secret key material")),
    describeCalendarError("create", new Error(`raw message with ${TOKEN}`)),
  ];
  assert(msgs[0] === "[create] Google Calendar request failed (server_error 503)" && msgs[1] === "[update] Google token refresh failed (network_error)" && msgs[2].startsWith("[delete]") && msgs[3] === "[create] unexpected error", "9e. Stored errors name the operation and carry only a safe description");
  assert(!msgs.join(" ").includes(TOKEN) && !msgs.join(" ").includes("secret key material"), "9f. ...never raw messages or token material");

  Object.assign(console, orig);
  say("\n🧪 LOGGING");
  assert(logged.length === 0, "10. Nothing was written to the console by any provider or policy operation");

  say(`\n══════════════════════════════════════════════════`);
  say(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length) failures.forEach((f) => say(`    - ${f}`));
  say("══════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}
main();
