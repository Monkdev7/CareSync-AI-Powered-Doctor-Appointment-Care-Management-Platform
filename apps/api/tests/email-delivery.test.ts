/**
 * Email Delivery Tests (SMTP configuration, sender selection, Nodemailer sender,
 * notification worker overlap guard). No real SMTP connection is ever made.
 * Run: pnpm --filter @healthcare/api test:email-delivery
 */
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/auth/password.js";
import { parseEnv, parseSmtpConfig, type SmtpConfig } from "../src/config/env.js";
import {
  MockEmailSender,
  UnavailableEmailSender,
  resolveEmailSender,
  getEmailSender,
  setEmailSender,
  resetEmailSender,
  isEmailDeliveryAvailable,
  type EmailSender,
  type EmailPayload,
} from "../src/notifications/email.sender.js";
import {
  NodemailerSender,
  buildTransportOptions,
  formatFromAddress,
  SMTP_CONNECTION_TIMEOUT_MS,
  SMTP_GREETING_TIMEOUT_MS,
  SMTP_SOCKET_TIMEOUT_MS,
  type MailTransport,
} from "../src/notifications/nodemailer.sender.js";
import { processPendingNotifications } from "../src/notifications/notification.sender.js";
import { runNotificationSenderJob } from "../src/jobs/notification-sender.job.js";

const prisma = new PrismaClient();

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.NODE_ENV = "test";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); } }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const P = "m14t_";
const SCOPE = { user: { email: { startsWith: P } } };
const PASSWORD = "S3cretPassw0rd-do-not-log";

const BASE_ENV = { DATABASE_URL: "postgresql://x/y", JWT_SECRET: "a-secret-that-is-long-enough" };
const silent = () => {
  const lines: string[] = [];
  return { lines, log: { warn: (m: string) => lines.push(`warn:${m}`), error: (m: string) => lines.push(`error:${m}`) } };
};

/** Capture console output produced while fn runs. */
async function captureConsole(fn: () => Promise<void>): Promise<string> {
  const out: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a) => { out.push(a.map(String).join(" ")); };
  console.warn = (...a) => { out.push(a.map(String).join(" ")); };
  console.error = (...a) => { out.push(a.map(String).join(" ")); };
  try { await fn(); } finally { console.log = orig.log; console.warn = orig.warn; console.error = orig.error; }
  return out.join("\n");
}

function testEnvValidation() {
  console.log("\n🧪 ENVIRONMENT VALIDATION");
  assert(parseEnv({ ...BASE_ENV }).success, "1. No SMTP configuration is valid");
  assert(parseEnv({ ...BASE_ENV, SMTP_HOST: "smtp.example.test", SMTP_PORT: "587", SMTP_USER: "mailer", SMTP_PASSWORD: PASSWORD }).success, "2. Full authenticated configuration is valid");
  assert(parseEnv({ ...BASE_ENV, SMTP_HOST: "smtp.example.test" }).success, "3. Unauthenticated SMTP (host only) is valid");

  const userOnly = parseEnv({ ...BASE_ENV, SMTP_HOST: "smtp.example.test", SMTP_USER: "mailer" });
  assert(!userOnly.success && userOnly.error.issues.some((i) => i.path[0] === "SMTP_PASSWORD"), "4. Username without password is rejected");
  const passOnly = parseEnv({ ...BASE_ENV, SMTP_HOST: "smtp.example.test", SMTP_PASSWORD: PASSWORD });
  assert(!passOnly.success && passOnly.error.issues.some((i) => i.path[0] === "SMTP_USER"), "5. Password without username is rejected");
  assert(!passOnly.success && !JSON.stringify(passOnly.error.format()).includes(PASSWORD), "5b. Validation errors never contain the secret value");

  const r = parseSmtpConfig({ SMTP_HOST: "smtp.example.test" });
  assert(r.ok && r.config?.port === 587 && r.config.secure === false && r.config.from === "noreply@healthcare-app.com" && r.config.user === undefined, "6. Defaults: port 587, not secure, default From, no auth");
  const full = parseSmtpConfig({ SMTP_HOST: "smtp.example.test", SMTP_PORT: "465", SMTP_SECURE: "true", SMTP_USER: "u", SMTP_PASSWORD: "p", EMAIL_FROM: "care@example.test" });
  assert(full.ok && full.config?.port === 465 && full.config.secure === true && full.config.user === "u" && full.config.password === "p" && full.config.from === "care@example.test", "6b. Explicit port, secure, credentials and From are honoured");
  const none = parseSmtpConfig({});
  assert(none.ok && none.config === null, "6c. No SMTP_HOST means no SMTP configuration");
  const blank = parseSmtpConfig({ SMTP_HOST: "   " });
  assert(blank.ok && blank.config === null, "6d. Blank SMTP_HOST is treated as not configured");
  const bad = parseSmtpConfig({ SMTP_HOST: "smtp.example.test", SMTP_PASSWORD: PASSWORD });
  assert(!bad.ok && !JSON.stringify(bad).includes(PASSWORD), "6e. parseSmtpConfig errors never contain the secret value");
}

