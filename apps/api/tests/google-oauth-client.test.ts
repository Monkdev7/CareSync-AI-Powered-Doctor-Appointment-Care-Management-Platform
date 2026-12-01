/**
 * Google OAuth client tests. A fake fetch answers every request: nothing here
 * contacts Google, and all credentials are fake.
 * Run: pnpm --filter @healthcare/api test:google-oauth-client
 */
import { randomBytes, createHash } from "node:crypto";
import {
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  refreshAccessToken,
  revokeGoogleToken,
  GoogleOAuthError,
  GOOGLE_AUTH_URL,
  GOOGLE_TOKEN_URL,
  GOOGLE_REVOKE_URL,
  REQUIRED_CALENDAR_SCOPE,
  type FetchLike,
} from "../src/calendar/google-oauth.client.js";
import { generatePkce } from "../src/calendar/oauth-state.js";

let passed = 0;
let failed = 0;
const failures: string[] = [];
// The test's own output must bypass the console capture used to prove the client never logs
const OUT = { log: console.log.bind(console), error: console.error.bind(console) };
function assert(c: boolean, m: string) { if (c) { OUT.log(`  ✅ ${m}`); passed++; } else { OUT.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const CONFIG = {
  clientId: "fake-client-id.apps.googleusercontent.com",
  clientSecret: "GOCSPX-fake-client-secret-value",
  redirectUri: "https://caresync-api.example.test/api/calendar/oauth/callback",
  encryptionKey: randomBytes(32),
};
const CODE = "4/0AfakeAuthorizationCode-xyz";
const VERIFIER = "fake-pkce-verifier-0123456789-abcdefghijklmnopqrstuv";
const ACCESS = "ya29.fake-access-token-aaaaaaaaaaaa";
const REFRESH = "1//fake-refresh-token-bbbbbbbbbbbb";
const SECRETS = [CODE, VERIFIER, ACCESS, REFRESH, CONFIG.clientSecret];

interface Recorded { url: string; method?: string; headers: Record<string, string>; form: URLSearchParams }
function fakeFetch(handler: (call: Recorded) => Response | Promise<Response>) {
  const calls: Recorded[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Recorded = {
      url: String(input),
      method: init?.method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      form: new URLSearchParams(String(init?.body ?? "")),
    };
    calls.push(call);
    return handler(call);
  }) as FetchLike;
  return { impl, calls };
}
const reply = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const goodToken = (extra: Record<string, unknown> = {}) => ({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 3599, token_type: "Bearer", scope: REQUIRED_CALENDAR_SCOPE, ...extra });
const errorOf = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return e as GoogleOAuthError; } };
const sha256b64url = (s: string) => createHash("sha256").update(s, "ascii").digest("base64url");

