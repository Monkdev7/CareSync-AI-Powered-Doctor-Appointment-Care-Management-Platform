/**
 * OAuth logging regression: request logs never contain query strings (the Google
 * Calendar callback carries the authorization code and state), and a failed code
 * exchange logs only the CareSync reason, Google's HTTP status and Google's short
 * error identifier: never the code, state, PKCE verifier, tokens, client
 * credentials or Google's error description.
 *
 * Run: pnpm --filter @healthcare/api test:oauth-logging
 *
 * No database and no network: an in-memory fake Prisma client is installed on
 * globalThis.prisma before src/db.ts loads, and Google is a fake fetch.
 */
import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.JWT_SECRET = "test-only-secret-min-16-chars";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}

// ─── Fake persistence (only the calls the callback path makes) ──────────────
type Row = Record<string, any>;
const states = new Map<string, Row>();
const connections = new Map<string, Row>();
const USER_ID = "11111111-2222-4333-8444-555555555555";
(globalThis as any).prisma = {
  calendarOAuthState: {
    create: async ({ data }: any) => { states.set(data.stateHash, { ...data, consumedAt: null }); return data; },
    updateMany: async ({ where, data }: any) => {
      const r = states.get(where.stateHash);
      if (!r || r.consumedAt !== null || !(r.expiresAt > where.expiresAt.gt)) return { count: 0 };
      Object.assign(r, data); return { count: 1 };
    },
    findUnique: async ({ where }: any) => states.get(where.stateHash) ?? null,
    findUniqueOrThrow: async ({ where }: any) => { const r = states.get(where.stateHash); if (!r) throw new Error("not found"); return r; },
  },
  user: { findUnique: async ({ where }: any) => (where.id === USER_ID ? { role: "PATIENT", isActive: true } : null) },
  calendarConnection: {
    findUnique: async ({ where }: any) => connections.get(where.userId) ?? null,
    upsert: async ({ where, create }: any) => { connections.set(where.userId, create); return create; },
  },
};

// Secrets and identifiers that must never appear in any log line.
const SECRET = {
  clientId: "test-client-id-DO-NOT-LOG.apps.googleusercontent.com",
  clientSecret: "test-client-secret-DO-NOT-LOG",
  accessToken: "test-access-token-DO-NOT-LOG",
  refreshToken: "test-refresh-token-DO-NOT-LOG",
  code: "test-authorization-code-DO-NOT-LOG",
  description: "Unauthorized client secret DESCRIPTION-DO-NOT-LOG",
};
const CONFIG = {
  clientId: SECRET.clientId,
  clientSecret: SECRET.clientSecret,
  redirectUri: "https://caresync-api.example.test/api/calendar/oauth/callback",
  encryptionKey: randomBytes(32),
};
const FRONT = "https://caresync-web.example.test";

function capture() {
  const lines: string[] = [];
  const stream = new Writable({ write(chunk, _enc, cb) { lines.push(...String(chunk).split("\n").filter(Boolean)); cb(); } });
  return { lines, stream };
}

