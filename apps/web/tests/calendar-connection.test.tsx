/**
 * Google Calendar connection UI tests (logic + every rendered state).
 *
 * Run: pnpm --filter @healthcare/web test
 * (the web package has no test runner; this reuses the API package's tsx, like the API's script tests)
 */

import React from "react"; // tests/ is outside the tsconfig include, so tsx uses the classic JSX transform here
import { renderToStaticMarkup } from "react-dom/server";
import CalendarConnectionView, { type CalendarConnectionViewState } from "../src/components/CalendarConnectionView";
import {
  parseStatus,
  isSafeGoogleUrl,
  fetchStatus,
  connectFlow,
  disconnectFlow,
  noticeFromSearch,
  DISCONNECT_CONFIRMATION,
  STATUS_URL,
  CONNECT_URL,
  type CalendarApi,
  type ApiResult,
} from "../src/components/calendarConnection.logic";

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

const CONSENT_URL = "https://accounts.google.com/o/oauth2/v2/auth?client_id=fake&state=abc";
const ok = (data: unknown): ApiResult => ({ data, error: null });
const err = (message: string, code = "ERR"): ApiResult => ({ data: null, error: { code, message } });
const CONNECTED = { connected: true, isConnected: true, disconnectedReason: null };
const NOT_CONNECTED = { connected: false, isConnected: false, disconnectedReason: null };
const REVOKED = { connected: true, isConnected: false, disconnectedReason: "reauthorization_required" };

/** Fake API client that records calls and answers from a script. */
function fakeApi(handlers: { get?: (url: string) => ApiResult | Promise<ApiResult>; del?: () => ApiResult | Promise<ApiResult> }) {
  const calls: string[] = [];
  const api: CalendarApi = {
    get: async (url) => { calls.push(`GET ${url}`); return handlers.get ? handlers.get(url) : ok(NOT_CONNECTED); },
    delete: async (url) => { calls.push(`DELETE ${url}`); return handlers.del ? handlers.del() : ok({ disconnected: true }); },
  };
  return { api, calls };
}

const noop = () => {};
function render(state: Partial<CalendarConnectionViewState>) {
  const full: CalendarConnectionViewState = { phase: "loaded", status: null, busy: null, notice: null, ...state };
  return renderToStaticMarkup(<CalendarConnectionView state={full} onConnect={noop} onDisconnect={noop} onRetry={noop} />);
}

async function testParsing() {
  console.log("\n🧪 A. STATUS AND URL PARSING");
  assert(JSON.stringify(parseStatus(CONNECTED)) === JSON.stringify({ connected: true, needsReconnect: false }), "1. Connected payload is connected");
  assert(JSON.stringify(parseStatus(NOT_CONNECTED)) === JSON.stringify({ connected: false, needsReconnect: false }), "2. No connection is not connected and needs no reconnect");
  assert(JSON.stringify(parseStatus(REVOKED)) === JSON.stringify({ connected: false, needsReconnect: true }), "3. Revoked connection needs reconnect");
  assert(parseStatus(null) === null && parseStatus("x") === null && parseStatus(undefined) === null, "4. Malformed payloads are rejected");
  const leaky = parseStatus({ ...CONNECTED, accessToken: "ya29.secret", refreshToken: "1//secret", clientSecret: "s" });
  assert(Object.keys(leaky!).sort().join() === "connected,needsReconnect", "5. Only non-sensitive fields are kept from a payload");
  assert(isSafeGoogleUrl(CONSENT_URL), "6. Google consent URL is accepted");
  assert(!isSafeGoogleUrl("http://accounts.google.com/o/oauth2/v2/auth"), "7. Non-HTTPS URL is rejected");
  assert(!isSafeGoogleUrl("https://evil.example.com/o/oauth2/v2/auth"), "8. Non-Google host is rejected");
  assert(!isSafeGoogleUrl("javascript:alert(1)") && !isSafeGoogleUrl("not a url") && !isSafeGoogleUrl(undefined) && !isSafeGoogleUrl(42), "9. Script, garbage and non-string values are rejected");
  assert(noticeFromSearch("?calendar=connected")?.type === "success", "10a. Callback 'connected' gives a success notice");
  assert(noticeFromSearch("?calendar=denied")?.type === "error" && noticeFromSearch("?calendar=error")?.type === "error", "10b. Callback 'denied' and 'error' give error notices");
  assert(noticeFromSearch("") === null && noticeFromSearch("?calendar=other") === null, "10c. No or unknown callback result gives no notice");
}