async function testSenderSelection() {
  console.log("\n🧪 SENDER SELECTION");
  const t1 = silent();
  const test = resolveEmailSender({ NODE_ENV: "test" }, t1.log);
  assert(test.kind === "mock" && test.sender instanceof MockEmailSender && t1.lines.length === 0, "7. Test mode without SMTP uses the mock sender (no log noise)");
  const t2 = resolveEmailSender({ NODE_ENV: "test", SMTP_HOST: "smtp.example.test" }, silent().log);
  assert(t2.kind === "mock", "7b. Test mode defaults to the mock even if SMTP_HOST is present");

  const smtpEnv = resolveEmailSender({ NODE_ENV: "development", SMTP_HOST: "smtp.example.test", SMTP_USER: "u", SMTP_PASSWORD: PASSWORD }, silent().log);
  assert(smtpEnv.kind === "smtp" && smtpEnv.sender instanceof NodemailerSender, "8. SMTP_HOST present uses the Nodemailer sender");
  const prodSmtp = resolveEmailSender({ NODE_ENV: "production", SMTP_HOST: "smtp.example.test" }, silent().log);
  assert(prodSmtp.kind === "smtp" && prodSmtp.sender instanceof NodemailerSender, "8b. Production with SMTP_HOST uses the Nodemailer sender");

  const dev = silent();
  const devNone = resolveEmailSender({ NODE_ENV: "development" }, dev.log);
  assert(devNone.kind === "mock" && devNone.sender instanceof MockEmailSender, "9. Development without SMTP uses the mock sender");
  assert(dev.lines.length === 1 && dev.lines[0].startsWith("warn:") && dev.lines[0].includes("SMTP_HOST"), "9b. ...and logs a warning");
  const unset = silent();
  assert(resolveEmailSender({}, unset.log).kind === "mock" && unset.lines.length === 1, "9c. Unset NODE_ENV behaves like development");
  assert(resolveEmailSender({ NODE_ENV: "development", SMTP_HOST: "" }, silent().log).kind === "mock", "9d. Empty SMTP_HOST counts as not configured");

  const prod = silent();
  const prodNone = resolveEmailSender({ NODE_ENV: "production" }, prod.log);
  assert(prodNone.kind === "unavailable" && prodNone.sender instanceof UnavailableEmailSender && !(prodNone.sender instanceof MockEmailSender), "10. Production without SMTP never falls back to the mock sender");
  assert(prod.lines.length === 1 && prod.lines[0].startsWith("error:") && prod.lines[0].includes("SMTP_HOST"), "10b. ...and reports the missing configuration clearly");
  let threw = false;
  try { await prodNone.sender.send({ to: "a@b.test", subject: "s", body: "b" }); } catch (e: any) { threw = e.message.includes("unavailable"); }
  assert(threw, "10c. The unavailable sender rejects instead of reporting success");

  const badCfg = silent();
  const bad = resolveEmailSender({ NODE_ENV: "production", SMTP_HOST: "smtp.example.test", SMTP_PASSWORD: PASSWORD }, badCfg.log);
  assert(bad.kind === "unavailable" && !badCfg.lines.join("\n").includes(PASSWORD), "10d. Invalid SMTP configuration is unavailable and its log never contains the password");

  // getEmailSender / setEmailSender / resetEmailSender (process NODE_ENV is "test")
  resetEmailSender();
  assert(getEmailSender() instanceof MockEmailSender && isEmailDeliveryAvailable(), "11. getEmailSender defaults to the mock in test mode");
  const custom: EmailSender = { send: async () => {} };
  setEmailSender(custom);
  assert(getEmailSender() === custom, "11b. setEmailSender overrides the default");
  setEmailSender(new UnavailableEmailSender("x"));
  assert(!isEmailDeliveryAvailable(), "11c. isEmailDeliveryAvailable is false for the unavailable sender");
  resetEmailSender();
  assert(getEmailSender() instanceof MockEmailSender, "11d. resetEmailSender restores default resolution");
}