async function main() {
  // Capture all console output to prove nothing sensitive is ever logged
  const logged: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  const capture = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  const say = (...a: unknown[]) => orig.log(...a);

  say("\n🧪 AUTHORIZATION URL");
  const pkce = generatePkce();
  const url = new URL(buildAuthorizationUrl(CONFIG, { state: "STATE_VALUE_123", codeChallenge: pkce.challenge }));
  const q = url.searchParams;
  assert(`${url.origin}${url.pathname}` === GOOGLE_AUTH_URL, "1. Uses Google's authorization endpoint");
  assert(q.get("response_type") === "code" && q.get("client_id") === CONFIG.clientId, "1b. response_type=code and the configured client id");
  assert(q.get("redirect_uri") === CONFIG.redirectUri, "1c. The configured redirect URI");
  assert(q.get("scope") === "https://www.googleapis.com/auth/calendar.events.owned" && REQUIRED_CALENDAR_SCOPE === q.get("scope"), "1d. Requests only the calendar.events.owned scope");
  assert(q.get("access_type") === "offline" && q.get("prompt") === "consent" && q.get("include_granted_scopes") === "true", "1e. Offline access, forced consent, include_granted_scopes");
  assert(q.get("state") === "STATE_VALUE_123", "1f. The state is passed through");
  assert(q.get("code_challenge") === pkce.challenge && q.get("code_challenge_method") === "S256" && pkce.challenge === sha256b64url(pkce.verifier), "1g. PKCE S256 challenge, derived from the verifier");
  assert(!url.toString().includes(CONFIG.clientSecret) && !q.has("client_secret") && !q.has("code_verifier"), "1h. The URL contains neither the client secret nor the verifier");

  say("\n🧪 AUTHORIZATION CODE EXCHANGE");
  for (const k of ["log", "warn", "error", "info"] as const) console[k] = capture;
  const ok = fakeFetch(() => reply(200, goodToken()));
  const tokens = await exchangeAuthorizationCode(CONFIG, { code: CODE, codeVerifier: VERIFIER }, { fetchImpl: ok.impl });
  const call = ok.calls[0];
  assert(call.url === GOOGLE_TOKEN_URL && call.method === "POST" && call.headers["Content-Type"] === "application/x-www-form-urlencoded", "2. POSTs form data to the token endpoint");
  assert(call.form.get("grant_type") === "authorization_code" && call.form.get("code") === CODE, "2b. grant_type=authorization_code with the code");
  assert(call.form.get("code_verifier") === VERIFIER, "2c. The PKCE code verifier is sent");
  assert(call.form.get("redirect_uri") === CONFIG.redirectUri && call.form.get("client_id") === CONFIG.clientId && call.form.get("client_secret") === CONFIG.clientSecret, "2d. Redirect URI, client id and secret are sent");
  assert(tokens.accessToken === ACCESS && tokens.refreshToken === REFRESH && tokens.expiresInSeconds === 3599 && tokens.scopes.join() === REQUIRED_CALENDAR_SCOPE, "2e. A valid response is parsed (tokens, expiry, scopes)");
  const noRefresh = await exchangeAuthorizationCode(CONFIG, { code: CODE, codeVerifier: VERIFIER }, { fetchImpl: fakeFetch(() => reply(200, goodToken({ refresh_token: undefined }))).impl });
  assert(noRefresh.refreshToken === undefined, "2f. A response without a refresh token is accepted (the caller decides)");
  const multi = await exchangeAuthorizationCode(CONFIG, { code: CODE, codeVerifier: VERIFIER }, { fetchImpl: fakeFetch(() => reply(200, goodToken({ scope: `openid ${REQUIRED_CALENDAR_SCOPE}  email` }))).impl });
  assert(multi.scopes.length === 3 && multi.scopes.includes(REQUIRED_CALENDAR_SCOPE), "2g. Space-separated scopes are split");
  const noScope = await exchangeAuthorizationCode(CONFIG, { code: CODE, codeVerifier: VERIFIER }, { fetchImpl: fakeFetch(() => reply(200, goodToken({ scope: undefined }))).impl });
  assert(noScope.scopes.length === 0, "2h. A missing scope yields an empty list (the caller must reject it)");

  say("\n🧪 INVALID RESPONSES AND ERRORS");
  const bodies: Array<[string, unknown]> = [
    ["not JSON", "<html>oops</html>"],
    ["JSON array", []],
    ["null", "null"],
    ["missing access_token", goodToken({ access_token: undefined })],
    ["empty access_token", goodToken({ access_token: "" })],
    ["numeric access_token", goodToken({ access_token: 5 })],
    ["wrong token_type", goodToken({ token_type: "MAC" })],
    ["missing token_type", goodToken({ token_type: undefined })],
    ["expires_in zero", goodToken({ expires_in: 0 })],
    ["expires_in negative", goodToken({ expires_in: -10 })],
    ["expires_in string", goodToken({ expires_in: "3600" })],
    ["expires_in missing", goodToken({ expires_in: undefined })],
    ["empty refresh_token", goodToken({ refresh_token: "" })],
    ["non-string scope", goodToken({ scope: 7 })],
  ];
  for (const [label, body] of bodies) {
    const e = await errorOf(exchangeAuthorizationCode(CONFIG, { code: CODE, codeVerifier: VERIFIER }, { fetchImpl: fakeFetch(() => reply(200, body)).impl }));
    assert(e instanceof GoogleOAuthError && e.code === "invalid_response", `3. Invalid 200 response rejected: ${label}`);
  }
  const grant = await errorOf(exchangeAuthorizationCode(CONFIG, { code: CODE, codeVerifier: VERIFIER }, { fetchImpl: fakeFetch(() => reply(400, { error: "invalid_grant", error_description: `Bad code ${CODE}` })).impl }));
  assert(grant instanceof GoogleOAuthError && grant.code === "invalid_grant" && grant.status === 400, "4. HTTP 400 invalid_grant maps to invalid_grant");
  const client = await errorOf(exchangeAuthorizationCode(CONFIG, { code: CODE, codeVerifier: VERIFIER }, { fetchImpl: fakeFetch(() => reply(401, { error: "invalid_client" })).impl }));
  assert(client instanceof GoogleOAuthError && client.code === "request_failed" && client.googleError === "invalid_client", "4b. Other HTTP errors map to request_failed with Google's short error id");
  const server = await errorOf(exchangeAuthorizationCode(CONFIG, { code: CODE, codeVerifier: VERIFIER }, { fetchImpl: fakeFetch(() => reply(500, "boom")).impl }));
  assert(server instanceof GoogleOAuthError && server.code === "request_failed" && server.status === 500, "4c. HTTP 500 maps to request_failed");
  const weird = await errorOf(exchangeAuthorizationCode(CONFIG, { code: CODE, codeVerifier: VERIFIER }, { fetchImpl: fakeFetch(() => reply(400, { error: `Bad ${CODE} <script>` })).impl }));
  assert(weird instanceof GoogleOAuthError && weird.googleError === undefined, "4d. A non-token 'error' text is never copied into the error");
  const net = await errorOf(exchangeAuthorizationCode(CONFIG, { code: CODE, codeVerifier: VERIFIER }, { fetchImpl: (async () => { throw new Error(`connect ECONNREFUSED while sending ${CODE}`); }) as FetchLike }));
  assert(net instanceof GoogleOAuthError && net.code === "network_error", "4e. A network failure maps to network_error");
  const never = (async (_u: string | URL | Request, init?: RequestInit) => new Promise<Response>((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))))) as FetchLike;
  const started = Date.now();
  const slow = await errorOf(exchangeAuthorizationCode(CONFIG, { code: CODE, codeVerifier: VERIFIER }, { fetchImpl: never, timeoutMs: 60 }));
  assert(slow instanceof GoogleOAuthError && slow.code === "timeout" && Date.now() - started < 2000, "4f. A request that never answers times out");
  const errs = [grant, client, server, weird, net, slow].map((e) => `${e?.message} ${JSON.stringify(e)}`).join("\n");
  assert(SECRETS.every((s) => !errs.includes(s)), "4g. No error message or field contains a code, token, verifier or client secret");

  say("\n🧪 REFRESH");
  const rf = fakeFetch(() => reply(200, { access_token: "ya29.refreshed", expires_in: 3600, token_type: "Bearer" }));
  const refreshed = await refreshAccessToken(CONFIG, REFRESH, { fetchImpl: rf.impl });
  assert(rf.calls[0].url === GOOGLE_TOKEN_URL && rf.calls[0].form.get("grant_type") === "refresh_token" && rf.calls[0].form.get("refresh_token") === REFRESH, "5. POSTs grant_type=refresh_token with the refresh token");
  assert(rf.calls[0].form.get("client_id") === CONFIG.clientId && rf.calls[0].form.get("client_secret") === CONFIG.clientSecret, "5b. Client credentials are sent");
  assert(refreshed.accessToken === "ya29.refreshed" && refreshed.refreshToken === undefined && refreshed.expiresInSeconds === 3600, "5c. A response without a rotated refresh token is valid");
  const rotated = await refreshAccessToken(CONFIG, REFRESH, { fetchImpl: fakeFetch(() => reply(200, goodToken({ refresh_token: "1//rotated" }))).impl });
  assert(rotated.refreshToken === "1//rotated", "5d. A rotated refresh token is returned");
  const revoked = await errorOf(refreshAccessToken(CONFIG, REFRESH, { fetchImpl: fakeFetch(() => reply(400, { error: "invalid_grant" })).impl }));
  assert(revoked instanceof GoogleOAuthError && revoked.code === "invalid_grant", "5e. A revoked refresh token maps to invalid_grant");
  const badRefresh = await errorOf(refreshAccessToken(CONFIG, REFRESH, { fetchImpl: fakeFetch(() => reply(200, { nope: true })).impl }));
  assert(badRefresh instanceof GoogleOAuthError && badRefresh.code === "invalid_response", "5f. An invalid refresh response is rejected");

  say("\n🧪 REVOCATION");
  const rv = fakeFetch(() => reply(200, {}));
  assert((await revokeGoogleToken(REFRESH, { fetchImpl: rv.impl })) === "revoked", "6. HTTP 200 means revoked");
  assert(rv.calls[0].url === GOOGLE_REVOKE_URL && rv.calls[0].method === "POST" && rv.calls[0].form.get("token") === REFRESH && !rv.calls[0].form.has("client_secret"), "6b. POSTs the token to the revocation endpoint");
  assert((await revokeGoogleToken(REFRESH, { fetchImpl: fakeFetch(() => reply(400, { error: "invalid_token" })).impl })) === "already_invalid", "6c. invalid_token counts as already revoked");
  const rvErr = await errorOf(revokeGoogleToken(REFRESH, { fetchImpl: fakeFetch(() => reply(500, {})).impl }));
  assert(rvErr instanceof GoogleOAuthError && rvErr.code === "request_failed", "6d. A server error is reported");
  const rvNet = await errorOf(revokeGoogleToken(REFRESH, { fetchImpl: (async () => { throw new Error("offline"); }) as FetchLike }));
  assert(rvNet instanceof GoogleOAuthError && rvNet.code === "network_error", "6e. A network failure is reported");

  Object.assign(console, orig);
  say("\n🧪 LOGGING");
  assert(logged.length === 0, "7. Nothing was written to the console by any operation");

  say(`\n══════════════════════════════════════════════════`);
  say(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length) failures.forEach((f) => say(`    - ${f}`));
  say("══════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}
main();
