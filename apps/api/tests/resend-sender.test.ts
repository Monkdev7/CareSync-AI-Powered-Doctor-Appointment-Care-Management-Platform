/**
 * Resend HTTPS email provider: request format, error handling, idempotency,
 * provider selection, and the notification worker's success/failure recording.
 *
 * Run: pnpm --filter @healthcare/api test:resend-sender
 *
 * No network and no database: Resend is a fake fetch, and an in-memory fake
 * Prisma client is installed on globalThis.prisma before src/db.ts loads. No
 * real email is sent.
 */
export {}; // module scope (this file has only dynamic imports)

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.JWT_SECRET = "test-only-secret-min-16-chars";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}

// ─── Fake notification store (only what the worker uses) ────────────────────
type Row = { id: string; status: string; attempts: number; maxAttempts: number; lastAttemptAt: Date | null; sentAt: Date | null; errorMessage: string | null; type: string; referenceType: string | null; referenceId: string | null; subject: string; body: string; createdAt: Date; user: { email: string } };
const rows = new Map<string, Row>();
(globalThis as any).prisma = {
  notification: {
    findMany: async ({ where }: any) => {
      const ids: string[] | undefined = where?.AND?.[0]?.id?.in;
      return [...rows.values()].filter((r) => (r.status === "PENDING" || r.status === "FAILED") && (!ids || ids.includes(r.id))).map((r) => ({ ...r }));
    },
    update: async ({ where, data }: any) => { Object.assign(rows.get(where.id)!, data); return rows.get(where.id); },
  },
};
const mkRow = (id: string, body = "Hello Pat,\n\nYour appointment with Dr. Smith is confirmed.\nSymptoms: chest pain (private)") =>
  rows.set(id, { id, status: "PENDING", attempts: 0, maxAttempts: 3, lastAttemptAt: null, sentAt: null, errorMessage: null, type: "BOOKING_CONFIRMATION", referenceType: "appointment", referenceId: "a1", subject: "Appointment confirmed: Mon 7 Dec 2026, 09:00", body, createdAt: new Date(), user: { email: "patient@example.test" } });

const KEY = "re_test_SECRET_key_never_logged";
const BODY_SECRET = "chest pain (private)";
type Call = { url: string; init: any };
function fakeFetch(responses: Array<(init: any) => any>) {
  const calls: Call[] = [];
  let i = 0;
  return { calls, fn: async (url: string, init: any) => { calls.push({ url, init }); return responses[Math.min(i++, responses.length - 1)](init); } };
}
const http = (status: number, body: unknown) => () => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const accepted = (id = "email_123") => http(200, { id });