async function testNodemailerSender() {
  console.log("\n🧪 NODEMAILER SENDER (fake transport)");
  const config: SmtpConfig = { host: "smtp.example.test", port: 587, secure: false, user: "mailer", password: PASSWORD, from: "care@example.test" };
  const sentMail: Array<{ from: string | { name: string; address: string }; to: string; subject: string; text: string }> = [];
  const okTransport: MailTransport = { sendMail: async (m) => { sentMail.push(m); return { accepted: [m.to], rejected: [] }; } };

  const out = await captureConsole(async () => {
    await new NodemailerSender(config, okTransport).send({ to: "patient@example.test", subject: "Appointment Confirmed", body: "Your appointment is at 09:00" });
  });
  assert(sentMail.length === 1 && typeof sentMail[0].from === "object" && sentMail[0].from.name === "CareSync" && sentMail[0].from.address === "care@example.test" && sentMail[0].to === "patient@example.test" && sentMail[0].subject === "Appointment Confirmed" && sentMail[0].text === "Your appointment is at 09:00", "12. from, to, subject and text are passed correctly");
  assert(!out.includes(PASSWORD) && !out.includes("Your appointment is at 09:00"), "12b. Nothing sensitive (password, message content) is logged");

  const rejectTransport: MailTransport = { sendMail: async (m) => ({ accepted: [], rejected: [m.to] }) };
  let rejectMsg = "";
  await new NodemailerSender(config, rejectTransport).send({ to: "bad@example.test", subject: "s", body: "private body text" }).catch((e) => { rejectMsg = e.message; });
  assert(rejectMsg.length > 0 && rejectMsg.includes("rejected"), "13. A rejected recipient throws");
  assert(!rejectMsg.includes("private body text"), "13b. The error does not include message contents");

  const boom = new Error("connect ECONNREFUSED 127.0.0.1:587");
  let caught: unknown = null;
  await new NodemailerSender(config, { sendMail: async () => { throw boom; } }).send({ to: "a@b.test", subject: "s", body: "b" }).catch((e) => { caught = e; });
  assert(caught === boom, "14. Transport failures propagate unchanged");

  const fromObj = formatFromAddress("care@example.test") as { name: string; address: string };
  assert(fromObj.name === "CareSync" && fromObj.address === "care@example.test", "12c. From gets the CareSync display name while EMAIL_FROM stays the sender address");
  assert(formatFromAddress("Clinic Team <care@example.test>") === "Clinic Team <care@example.test>", "12d. An EMAIL_FROM that already has a display name is used unchanged");

  const opts = buildTransportOptions(config) as any;
  assert(opts.auth?.user === "mailer" && opts.auth?.pass === PASSWORD, "15. Authentication is included when both credentials exist");
  const noAuth = buildTransportOptions({ ...config, user: undefined, password: undefined }) as any;
  assert(!("auth" in noAuth), "15b. No authentication for unauthenticated SMTP");
  const userOnly = buildTransportOptions({ ...config, password: undefined }) as any;
  const passOnly = buildTransportOptions({ ...config, user: undefined }) as any;
  assert(!("auth" in userOnly) && !("auth" in passOnly), "15c. Authentication is never included with only one credential");
  assert(opts.connectionTimeout === SMTP_CONNECTION_TIMEOUT_MS && opts.greetingTimeout === SMTP_GREETING_TIMEOUT_MS && opts.socketTimeout === SMTP_SOCKET_TIMEOUT_MS, "16. Explicit timeouts are configured");
  assert([opts.connectionTimeout, opts.greetingTimeout, opts.socketTimeout].every((t: number) => t >= 10_000 && t <= 15_000), "16b. Timeouts are between 10 and 15 seconds");
  assert(opts.host === "smtp.example.test" && opts.port === 587 && opts.secure === false, "16c. host, port and secure come from the validated config");
}

async function cleanup() {
  await prisma.notification.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
}