async function run() {
  const Fastify = (await import("fastify")).default;
  const { serializeRequest, urlPath } = await import("../src/config/logging.js");
  const { calendarRoutes, describeCallbackFailure } = await import("../src/calendar/calendar.routes.js");
  const { createOAuthState } = await import("../src/calendar/oauth-state.js");
  const { GoogleOAuthError } = await import("../src/calendar/google-oauth.client.js");

  const tokenRequests: Array<Record<string, string>> = [];
  let tokenReply: { status: number; body: unknown } = { status: 401, body: {} };
  const fakeFetch = (async (_url: string, init: any) => {
    tokenRequests.push(Object.fromEntries(new URLSearchParams(String(init.body))));
    return new Response(JSON.stringify(tokenReply.body), { status: tokenReply.status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;

  async function build() {
    const log = capture();
    const app = Fastify({ logger: { level: "info", stream: log.stream, serializers: { req: serializeRequest } } });
    await app.register(calendarRoutes, { googleConfig: CONFIG, fetchImpl: fakeFetch, frontendUrl: FRONT });
    await app.ready();
    return { app, log };
  }

  /** One complete callback: a real state, then Google's (fake) token response. */
  async function callback(reply: { status: number; body: unknown }) {
    tokenReply = reply;
    const { app, log } = await build();
    const { state } = await createOAuthState(USER_ID, { key: CONFIG.encryptionKey });
    const res = await app.inject({
      method: "GET",
      url: `/api/calendar/oauth/callback?code=${encodeURIComponent(SECRET.code)}&state=${encodeURIComponent(state)}&scope=${encodeURIComponent("https://www.googleapis.com/auth/calendar.events.owned")}`,
      headers: { host: "caresync-api.example.test" },
    });
    await app.close();
    const verifier = tokenRequests[tokenRequests.length - 1]?.code_verifier ?? "";
    return { res, lines: log.lines, text: log.lines.join("\n"), state, verifier };
  }

  const forbidden = (text: string, state: string, verifier: string) => {
    const secrets = [SECRET.code, state, verifier, SECRET.clientId, SECRET.clientSecret, SECRET.accessToken, SECRET.refreshToken, SECRET.description, "DO-NOT-LOG"];
    return secrets.filter((s) => s && text.includes(s));
  };

  console.log("\n🧪 Request logs: path only, no query string");
  {
    assert(urlPath("/api/calendar/oauth/callback?code=x&state=y") === "/api/calendar/oauth/callback", "urlPath strips the query string");
    assert(urlPath("/a/b#frag") === "/a/b" && urlPath("/plain") === "/plain" && urlPath(undefined) === "", "urlPath strips fragments; plain paths unchanged");
    const { lines, text, state, verifier } = await callback({ status: 401, body: { error: "invalid_client", error_description: SECRET.description } });
    const incoming = lines.map((l) => JSON.parse(l)).find((o) => o.msg === "incoming request");
    assert(!!incoming, "the incoming-request line is logged");
    assert(incoming?.req?.url === "/api/calendar/oauth/callback", "logged URL is the pathname only");
    assert(incoming?.req?.method === "GET" && incoming?.req?.host === "caresync-api.example.test" && typeof incoming?.req?.remoteAddress === "string", "method, host and remote address are kept");
    assert(!text.includes("code=") && !text.includes("state=") && !text.includes("scope="), "no query parameter names appear in any log line");
    assert(forbidden(text, state, verifier).length === 0, "authorization code and state never appear in request logs");
  }

  console.log("\n🧪 Failed exchange: status and sanitized Google error are logged");
  {
    const { res, lines, text, state, verifier } = await callback({ status: 401, body: { error: "invalid_client", error_description: SECRET.description } });
    const warn = lines.map((l) => JSON.parse(l)).find((o) => typeof o.msg === "string" && o.msg.startsWith("Calendar OAuth callback failed"));
    assert(res.statusCode === 302 && String(res.headers.location).endsWith("/patient?calendar=error"), "callback still redirects to ?calendar=error");
    assert(warn?.msg === "Calendar OAuth callback failed (request_failed; status=401; google_error=invalid_client)", `warning has reason, status and Google error (got "${warn?.msg}")`);
    assert(tokenRequests[tokenRequests.length - 1]?.client_secret === SECRET.clientSecret, "the exchange really sent the secret, so its absence from logs is meaningful");
    const leaked = forbidden(text, state, verifier);
    assert(leaked.length === 0, `no code, state, verifier, client id/secret or Google description in logs${leaked.length ? ` (leaked ${leaked.length})` : ""}`);
  }
  {
    const { lines, text, state, verifier } = await callback({ status: 400, body: { error: "invalid_grant", error_description: SECRET.description } });
    const warn = lines.map((l) => JSON.parse(l)).find((o) => String(o.msg).startsWith("Calendar OAuth callback failed"));
    assert(warn?.msg === "Calendar OAuth callback failed (invalid_grant; status=400; google_error=invalid_grant)", "invalid_grant logged with its status");
    assert(forbidden(text, state, verifier).length === 0, "invalid_grant: nothing sensitive logged");
  }
  {
    const { lines } = await callback({ status: 400, body: { error: "Invalid Client! secret=abc" } });
    const warn = lines.map((l) => JSON.parse(l)).find((o) => String(o.msg).startsWith("Calendar OAuth callback failed"));
    assert(warn?.msg === "Calendar OAuth callback failed (request_failed; status=400)", "an unsafe Google error value is dropped (status kept)");
  }

  console.log("\n🧪 Token responses never reach the logs");
  {
    // Valid tokens but no calendar scope: insufficient_scope (tokens are in the response)
    const { lines, text, state, verifier } = await callback({
      status: 200,
      body: { access_token: SECRET.accessToken, refresh_token: SECRET.refreshToken, expires_in: 3600, token_type: "Bearer", scope: "openid email" },
    });
    const warn = lines.map((l) => JSON.parse(l)).find((o) => String(o.msg).startsWith("Calendar OAuth callback failed"));
    assert(warn?.msg === "Calendar OAuth callback failed (insufficient_scope)", "insufficient_scope logged without status");
    assert(forbidden(text, state, verifier).length === 0, "access and refresh tokens never appear in logs");
  }
  {
    const { res, text, state, verifier } = await callback({
      status: 200,
      body: { access_token: SECRET.accessToken, refresh_token: SECRET.refreshToken, expires_in: 3600, token_type: "Bearer", scope: "https://www.googleapis.com/auth/calendar.events.owned" },
    });
    assert(String(res.headers.location).endsWith("/patient?calendar=connected"), "a successful exchange still connects");
    assert(forbidden(text, state, verifier).length === 0, "successful connection: nothing sensitive logged");
    const stored = JSON.stringify(connections.get(USER_ID) ?? {});
    assert(!stored.includes(SECRET.accessToken) && !stored.includes(SECRET.refreshToken), "stored tokens are encrypted (unchanged behaviour)");
  }

  console.log("\n🧪 describeCallbackFailure");
  {
    assert(describeCallbackFailure(new GoogleOAuthError("network_error")) === "Calendar OAuth callback failed (network_error)", "network error: reason only");
    assert(describeCallbackFailure(new GoogleOAuthError("request_failed", 99999, "invalid_client")) === "Calendar OAuth callback failed (request_failed; google_error=invalid_client)", "out-of-range status dropped");
    assert(describeCallbackFailure(new Error(`boom ${SECRET.clientSecret}`)) === "Calendar OAuth callback failed (unexpected)", "unexpected errors never include their message");
  }

  console.log(`\n${"═".repeat(60)}`);
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  console.log("═".repeat(60));
  if (failed > 0) { console.error("Failures:\n- " + failures.join("\n- ")); process.exit(1); }
}

run().catch((e) => { console.error(e); process.exit(1); });
