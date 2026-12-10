/**
 * Gmail API email provider: OAuth refresh and caching, MIME/base64url message,
 * Gmail API errors, sanitising, header-injection protection, provider selection
 * and the notification worker's success/failure recording.
 *
 * Run: pnpm --filter @healthcare/api test:gmail-sender
 *
 * No network and no database: Google is a fake fetch, and an in-memory fake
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

const CLIENT_ID = "1234-sender.apps.googleusercontent.com";
const SECRET = "GOCSPX-client-SECRET-never-logged";
const REFRESH = "1//refresh-TOKEN-never-logged";
const ACCESS = "ya29.access-TOKEN-never-logged";
const BODY_SECRET = "Symptoms: chest pain (private)";
const FROM = "caresync.notifications@gmail.com";

type Call = { url: string; init: any };
const http = (status: number, body: unknown) => () => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const tokenOk = (token = ACCESS, expires = 3599) => http(200, { access_token: token, expires_in: expires, scope: "https://www.googleapis.com/auth/gmail.send", token_type: "Bearer" });
const sentOk = (id = "18c0ffee") => http(200, { id, threadId: id, labelIds: ["SENT"] });
const googleErr = (status: number, s: string, reason?: string) => http(status, { error: { code: status, message: `details about ${BODY_SECRET}`, status: s, ...(reason ? { errors: [{ reason, message: "x" }] } : {}) } });

/** Routes token and send calls to separate response queues. */
function fakeGoogle(token: Array<(init: any) => any>, send: Array<(init: any) => any>) {
  const calls: Call[] = [];
  let ti = 0, si = 0;
  const fn = async (url: string, init: any) => {
    calls.push({ url, init });
    if (url.includes("oauth2.googleapis.com")) return token[Math.min(ti++, token.length - 1)](init);
    return send[Math.min(si++, send.length - 1)](init);
  };
  return { fn, calls, tokenCalls: () => calls.filter((c) => c.url.includes("oauth2")), sendCalls: () => calls.filter((c) => c.url.includes("gmail.googleapis.com")) };
}
const decode = (raw: string) => Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