async function testStatus() {
  console.log("\n🧪 B. LOADING STATUS");
  const connected = fakeApi({ get: () => ok(CONNECTED) });
  const r1 = await fetchStatus(connected.api, "t");
  assert(r1.ok && r1.status.connected && connected.calls.join() === `GET ${STATUS_URL}`, "1. Connected status loads from GET /api/calendar/connection");
  const none = await fetchStatus(fakeApi({ get: () => ok(NOT_CONNECTED) }).api, "t");
  assert(none.ok && !none.status.connected && !none.status.needsReconnect, "2. Disconnected status loads");
  const revoked = await fetchStatus(fakeApi({ get: () => ok(REVOKED) }).api, "t");
  assert(revoked.ok && revoked.status.needsReconnect, "3. Revoked status loads as needs-reconnect");
  const apiErr = await fetchStatus(fakeApi({ get: () => err("Authentication required", "UNAUTHORIZED") }).api, "t");
  assert(!apiErr.ok && apiErr.message === "Authentication required", "4. API error is returned as a message");
  const thrown = await fetchStatus({ get: async () => { throw new Error("secret internal detail"); }, delete: async () => ok({}) }, "t");
  assert(!thrown.ok && !thrown.message.includes("secret internal detail"), "5. Network failure gives a generic message and never throws");
  const bad = await fetchStatus(fakeApi({ get: () => ok(null) }).api, "t");
  assert(!bad.ok, "6. Malformed status response is an error");
}

async function testConnect() {
  console.log("\n🧪 C. CONNECT FLOW");
  const f = fakeApi({ get: () => ok({ url: CONSENT_URL }) });
  const redirected: string[] = [];
  const r1 = await connectFlow(f.api, "t", (u) => redirected.push(u));
  assert(r1.ok && redirected.length === 1 && redirected[0] === CONSENT_URL && f.calls.join() === `GET ${CONNECT_URL}`, "1. Calls GET /api/calendar/connect and redirects to data.url");

  const notConfigured = fakeApi({ get: () => err("Google Calendar integration is not configured", "CALENDAR_NOT_CONFIGURED") });
  const r2 = await connectFlow(notConfigured.api, "t", (u) => redirected.push(u));
  assert(!r2.ok && r2.message.includes("not configured") && redirected.length === 1, "2. API error is shown and no redirect happens");

  const noUrl = await connectFlow(fakeApi({ get: () => ok({}) }).api, "t", (u) => redirected.push(u));
  assert(!noUrl.ok && redirected.length === 1, "3. Response without a URL fails without redirecting");

  const badUrl = await connectFlow(fakeApi({ get: () => ok({ url: "javascript:alert(1)" }) }).api, "t", (u) => redirected.push(u));
  assert(!badUrl.ok && redirected.length === 1, "4. Unsafe URL is refused without redirecting");

  const thrown = await connectFlow({ get: async () => { throw new Error("boom"); }, delete: async () => ok({}) }, "t", (u) => redirected.push(u));
  assert(!thrown.ok && redirected.length === 1, "5. Network failure fails without redirecting or throwing");
}