async function testWorker() {
  console.log("\n🧪 NOTIFICATION WORKER");
  await cleanup();
  const hash = await hashPassword("ValidPass123");
  const user = await prisma.user.create({ data: { email: `${P}pat@t.dev`, passwordHash: hash, firstName: "P", lastName: "T", role: "PATIENT" } });
  const mkNotification = (subject: string, extra: Record<string, unknown> = {}) =>
    prisma.notification.create({ data: { userId: user.id, type: "BOOKING_CONFIRMATION", subject, body: "b", status: "PENDING", ...extra } });

  // Overlap guard: a slow sender must not be called twice for the same notification
  const calls: string[] = [];
  let release = false;
  const slow: EmailSender = { send: async (p: EmailPayload) => { calls.push(p.subject); await sleep(400); release = true; } };
  setEmailSender(slow);
  const slowN = await mkNotification("Slow-send");
  const first = runNotificationSenderJob(SCOPE);
  await sleep(80);
  let secondSkippedWhileRunning = false;
  const warnings = await captureConsole(async () => {
    const t0 = Date.now();
    await runNotificationSenderJob(SCOPE);
    await runNotificationSenderJob(SCOPE);
    secondSkippedWhileRunning = !release && Date.now() - t0 < 300;
  });
  assert(secondSkippedWhileRunning, "17. Overlapping ticks are skipped immediately while the first run is active");
  assert(warnings.includes("skipped 1 tick") && !warnings.includes("skipped 2 tick"), "17b. The first skip is logged, the next one is not (no log flooding)");
  await first;
  assert(calls.filter((s) => s === "Slow-send").length === 1, "18. The notification was sent exactly once (no duplicate simultaneous send)");
  const slowAfter = await prisma.notification.findUniqueOrThrow({ where: { id: slowN.id } });
  assert(slowAfter.status === "SENT" && slowAfter.attempts === 1, "18b. It ends SENT with a single attempt");

  // After the run finishes, the next tick runs normally
  const next = await mkNotification("After-run");
  setEmailSender({ send: async (p) => { calls.push(p.subject); } });
  await runNotificationSenderJob(SCOPE);
  assert((await prisma.notification.findUniqueOrThrow({ where: { id: next.id } })).status === "SENT", "19. The next tick after a finished run processes normally");

  // Guard is released after an error
  let rejected = false;
  await runNotificationSenderJob({ thisFieldDoesNotExist: 1 } as any).catch(() => { rejected = true; });
  assert(rejected, "20. A failing run rejects");
  const afterError = await mkNotification("After-error");
  await runNotificationSenderJob(SCOPE);
  assert((await prisma.notification.findUniqueOrThrow({ where: { id: afterError.id } })).status === "SENT", "20b. The guard is released after an error (next run proceeds)");

  // Unavailable delivery never marks anything SENT
  setEmailSender(new UnavailableEmailSender("SMTP_HOST is not configured"));
  const waiting = await mkNotification("Unavailable-job");
  const logged = await captureConsole(async () => { await runNotificationSenderJob(SCOPE); });
  const waitingAfter = await prisma.notification.findUniqueOrThrow({ where: { id: waiting.id } });
  assert(waitingAfter.status === "PENDING" && waitingAfter.attempts === 0 && waitingAfter.sentAt === null, "21. With SMTP unavailable the job leaves notifications PENDING (no attempt consumed)");
  assert(logged.includes("unavailable"), "21b. The unavailable state is reported");
  const direct = await mkNotification("Unavailable-direct");
  await processPendingNotifications({ id: direct.id });
  const directAfter = await prisma.notification.findUniqueOrThrow({ where: { id: direct.id } });
  assert(directAfter.status === "FAILED" && directAfter.sentAt === null && (directAfter.errorMessage ?? "").includes("unavailable"), "21c. Even if the worker is called directly, nothing is marked SENT");

  // Existing retry/backoff behaviour is intact (through the job)
  const sentSubjects: string[] = [];
  setEmailSender({ send: async (p) => { sentSubjects.push(p.subject); } });
  const backoff = await mkNotification("Backoff-wait", { status: "FAILED", attempts: 1, lastAttemptAt: new Date(), errorMessage: "earlier failure" });
  await runNotificationSenderJob({ id: backoff.id });
  const stillWaiting = await prisma.notification.findUniqueOrThrow({ where: { id: backoff.id } });
  assert(stillWaiting.status === "FAILED" && stillWaiting.attempts === 1 && !sentSubjects.includes("Backoff-wait"), "22. A failed notification inside its backoff window is not retried");
  await prisma.notification.update({ where: { id: backoff.id }, data: { lastAttemptAt: new Date(Date.now() - 60 * 60_000) } });
  await runNotificationSenderJob({ id: backoff.id });
  const retried = await prisma.notification.findUniqueOrThrow({ where: { id: backoff.id } });
  assert(retried.status === "SENT" && retried.attempts === 2, "22b. After the backoff it is retried and delivered");
  setEmailSender({ send: async () => { throw new Error("SMTP down"); } });
  const failing = await mkNotification("Will-fail");
  await runNotificationSenderJob({ id: failing.id });
  const failedAfter = await prisma.notification.findUniqueOrThrow({ where: { id: failing.id } });
  assert(failedAfter.status === "FAILED" && failedAfter.attempts === 1 && failedAfter.errorMessage === "SMTP down", "22c. A transport error is recorded as FAILED with the error and one attempt");
}

async function run() {
  console.log("══════════════════════════════════════════════════");
  console.log("  Email Delivery Tests");
  console.log("══════════════════════════════════════════════════");
  try {
    testEnvValidation();
    await testSenderSelection();
    await testNodemailerSender();
    await testWorker();
  } catch (e) { console.error("\n💥", e); failed++; } finally {
    resetEmailSender();
    await cleanup(); await prisma.$disconnect();
  }
  console.log(`\n══════════════════════════════════════════════════`);
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length) failures.forEach((f) => console.log(`    - ${f}`));
  console.log("══════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}
run();