async function run() {
  const g = await import("../src/notifications/gmail.sender.js");
  const { GmailSender, GmailDeliveryError, buildMimeMessage, GOOGLE_OAUTH_TOKEN_URL, GMAIL_SEND_URL, GMAIL_SEND_SCOPE } = g;
  const { resolveEmailSender, setEmailSender, resetEmailSender, MockEmailSender, UnavailableEmailSender } = await import("../src/notifications/email.sender.js");
  const { NodemailerSender } = await import("../src/notifications/nodemailer.sender.js");
  const { ResendSender } = await import("../src/notifications/resend.sender.js");
  const { processPendingNotifications, notificationIdempotencyKey } = await import("../src/notifications/notification.sender.js");
  const { parseEnv } = await import("../src/config/env.js");

  let clock = 1_000_000;
  const make = (google: ReturnType<typeof fakeGoogle>, over: Record<string, unknown> = {}) =>
    new GmailSender({ clientId: CLIENT_ID, clientSecret: SECRET, refreshToken: REFRESH, from: FROM, fetch: google.fn as any, now: () => clock, timeoutMs: 5_000, ...over });
  const errOf = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return e as any; } };
  const payload = { to: "patient@example.test", subject: "Appointment confirmed: Mon 7 Dec 2026, 09:00", body: `Hello Pat Ā,\n\nYour appointment is confirmed.\n${BODY_SECRET}\nRéférence: ok ✓`, idempotencyKey: "caresync-notification-n1" };
  const secrets = [SECRET, REFRESH, ACCESS, CLIENT_ID, BODY_SECRET, "patient@example.test", "Appointment confirmed"];
  const leaks = (m: string) => secrets.some((s) => m.includes(s));
  const allErrors: string[] = [];
  const track = (e: any) => { if (e?.message) allErrors.push(e.message); return e; };

  try {
    console.log("\n1–2. OAuth refresh and send");
    const a = fakeGoogle([tokenOk()], [sentOk()]);
    await make(a).send(payload);
    const tc = a.tokenCalls()[0], sc = a.sendCalls()[0];
    const form = new URLSearchParams(tc.init.body);
    assert(tc.url === GOOGLE_OAUTH_TOKEN_URL && GOOGLE_OAUTH_TOKEN_URL === "https://oauth2.googleapis.com/token" && tc.init.method === "POST" && tc.init.headers["Content-Type"] === "application/x-www-form-urlencoded", "token request: POST form to oauth2.googleapis.com/token");
    assert(form.get("grant_type") === "refresh_token" && form.get("client_id") === CLIENT_ID && form.get("client_secret") === SECRET && form.get("refresh_token") === REFRESH && [...form.keys()].length === 4, "token form has exactly grant_type, client_id, client_secret, refresh_token");
    assert(sc.url === GMAIL_SEND_URL && GMAIL_SEND_URL === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send" && sc.init.headers.Authorization === `Bearer ${ACCESS}` && sc.init.headers["Content-Type"] === "application/json", "send: POST users/me/messages/send with the Bearer access token");
    const sendBody = JSON.parse(sc.init.body);
    assert(Object.keys(sendBody).join() === "raw" && /^[A-Za-z0-9_-]+$/.test(sendBody.raw), "the body is only { raw }, base64url without padding");
    assert(GMAIL_SEND_SCOPE === "https://www.googleapis.com/auth/gmail.send", "the documented scope is gmail.send only");

    console.log("\n3–4, 14. MIME message");
    const mime = decode(sendBody.raw);
    const [head, encodedBody] = mime.split("\r\n\r\n");
    const headers = head.split("\r\n");
    assert(!/(^|[^\r])\n/.test(mime), "every line ends with CRLF");
    assert(headers.includes(`From: "CareSync" <${FROM}>`) && headers.includes("To: patient@example.test") && headers.includes(`Subject: ${payload.subject}`), "From (with CareSync name), To and ASCII Subject headers");
    assert(headers.includes("MIME-Version: 1.0") && headers.includes("Content-Type: text/plain; charset=UTF-8") && headers.includes("Content-Transfer-Encoding: base64") && headers.some((h) => h.startsWith("Date: ")), "MIME headers declare UTF-8 text with base64 transfer encoding");
    const bodyText = Buffer.from(encodedBody.replace(/\r\n/g, ""), "base64").toString("utf8");
    assert(bodyText === payload.body.replace(/\n/g, "\r\n") && encodedBody.split("\r\n").every((l) => l.length <= 76), "the UTF-8 body round-trips exactly (CRLF line endings), wrapped at 76 characters");
    assert(headers.includes("Message-ID: <caresync-notification-n1@gmail.com>") && headers.includes("X-CareSync-Notification-ID: caresync-notification-n1"), "stable Message-ID and X-CareSync-Notification-ID from the notification key");
    const again = decode(g.base64url(buildMimeMessage({ from: { name: "CareSync", address: FROM }, to: "patient@example.test", subject: "s", body: "b", notificationKey: "caresync-notification-n1" })));
    assert(again.includes("Message-ID: <caresync-notification-n1@gmail.com>"), "the same notification always gets the same identifiers");
    assert(g.base64url(Buffer.from([0xfb, 0xff, 0xbf])) === "-_-_" && !g.base64url("a").includes("="), "base64url uses - and _ without padding");
    const utfSubject = buildMimeMessage({ from: { name: "Clinique Été", address: FROM }, to: "a@b.co", subject: "Rendez-vous confirmé ✓", body: "x" });
    const subj = utfSubject.split("\r\n").find((l) => l.startsWith("Subject: "))!;
    const fromLine = utfSubject.split("\r\n").find((l) => l.startsWith("From: "))!;
    assert(subj === `Subject: =?UTF-8?B?${Buffer.from("Rendez-vous confirmé ✓").toString("base64")}?=` && /^From: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <caresync\.notifications@gmail\.com>$/.test(fromLine), "non-ASCII subject and sender name are RFC 2047 encoded");
    assert(!buildMimeMessage({ from: { name: "CareSync", address: FROM }, to: "a@b.co", subject: "s", body: "b" }).includes("X-CareSync-Notification-ID"), "no identifier headers without a notification key");
    const named = fakeGoogle([tokenOk()], [sentOk()]);
    await make(named, { from: `Clinic Team <${FROM}>` }).send(payload);
    assert(decode(JSON.parse(named.sendCalls()[0].init.body).raw).includes(`From: "Clinic Team" <${FROM}>`), "an EMAIL_FROM with a display name keeps that name");

    console.log("\n13. Header-injection protection");
    for (const [field, p] of [
      ["recipient", { ...payload, to: "patient@example.test\r\nBcc: victim@example.test" }],
      ["subject", { ...payload, subject: "Hi\nBcc: victim@example.test" }],
      ["recipient", { ...payload, to: "not-an-address" }],
    ] as const) {
      const inj = fakeGoogle([tokenOk()], [sentOk()]);
      const e = track(await errOf(make(inj).send(p as any)));
      assert(e instanceof GmailDeliveryError && new RegExp(`Invalid email ${field}`).test(e.message) && inj.sendCalls().length === 0, `a ${field} with a line break or an invalid address is rejected before sending`);
    }
    const keyInj = buildMimeMessage({ from: { name: "CareSync", address: FROM }, to: "a@b.co", subject: "s", body: "b", notificationKey: "id\r\nBcc: x@y.z" });
    assert(!/\r\nBcc:/.test(keyInj) && keyInj.includes("X-CareSync-Notification-ID: idBccx"), "the notification key is reduced to safe characters");
    const bodyInj = buildMimeMessage({ from: { name: "CareSync", address: FROM }, to: "a@b.co", subject: "s", body: "line\r\nBcc: x@y.z\r\n\r\nmore" });
    assert(bodyInj.split("\r\n\r\n")[0].split("\r\n").every((h) => !h.startsWith("Bcc")), "body text cannot add headers (it is base64 encoded)");
    const ctor = (cfg: any) => { try { new GmailSender({ clientId: CLIENT_ID, clientSecret: SECRET, refreshToken: REFRESH, from: FROM, ...cfg }); return null; } catch (e) { return (e as Error).message; } };
    assert(/EMAIL_FROM must be a valid/.test(ctor({ from: "not an address" }) ?? "") && /GMAIL_REFRESH_TOKEN is required/.test(ctor({ refreshToken: " " }) ?? "") && /GMAIL_CLIENT_ID/.test(ctor({ clientId: "" }) ?? "") && /GMAIL_CLIENT_SECRET/.test(ctor({ clientSecret: "" }) ?? ""), "missing credentials or an invalid sender address are rejected");

    console.log("\n5–7. Token caching, refresh and concurrency");
    const reuse = fakeGoogle([tokenOk("tok-1", 3600), tokenOk("tok-2", 3600)], [sentOk()]);
    const s = make(reuse);
    clock = 1_000_000;
    await s.send(payload); await s.send(payload); await s.send(payload);
    assert(reuse.tokenCalls().length === 1 && reuse.sendCalls().every((c) => c.init.headers.Authorization === "Bearer tok-1"), "three sends reuse one access token");
    clock += 3600_000 - 61_000; // 61 s before expiry: still valid
    await s.send(payload);
    assert(reuse.tokenCalls().length === 1, "a token outside the safety margin is still reused");
    clock += 2_000; // 59 s before expiry: inside the 60 s margin
    await s.send(payload);
    assert(reuse.tokenCalls().length === 2 && reuse.sendCalls().at(-1)!.init.headers.Authorization === "Bearer tok-2", "the token is refreshed shortly before it expires");
    let release = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const conc = fakeGoogle([async () => { await gate; return tokenOk("tok-c")(); }], [sentOk()]);
    const cs = make(conc);
    const five = Promise.all([1, 2, 3, 4, 5].map(() => cs.send(payload)));
    release();
    await five;
    assert(conc.tokenCalls().length === 1 && conc.sendCalls().length === 5 && conc.sendCalls().every((c) => c.init.headers.Authorization === "Bearer tok-c"), "five concurrent sends share a single token refresh");
    const failOnce = fakeGoogle([http(503, { error: "backend_error" }), tokenOk("tok-after")], [sentOk()]);
    const fs1 = make(failOnce);
    const ef = track(await errOf(fs1.send(payload)));
    await fs1.send(payload);
    assert(ef?.status === 503 && failOnce.tokenCalls().length === 2 && failOnce.sendCalls().length === 1, "a failed refresh is not cached; the next send refreshes again");
    const rejected = fakeGoogle([tokenOk("tok-old"), tokenOk("tok-new")], [googleErr(401, "UNAUTHENTICATED"), sentOk()]);
    await make(rejected).send(payload);
    assert(rejected.tokenCalls().length === 2 && rejected.sendCalls().length === 2 && rejected.sendCalls()[1].init.headers.Authorization === "Bearer tok-new", "a 401 from Gmail refreshes the token once and retries");

    console.log("\n8–9. OAuth errors");
    const ig = fakeGoogle([http(400, { error: "invalid_grant", error_description: `Token has been expired or revoked. ${REFRESH}` })], [sentOk()]);
    const eIg = track(await errOf(make(ig).send(payload)));
    assert(eIg instanceof GmailDeliveryError && eIg.status === 400 && /invalid_grant/.test(eIg.message) && /GMAIL_REFRESH_TOKEN/.test(eIg.message) && ig.sendCalls().length === 0, "invalid refresh token: clear invalid_grant error, nothing sent");
    const ic = track(await errOf(make(fakeGoogle([http(401, { error: "invalid_client" })], [])).send(payload)));
    assert(ic?.status === 401 && /invalid_client/.test(ic.message) && /GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET/.test(ic.message), "OAuth 401 invalid_client names the client settings");
    const o4 = track(await errOf(make(fakeGoogle([http(403, { error: "access_denied" })], [])).send(payload)));
    assert(o4?.status === 403 && o4.message === "Gmail OAuth refresh rejected: HTTP 403 (access_denied)", "other OAuth 4xx errors are reported");
    const o5 = track(await errOf(make(fakeGoogle([() => ({ ok: false, status: 500, json: async () => { throw new SyntaxError("html"); } })], [])).send(payload)));
    assert(o5?.status === 500 && o5.message === "Gmail OAuth refresh server error: HTTP 500", "OAuth 5xx (non-JSON body) is a server error");
    const noTok = track(await errOf(make(fakeGoogle([http(200, { token_type: "Bearer" })], [])).send(payload)));
    assert(/did not include an access token/.test(noTok?.message ?? ""), "a token response without access_token is rejected");

    console.log("\n10. Gmail API errors");
    const cases: Array<[number, string, string | undefined, RegExp]> = [
      [400, "INVALID_ARGUMENT", "invalidArgument", /^Gmail API rejected the email: HTTP 400 \(INVALID_ARGUMENT, invalidArgument\)$/],
      [403, "PERMISSION_DENIED", "insufficientPermissions", /^Gmail API permission denied: HTTP 403 .*gmail\.send scope.*Send-As alias/],
      [429, "RESOURCE_EXHAUSTED", "rateLimitExceeded", /^Gmail API rate limit: HTTP 429/],
      [500, "INTERNAL", "backendError", /^Gmail API server error: HTTP 500/],
      [503, "UNAVAILABLE", undefined, /^Gmail API server error: HTTP 503 \(UNAVAILABLE\)$/],
    ];
    for (const [status, st, reason, re] of cases) {
      const e = track(await errOf(make(fakeGoogle([tokenOk()], [googleErr(status, st, reason)])).send(payload)));
      assert(e instanceof GmailDeliveryError && e.status === status && re.test(e.message), `Gmail HTTP ${status} is reported as ${e?.message?.split(":")[0]}`);
    }
    const twice401 = fakeGoogle([tokenOk("a"), tokenOk("b")], [googleErr(401, "UNAUTHENTICATED")]);
    const e401 = track(await errOf(make(twice401).send(payload)));
    assert(e401?.status === 401 && /authentication failed/.test(e401.message) && twice401.sendCalls().length === 2, "a 401 after the retry is an authentication error (no further retries)");
    const noId = track(await errOf(make(fakeGoogle([tokenOk()], [http(200, { threadId: "t" })])).send(payload)));
    assert(/did not include a message id/.test(noId?.message ?? ""), "success requires a Gmail message id");

    console.log("\n11. Network failures and timeouts");
    const nTok = track(await errOf(make(fakeGoogle([() => { throw new TypeError("fetch failed: ENOTFOUND oauth2.googleapis.com"); }], [])).send(payload)));
    const nSend = track(await errOf(make(fakeGoogle([tokenOk()], [() => { throw new TypeError("socket hang up"); }])).send(payload)));
    assert(nTok?.message === "Gmail OAuth token request failed (network error)" && nSend?.message === "Gmail API send request failed (network error)", "network failures on either endpoint are reported");
    const hang = () => (init: any) => new Promise((_, reject) => { init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))); });
    const tTok = track(await errOf(make(fakeGoogle([hang()], []), { timeoutMs: 25 }).send(payload)));
    const tSend = track(await errOf(make(fakeGoogle([tokenOk()], [hang()]), { timeoutMs: 25 }).send(payload)));
    assert(tTok?.message === "Gmail OAuth token request timed out after 25 ms" && tSend?.message === "Gmail API send request timed out after 25 ms", "both requests are aborted at the timeout");

    console.log("\n12. Sanitised errors");
    const evil = track(await errOf(make(fakeGoogle([tokenOk()], [http(400, { error: { status: `${ACCESS} bad`, errors: [{ reason: BODY_SECRET }] } })])).send(payload)));
    assert(evil?.message === "Gmail API rejected the email: HTTP 400", "unsafe error fields from Google are dropped");
    assert(allErrors.length > 20 && allErrors.every((m) => !leaks(m)), "no error contains a token, client secret, recipient, subject or body");

    console.log("\n17. Notification worker with the Gmail provider");
    const mkRow = (id: string) => rows.set(id, { id, status: "PENDING", attempts: 0, maxAttempts: 3, lastAttemptAt: null, sentAt: null, errorMessage: null, type: "BOOKING_CONFIRMATION", referenceType: "appointment", referenceId: "a1", subject: "Appointment confirmed", body: `Hello,\n${BODY_SECRET}`, createdAt: new Date(), user: { email: "patient@example.test" } });
    const w = fakeGoogle([tokenOk()], [googleErr(503, "UNAVAILABLE"), sentOk("msg-1")]);
    setEmailSender(make(w));
    mkRow("n-gmail");
    const r1 = await processPendingNotifications({ id: { in: ["n-gmail"] } });
    const fail = rows.get("n-gmail")!;
    assert(r1.failed === 1 && fail.status === "FAILED" && fail.attempts === 1 && fail.errorMessage === "Gmail API server error: HTTP 503 (UNAVAILABLE)" && !leaks(fail.errorMessage!), "a Gmail failure is recorded as a sanitised FAILED attempt");
    fail.lastAttemptAt = new Date(Date.now() - 10 * 60_000);
    const r2 = await processPendingNotifications({ id: { in: ["n-gmail"] } });
    const ok = rows.get("n-gmail")!;
    assert(r2.sent === 1 && ok.status === "SENT" && ok.attempts === 2 && !!ok.sentAt, "the retry is recorded as SENT");
    const ids = w.sendCalls().map((c) => decode(JSON.parse(c.init.body).raw).split("\r\n").find((l) => l.startsWith("X-CareSync-Notification-ID: ")));
    assert(ids.length === 2 && ids.every((h) => h === `X-CareSync-Notification-ID: ${notificationIdempotencyKey("n-gmail")}`), "both attempts carry the same notification identifier");
    const perm = fakeGoogle([http(400, { error: "invalid_grant" })], []);
    setEmailSender(make(perm));
    mkRow("n-perm");
    for (let i = 0; i < 4; i++) {
      const r = rows.get("n-perm")!;
      if (r.lastAttemptAt) r.lastAttemptAt = new Date(Date.now() - 60 * 60_000);
      await processPendingNotifications({ id: { in: ["n-perm"] } });
    }
    assert(rows.get("n-perm")!.status === "FAILED" && rows.get("n-perm")!.attempts === 3 && perm.tokenCalls().length === 3, "the existing 3-attempt limit is unchanged");
    resetEmailSender();

    console.log("\n15–16. Provider selection and startup validation");
    const logs: string[] = [];
    const log = { warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) };
    const pick = (env: Record<string, string>) => { logs.length = 0; return resolveEmailSender(env, log); };
    const full = { GMAIL_CLIENT_ID: CLIENT_ID, GMAIL_CLIENT_SECRET: SECRET, GMAIL_REFRESH_TOKEN: REFRESH, EMAIL_FROM: FROM };
    const gm = pick({ NODE_ENV: "production", EMAIL_PROVIDER: "gmail", ...full });
    assert(gm.kind === "gmail" && gm.sender instanceof GmailSender && logs.length === 0, "EMAIL_PROVIDER=gmail selects the Gmail sender");
    const miss = pick({ NODE_ENV: "production", EMAIL_PROVIDER: "gmail", GMAIL_CLIENT_ID: CLIENT_ID, EMAIL_FROM: FROM, SMTP_HOST: "smtp.example.test", RESEND_API_KEY: "re_x" });
    assert(miss.kind === "unavailable" && miss.sender instanceof UnavailableEmailSender && /GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN are not set/.test(logs.join()), "missing Gmail credentials: unavailable, no fallback to SMTP or Resend");
    assert(pick({ NODE_ENV: "development", EMAIL_PROVIDER: "gmail", GMAIL_CLIENT_ID: CLIENT_ID, GMAIL_CLIENT_SECRET: SECRET, GMAIL_REFRESH_TOKEN: REFRESH }).kind === "unavailable" && /EMAIL_FROM is not set/.test(logs.join()), "missing EMAIL_FROM: unavailable, no fallback to mock");
    assert(pick({ NODE_ENV: "development", EMAIL_PROVIDER: "gmail", ...full, EMAIL_FROM: "nope" }).kind === "unavailable" && /invalid Gmail sender configuration/.test(logs.join()), "an invalid EMAIL_FROM makes Gmail unavailable");
    assert(!logs.join().includes(SECRET) && !logs.join().includes(REFRESH), "selection logs never contain credentials");
    assert(pick({ NODE_ENV: "production", EMAIL_PROVIDER: "resend", RESEND_API_KEY: "re_x", EMAIL_FROM: FROM }).sender instanceof ResendSender, "resend still selects Resend");
    assert(pick({ NODE_ENV: "production", EMAIL_PROVIDER: "smtp", SMTP_HOST: "smtp.example.test" }).sender instanceof NodemailerSender && pick({ NODE_ENV: "production", SMTP_HOST: "smtp.example.test" }).kind === "smtp", "smtp (explicit and legacy) still selects SMTP");
    assert(pick({ NODE_ENV: "development", EMAIL_PROVIDER: "mock" }).sender instanceof MockEmailSender && pick({ NODE_ENV: "production", EMAIL_PROVIDER: "mock" }).kind === "unavailable" && pick({ NODE_ENV: "production" }).kind === "unavailable", "mock rules unchanged (never in production)");
    assert(pick({ NODE_ENV: "development", EMAIL_PROVIDER: "outlook" }).kind === "unavailable" && /supported: mock, smtp, resend, gmail/.test(logs.join()), "unknown providers list gmail among the supported ones");
    const base = { DATABASE_URL: "postgresql://x/y", JWT_SECRET: "test-only-secret-min-16-chars" };
    assert(parseEnv({ ...base, EMAIL_PROVIDER: "gmail", ...full }).success, "a complete Gmail configuration passes startup validation");
    const missing = parseEnv({ ...base, EMAIL_PROVIDER: "gmail", EMAIL_FROM: FROM });
    assert(!missing.success && ["GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_REFRESH_TOKEN"].every((n) => missing.error.issues.some((i) => i.path[0] === n)), "startup validation requires all three Gmail credentials");
    const badFrom = parseEnv({ ...base, EMAIL_PROVIDER: "gmail", ...full, EMAIL_FROM: "not-an-address" });
    assert(!badFrom.success && badFrom.error.issues.some((i) => i.path[0] === "EMAIL_FROM"), "startup validation requires a valid EMAIL_FROM for Gmail");
    assert(parseEnv({ ...base, EMAIL_PROVIDER: "gmail", ...full, EMAIL_FROM: `CareSync <${FROM}>` }).success, "an EMAIL_FROM with a display name is accepted");
    const bad = parseEnv({ ...base, EMAIL_PROVIDER: "postmark" });
    assert(!bad.success && JSON.stringify(bad.error.issues).includes("EMAIL_PROVIDER must be one of: mock, smtp, resend, gmail"), "an unsupported provider fails startup validation clearly");
    assert(!JSON.stringify(missing.error?.format() ?? {}).includes(SECRET), "validation output never contains credential values");
    const { readFileSync } = await import("node:fs");
    const gmailSrc = readFileSync(new URL("../src/notifications/gmail.sender.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    assert(!/calendar|CalendarConnection|GOOGLE_CLIENT|prisma/i.test(gmailSrc), "the Gmail sender never touches Calendar OAuth settings or per-user token storage");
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