async function run() {
  const { ResendSender, ResendDeliveryError, RESEND_EMAILS_URL, textToHtml } = await import("../src/notifications/resend.sender.js");
  const { resolveEmailSender, setEmailSender, resetEmailSender, MockEmailSender, UnavailableEmailSender } = await import("../src/notifications/email.sender.js");
  const { NodemailerSender } = await import("../src/notifications/nodemailer.sender.js");
  const { processPendingNotifications, notificationIdempotencyKey } = await import("../src/notifications/notification.sender.js");
  const { parseEnv } = await import("../src/config/env.js");

  const sender = (responses: Array<(init: any) => any>, timeoutMs = 5_000) => {
    const f = fakeFetch(responses);
    return { s: new ResendSender({ apiKey: KEY, from: "care@caresync.example", timeoutMs, fetch: f.fn as any }), calls: f.calls };
  };
  const errOf = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return e as any; } };
  const payload = { to: "patient@example.test", subject: "Appointment confirmed", body: `Hello Pat,\n\nLine <two> & more\n${BODY_SECRET}`, idempotencyKey: "caresync-notification-n1" };
  const leaks = (msg: string) => msg.includes(KEY) || msg.includes("patient@example.test") || msg.includes(BODY_SECRET) || msg.includes("Appointment confirmed");

  try {
    console.log("\n1–2. Successful submission, authorization and payload");
    const a = sender([accepted()]);
    await a.s.send(payload);
    const req = a.calls[0];
    const body = JSON.parse(req.init.body);
    assert(a.calls.length === 1 && req.url === RESEND_EMAILS_URL && RESEND_EMAILS_URL === "https://api.resend.com/emails" && req.init.method === "POST", "one POST to https://api.resend.com/emails");
    assert(req.init.headers.Authorization === `Bearer ${KEY}` && req.init.headers["Content-Type"] === "application/json", "Bearer API key and JSON content type");
    assert(body.from === "CareSync <care@caresync.example>" && JSON.stringify(body.to) === '["patient@example.test"]' && body.subject === payload.subject, "from (with CareSync display name), to and subject");
    assert(body.text === payload.body && body.html.includes("Line &lt;two&gt; &amp; more") && body.html.includes("<br>") && !body.html.includes("<two>"), "plain text kept unchanged; HTML is the escaped text with line breaks");
    assert(req.init.headers["Idempotency-Key"] === "caresync-notification-n1", "Idempotency-Key header sent");
    const named = fakeFetch([accepted()]);
    await new ResendSender({ apiKey: KEY, from: "Clinic Team <care@caresync.example>", fetch: named.fn as any }).send(payload);
    assert(JSON.parse(named.calls[0].init.body).from === "Clinic Team <care@caresync.example>", "an EMAIL_FROM with a display name is used unchanged");
    assert(textToHtml("a\nb").includes("a<br>\nb"), "line breaks become <br>");
    const noKey = sender([accepted()]);
    await noKey.s.send({ ...payload, idempotencyKey: undefined });
    assert(!("Idempotency-Key" in noKey.calls[0].init.headers), "no Idempotency-Key header when none is given");
    const noId = sender([http(200, {})]);
    assert((await errOf(noId.s.send(payload)))?.message === "Resend response did not include an email id", "a 2xx without an email id is not treated as accepted");

    console.log("\n3–4. Missing configuration");
    const ctor = (cfg: any) => { try { new ResendSender(cfg); return null; } catch (e) { return e as Error; } };
    assert(/RESEND_API_KEY is required/.test(ctor({ apiKey: "", from: "a@b.c" })?.message ?? ""), "missing API key is rejected");
    assert(/EMAIL_FROM is required/.test(ctor({ apiKey: KEY, from: "  " })?.message ?? ""), "missing sender address is rejected");

    console.log("\n5–7. HTTP errors");
    const e400 = await errOf(sender([http(422, { statusCode: 422, name: "validation_error", message: "Invalid `to` field: patient@example.test" })]).s.send(payload));
    assert(e400 instanceof ResendDeliveryError && e400.status === 422 && e400.message === "Resend rejected the email: HTTP 422 (validation_error)", "4xx: rejected, with the Resend error name only");
    const e400b = await errOf(sender([http(400, { name: "validation_error" })]).s.send(payload));
    assert(e400b?.status === 400 && /HTTP 400/.test(e400b.message), "HTTP 400 is reported");
    const e401 = await errOf(sender([http(401, { name: "missing_api_key" })]).s.send(payload));
    assert(e401?.status === 401 && /authentication failed/.test(e401.message) && /RESEND_API_KEY/.test(e401.message), "HTTP 401: authentication error naming the setting");
    const e403 = await errOf(sender([http(403, { name: "invalid_api_key" })]).s.send(payload));
    assert(e403?.status === 403 && /authentication failed/.test(e403.message), "HTTP 403: authentication error");
    const e429 = await errOf(sender([http(429, { name: "rate_limit_exceeded" })]).s.send(payload));
    assert(e429?.status === 429 && e429.message === "Resend rate limit: HTTP 429 (rate_limit_exceeded)", "HTTP 429: rate limit error");
    const e500 = await errOf(sender([http(500, { name: "internal_server_error" })]).s.send(payload));
    const e503 = await errOf(sender([() => ({ ok: false, status: 503, json: async () => { throw new SyntaxError("not json"); } })]).s.send(payload));
    assert(e500?.status === 500 && /server error: HTTP 500/.test(e500.message) && e503?.status === 503 && e503.message === "Resend server error: HTTP 503", "HTTP 5xx: server error (even with a non-JSON body)");
    const one = sender([http(500, {})]);
    await errOf(one.s.send(payload));
    assert(one.calls.length === 1, "the sender makes one request; retries belong to the notification worker");

    console.log("\n8–9. Network failure and timeout");
    const eNet = await errOf(sender([() => { throw new TypeError("fetch failed: getaddrinfo ENOTFOUND api.resend.com"); }]).s.send(payload));
    assert(eNet instanceof ResendDeliveryError && eNet.message === "Resend request failed (network error)", "network failure becomes a delivery error");
    const hang = () => (init: any) => new Promise((_, reject) => { init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))); });
    const eTo = await errOf(sender([hang()], 30).s.send(payload));
    assert(eTo instanceof ResendDeliveryError && eTo.message === "Resend request timed out after 30 ms", "the request is aborted at the timeout");

    console.log("\n10. Sanitised errors");
    const evil = await errOf(sender([http(422, { name: `bad ${KEY} patient@example.test`, message: `${BODY_SECRET} ${KEY}` })]).s.send(payload));
    const all = [e400, e400b, e401, e403, e429, e500, e503, eNet, eTo, evil].map((e) => String(e?.message));
    assert(all.every((m) => !leaks(m)), "no error contains the API key, recipient, subject or body");
    assert(evil?.message === "Resend rejected the email: HTTP 422", "an unsafe error name from the API is dropped");

    console.log("\n11. Deterministic idempotency key");
    assert(notificationIdempotencyKey("n-42") === notificationIdempotencyKey("n-42") && notificationIdempotencyKey("n-42") !== notificationIdempotencyKey("n-43") && notificationIdempotencyKey("n-42") === "caresync-notification-n-42", "same notification, same key; different notification, different key");
    const retry = fakeFetch([http(503, {}), accepted("email_999")]);
    setEmailSender(new ResendSender({ apiKey: KEY, from: "care@caresync.example", fetch: retry.fn as any }));
    mkRow("n-retry");
    const w1 = await processPendingNotifications({ id: { in: ["n-retry"] } });
    const afterFail = rows.get("n-retry")!;
    assert(w1.failed === 1 && afterFail.status === "FAILED" && afterFail.attempts === 1 && afterFail.errorMessage === "Resend server error: HTTP 503" && !leaks(afterFail.errorMessage!), "the worker records a sanitised FAILED attempt");
    afterFail.lastAttemptAt = new Date(Date.now() - 10 * 60_000); // backoff elapsed
    const w2 = await processPendingNotifications({ id: { in: ["n-retry"] } });
    const afterOk = rows.get("n-retry")!;
    assert(w2.sent === 1 && afterOk.status === "SENT" && afterOk.attempts === 2 && !!afterOk.sentAt, "the retry is recorded as SENT on the second attempt");
    assert(retry.calls.length === 2 && retry.calls.every((c) => c.init.headers["Idempotency-Key"] === "caresync-notification-n-retry"), "both attempts carried the same Idempotency-Key");
    const okOnce = fakeFetch([accepted()]);
    setEmailSender(new ResendSender({ apiKey: KEY, from: "care@caresync.example", fetch: okOnce.fn as any }));
    mkRow("n-ok");
    const w3 = await processPendingNotifications({ id: { in: ["n-ok"] } });
    assert(w3.sent === 1 && rows.get("n-ok")!.status === "SENT" && rows.get("n-ok")!.attempts === 1 && JSON.parse(okOnce.calls[0].init.body).text === rows.get("n-ok")!.body, "first-time success is recorded as SENT with the template text unchanged");
    const authFail = fakeFetch([http(401, { name: "invalid_api_key" })]);
    setEmailSender(new ResendSender({ apiKey: KEY, from: "care@caresync.example", fetch: authFail.fn as any }));
    mkRow("n-max");
    for (let i = 0; i < 4; i++) {
      const r = rows.get("n-max")!;
      if (r.lastAttemptAt) r.lastAttemptAt = new Date(Date.now() - 60 * 60_000);
      await processPendingNotifications({ id: { in: ["n-max"] } });
    }
    assert(rows.get("n-max")!.status === "FAILED" && rows.get("n-max")!.attempts === 3 && authFail.calls.length === 3, "the existing retry limit (3 attempts) is unchanged");
    resetEmailSender();

    console.log("\n12. Provider selection");
    const logs: string[] = [];
    const log = { warn: (m: string) => logs.push(`warn:${m}`), error: (m: string) => logs.push(`error:${m}`) };
    const pick = (env: Record<string, string>) => { logs.length = 0; return resolveEmailSender(env, log); };
    const rs = pick({ NODE_ENV: "production", EMAIL_PROVIDER: "resend", RESEND_API_KEY: KEY, EMAIL_FROM: "care@caresync.example" });
    assert(rs.kind === "resend" && rs.sender instanceof ResendSender && logs.length === 0, "EMAIL_PROVIDER=resend selects the Resend sender");
    assert(pick({ NODE_ENV: "production", EMAIL_PROVIDER: " Resend ", RESEND_API_KEY: KEY, EMAIL_FROM: "a@b.c" }).kind === "resend", "the provider name is case- and space-insensitive");
    const rsNoKey = pick({ NODE_ENV: "production", EMAIL_PROVIDER: "resend", EMAIL_FROM: "care@caresync.example", SMTP_HOST: "smtp.example.test" });
    assert(rsNoKey.kind === "unavailable" && rsNoKey.sender instanceof UnavailableEmailSender && /RESEND_API_KEY/.test(logs.join()), "resend without a key is unavailable, with no fallback to SMTP");
    const rsNoFrom = pick({ NODE_ENV: "development", EMAIL_PROVIDER: "resend", RESEND_API_KEY: KEY });
    assert(rsNoFrom.kind === "unavailable" && /EMAIL_FROM/.test(logs.join()) && !logs.join().includes(KEY), "resend without EMAIL_FROM is unavailable (no fallback to mock), and the key is never logged");
    assert(pick({ NODE_ENV: "development", EMAIL_PROVIDER: "sendgrid" }).kind === "unavailable" && /unsupported EMAIL_PROVIDER "sendgrid"/.test(logs.join()), "an unknown provider is unavailable with a clear message");
    assert(pick({ NODE_ENV: "development", EMAIL_PROVIDER: "smtp", SMTP_HOST: "smtp.example.test" }).sender instanceof NodemailerSender, "EMAIL_PROVIDER=smtp selects SMTP");
    assert(pick({ NODE_ENV: "production", EMAIL_PROVIDER: "smtp" }).kind === "unavailable" && /SMTP_HOST/.test(logs.join()), "smtp without SMTP_HOST is unavailable");
    assert(pick({ NODE_ENV: "development", EMAIL_PROVIDER: "mock", SMTP_HOST: "smtp.example.test" }).sender instanceof MockEmailSender, "EMAIL_PROVIDER=mock selects the mock (explicit choice wins over SMTP_HOST)");
    assert(pick({ NODE_ENV: "production", EMAIL_PROVIDER: "mock" }).kind === "unavailable", "mock is refused in production");
    assert(pick({ NODE_ENV: "development" }).kind === "mock" && logs[0]?.startsWith("warn:"), "development without a provider defaults to the mock (with a warning)");
    assert(pick({ NODE_ENV: "production" }).kind === "unavailable", "production without a provider is unavailable, never the mock");
    assert(pick({ NODE_ENV: "development", SMTP_HOST: "smtp.example.test" }).kind === "smtp" && pick({ NODE_ENV: "production", SMTP_HOST: "smtp.example.test" }).kind === "smtp", "legacy SMTP_HOST-only configurations keep working");
    assert(pick({ NODE_ENV: "test", EMAIL_PROVIDER: "resend", RESEND_API_KEY: KEY, EMAIL_FROM: "a@b.c" }).kind === "mock", "test mode still uses the mock");

    console.log("\nEnvironment validation");
    const base = { DATABASE_URL: "postgresql://x/y", JWT_SECRET: "test-only-secret-min-16-chars" };
    assert(parseEnv({ ...base, EMAIL_PROVIDER: "resend", RESEND_API_KEY: KEY }).success && parseEnv({ ...base, EMAIL_PROVIDER: "mock" }).success && parseEnv({ ...base }).success, "valid provider settings pass");
    const badProvider = parseEnv({ ...base, EMAIL_PROVIDER: "sendgrid" });
    // The supported list now also includes gmail
    assert(!badProvider.success && JSON.stringify(badProvider.error.issues).includes("EMAIL_PROVIDER must be one of: mock, smtp, resend, gmail"), "an invalid EMAIL_PROVIDER fails validation with a clear message");
    const noResendKey = parseEnv({ ...base, EMAIL_PROVIDER: "resend" });
    assert(!noResendKey.success && noResendKey.error.issues.some((i) => i.path[0] === "RESEND_API_KEY"), "resend without RESEND_API_KEY fails validation");
    assert(!parseEnv({ ...base, EMAIL_PROVIDER: "smtp" }).success && !parseEnv({ ...base, NODE_ENV: "production", EMAIL_PROVIDER: "mock" }).success, "smtp without SMTP_HOST, and mock in production, fail validation");
    const withKey = parseEnv({ ...base, EMAIL_PROVIDER: "resend" });
    assert(!withKey.success && !JSON.stringify(withKey.error.format()).includes(KEY), "validation errors never contain the key");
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
  process.exit(failed > 0 ? 1 : 0);
}
run();