async function testDisconnect() {
  console.log("\n🧪 D. DISCONNECT FLOW");
  let asked = "";
  const cancelled = fakeApi({});
  const r1 = await disconnectFlow(cancelled.api, "t", (m) => { asked = m; return false; });
  assert(!r1.ok && r1.cancelled === true && cancelled.calls.length === 0 && asked === DISCONNECT_CONFIRMATION, "1. Confirmation is requested and declining makes no API call");

  let connected = true;
  const f = fakeApi({
    get: () => ok(connected ? CONNECTED : NOT_CONNECTED),
    del: () => { connected = false; return ok({ disconnected: true }); },
  });
  const r2 = await disconnectFlow(f.api, "t", () => true);
  assert(r2.ok && f.calls.join() === `DELETE ${STATUS_URL},GET ${STATUS_URL}`, "2. Confirmed disconnect calls DELETE then refreshes status");
  assert(r2.ok && r2.status !== null && !r2.status.connected, "3. Refreshed status shows disconnected");

  const failing = fakeApi({ del: () => err("Failed to disconnect Google Calendar", "INTERNAL_ERROR") });
  const r4 = await disconnectFlow(failing.api, "t", () => true);
  assert(!r4.ok && !r4.cancelled && r4.message.includes("Failed to disconnect") && failing.calls.join() === `DELETE ${STATUS_URL}`, "4. Failed DELETE reports the error and does not refresh");

  const refreshFails = fakeApi({ get: () => err("down") });
  const r5 = await disconnectFlow(refreshFails.api, "t", () => true);
  assert(r5.ok && r5.status === null, "5. Successful DELETE with a failed refresh still succeeds (status reloaded by the caller)");

  const thrown = await disconnectFlow({ get: async () => ok(CONNECTED), delete: async () => { throw new Error("boom"); } }, "t", () => true);
  assert(!thrown.ok && !thrown.cancelled, "6. Network failure on DELETE is handled");
}

async function testRendering() {
  console.log("\n🧪 E. RENDERED STATES");
  const loading = render({ phase: "loading" });
  assert(loading.includes("Checking Google Calendar connection") && !loading.includes("Connect Google Calendar") && !loading.includes("Disconnect"), "1. Loading shows a loading message and no actions");

  const disconnected = render({ status: { connected: false, needsReconnect: false } });
  assert(disconnected.includes("Connect Google Calendar") && disconnected.includes("Not connected") && !disconnected.includes(">Disconnect<"), "2. Disconnected shows the Connect button only");

  const connected = render({ status: { connected: true, needsReconnect: false } });
  assert(connected.includes(">Disconnect<") && connected.includes("Connected") && !connected.includes("Connect Google Calendar"), "3. Connected shows the state and a Disconnect button only");

  const revoked = render({ status: { connected: false, needsReconnect: true } });
  assert(revoked.includes("Reconnect needed") && revoked.includes("Connect Google Calendar"), "4. Revoked access offers reconnecting");

  const errored = render({ phase: "error", notice: { type: "error", text: "Could not load Google Calendar status." } });
  assert(errored.includes("Could not load Google Calendar status.") && errored.includes("Try again") && errored.includes("alert-error"), "5. Load error shows the message and a retry button");

  const connectError = render({ status: { connected: false, needsReconnect: false }, notice: { type: "error", text: "Google Calendar integration is not configured" } });
  assert(connectError.includes("not configured") && connectError.includes("Connect Google Calendar"), "6. Connect error is shown and the button stays available");

  const success = render({ status: { connected: false, needsReconnect: false }, notice: { type: "success", text: "Google Calendar disconnected." } });
  assert(success.includes("alert-success") && success.includes("disconnected."), "7. Success notice is shown");

  const connecting = render({ status: { connected: false, needsReconnect: false }, busy: "connecting" });
  assert(connecting.includes("Redirecting") && /<button[^>]*disabled/.test(connecting), "8. Connecting disables the button");

  const disconnecting = render({ status: { connected: true, needsReconnect: false }, busy: "disconnecting" });
  assert(disconnecting.includes("Disconnecting") && /<button[^>]*disabled/.test(disconnecting), "9. Disconnecting disables the button");

  const all = [loading, disconnected, connected, revoked, errored, connectError, success, connecting, disconnecting].join("\n");
  assert(!/ya29\.|1\/\/|GOCSPX|access.?token|refresh.?token|client.?secret/i.test(all), "10. No token or secret wording appears in any state");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Google Calendar Connection UI Tests");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    await testParsing();
    await testStatus();
    await testConnect();
    await testDisconnect();
    await testRendering();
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
