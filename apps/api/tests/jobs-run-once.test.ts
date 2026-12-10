/**
 * One-shot background-job runner and BACKGROUND_JOBS_MODE.
 *
 * Run: pnpm --filter @healthcare/api test:jobs-run-once
 *
 * Every job is a fake: nothing touches the database, no email is sent and no
 * Google Calendar request is made. The real entry point is only inspected
 * (source), never executed.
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

async function run() {
  const { readFileSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { runJobsOnce, sanitizeError } = await import("../src/jobs/run-once.logic.js");
  const { buildScheduledJobs, DEFAULT_JOB_FUNCTIONS } = await import("../src/jobs/registry.js");
  const { resolveBackgroundJobsMode, shouldStartInProcessJobs } = await import("../src/jobs/schedule-mode.js");
  const { parseEnv } = await import("../src/config/env.js");
  const jobsIndex = await import("../src/jobs/index.js");
  const api = join(dirname(fileURLToPath(import.meta.url)), "..");
  const src = (p: string) => readFileSync(join(api, "src", p), "utf8");

  const calls: string[] = [];
  let emailOk = true;
  const fake = (name: string, fail?: () => unknown) => async () => { calls.push(name); if (fail) throw fail(); };
  const fns = (over: Record<string, () => Promise<unknown>> = {}) => ({
    slotHoldExpiry: fake("slotHoldExpiry"),
    appointmentReminders: fake("appointmentReminders"),
    medicationReminders: fake("medicationReminders"),
    notificationSender: fake("notificationSender"),
    calendarSync: fake("calendarSync"),
    emailDeliveryAvailable: () => emailOk,
    ...over,
  });
  const quiet = { log: () => {}, error: () => {} };
  const ORDER = "slotHoldExpiry,appointmentReminders,medicationReminders,notificationSender,calendarSync";

  // Count timers created during the runner (none may be scheduled by it)
  const realSetInterval = globalThis.setInterval;
  const realSetTimeout = globalThis.setTimeout;
  let intervals = 0;
  let timeouts = 0;
  const watchTimers = () => {
    intervals = 0; timeouts = 0;
    (globalThis as any).setInterval = (...a: any[]) => { intervals++; return (realSetInterval as any)(...a); };
    (globalThis as any).setTimeout = (...a: any[]) => { timeouts++; return (realSetTimeout as any)(...a); };
  };
  const unwatchTimers = () => { globalThis.setInterval = realSetInterval; globalThis.setTimeout = realSetTimeout; };

  try {
    console.log("\n1–2. Every job runs once, in dependency order");
    let cleaned = 0;
    const logs: string[] = [];
    watchTimers();
    const r1 = await runJobsOnce(buildScheduledJobs(fns()), { cleanup: async () => { cleaned++; }, log: (m) => logs.push(m), error: (m) => logs.push(`ERR ${m}`) });
    unwatchTimers();
    assert(calls.join() === ORDER, "each job ran exactly once, in order: holds, appointment reminders, medication reminders, notification sender, calendar sync");
    assert(r1.ok && r1.outcomes.length === 5 && r1.outcomes.every((o) => o.ok && typeof o.durationMs === "number"), "all outcomes succeeded with a duration");
    assert(r1.outcomes.map((o) => o.name).join() === "slot-hold-expiry,appointment-reminders,medication-reminders,notification-sender,calendar-sync", "outcomes are named after the jobs");
    assert(logs.filter((l) => / succeeded in \d+ ms$/.test(l)).length === 5 && logs.at(-1) === "[jobs:run-once] cycle complete: 5 jobs succeeded", "each job's result and the cycle summary are logged");

    console.log("\n7. No server, no recurring timers");
    assert(intervals === 0 && timeouts === 0, "the runner scheduled no setInterval/setTimeout");
    const entry = src("jobs/run-once.ts");
    const logic = src("jobs/run-once.logic.ts") + src("jobs/registry.ts");
    assert(!/listen\(|Fastify|startJobs|setInterval|setTimeout/.test(entry + logic.replace(/\/\*[\s\S]*?\*\//g, "")), "the runner code has no HTTP server, startJobs or timers");
    assert(/process\.exitCode = result\.ok \? 0 : 1/.test(entry) && !/process\.exit\(/.test(entry), "it sets the exit code instead of calling process.exit()");
    assert(entry.includes("cleanup: () => prisma.$disconnect()") && entry.includes("loadEnv();"), "it validates the environment and disconnects Prisma");

    console.log("\n5. Cleanup on success");
    assert(cleaned === 1, "cleanup ran once after a successful cycle");

    console.log("\n3–4, 6. A failure does not stop independent jobs; cleanup still runs");
    calls.length = 0;
    cleaned = 0;
    const errs: string[] = [];
    const prismaErr = Object.assign(new Error("Invalid `prisma.notification.findMany()` invocation:\n  where: { body: \"chest pain secret\" }"), { name: "PrismaClientKnownRequestError", code: "P2024" });
    const r2 = await runJobsOnce(
      buildScheduledJobs(fns({ appointmentReminders: fake("appointmentReminders", () => prismaErr), calendarSync: fake("calendarSync", () => new Error("token refresh failed\nBearer ya29.SECRET")) })),
      { cleanup: async () => { cleaned++; }, log: () => {}, error: (m) => errs.push(m) }
    );
    assert(calls.join() === ORDER, "every job still ran after earlier failures");
    assert(!r2.ok && r2.outcomes.filter((o) => !o.ok).map((o) => o.name).join() === "appointment-reminders,calendar-sync", "the overall result is failed and names the failed jobs");
    assert(cleaned === 1, "cleanup ran once after a failed cycle");
    const text = errs.join("\n");
    assert(text.includes("appointment-reminders failed after") && text.includes("PrismaClientKnownRequestError P2024") && !text.includes("chest pain") && !text.includes("ya29") && !text.includes("Bearer"), "errors are logged sanitised (Prisma class and code only; first line of other messages)");
    assert(text.includes("cycle finished with failures: appointment-reminders, calendar-sync"), "the failing jobs are summarised");
    cleaned = 0;
    let order: string[] = [];
    const r3 = await runJobsOnce([{ name: "a", run: async () => { order.push("a"); } }], { cleanup: async () => { order.push("cleanup"); throw new Error("disconnect failed"); }, ...quiet });
    assert(!r3.ok && r3.cleanupError === "Error: disconnect failed" && order.join() === "a,cleanup", "a cleanup failure also fails the run (cleanup happens after the jobs)");
    order = [];
    let released = () => {};
    const slow = new Promise<void>((r) => { released = r; });
    const p = runJobsOnce([{ name: "slow", run: () => slow.then(() => { order.push("slow"); }) }], { cleanup: async () => { order.push("cleanup"); }, ...quiet });
    await Promise.resolve();
    assert(order.length === 0, "cleanup waits for a running job");
    released();
    await p;
    assert(order.join() === "slow,cleanup", "cleanup runs only after the job settled");

    console.log("\nEmail delivery unavailable");
    calls.length = 0;
    emailOk = false;
    const r4 = await runJobsOnce(buildScheduledJobs(fns()), { cleanup: async () => {}, ...quiet });
    emailOk = true;
    const sender = r4.outcomes.find((o) => o.name === "notification-sender")!;
    assert(!r4.ok && !sender.ok && /Email delivery unavailable/.test(sender.error ?? "") && !calls.includes("notificationSender") && calls.includes("calendarSync"), "an unavailable email provider fails the sender job (nothing sent) while calendar sync still runs");
    assert(sanitizeError("x") === "Unknown error" && sanitizeError(new Error("a".repeat(300))).length < 220, "non-errors and long messages are handled");

    console.log("\nThe registry uses the same jobs as the in-process scheduler");
    assert(DEFAULT_JOB_FUNCTIONS.slotHoldExpiry === jobsIndex.runSlotHoldExpiryCleanup && DEFAULT_JOB_FUNCTIONS.notificationSender === jobsIndex.runNotificationSenderJob && DEFAULT_JOB_FUNCTIONS.calendarSync === jobsIndex.runCalendarSyncJob && DEFAULT_JOB_FUNCTIONS.medicationReminders === jobsIndex.runMedicationReminderJob && DEFAULT_JOB_FUNCTIONS.appointmentReminders === jobsIndex.runAppointmentReminderJob, "the five job functions are exactly those exported by jobs/index.ts");
    const scheduled = src("jobs/index.ts").match(/run[A-Z]\w+(?=\(\))/g) ?? [];
    assert(new Set(scheduled).size === 5, "startJobs schedules five jobs, and the runner covers all five");

    console.log("\n8–10. BACKGROUND_JOBS_MODE");
    assert(shouldStartInProcessJobs({ NODE_ENV: "production" }) && shouldStartInProcessJobs({ NODE_ENV: "production", BACKGROUND_JOBS_MODE: "in-process" }), "production defaults to in-process timers (unchanged)");
    assert(!shouldStartInProcessJobs({ NODE_ENV: "production", BACKGROUND_JOBS_MODE: "external" }) && !shouldStartInProcessJobs({ NODE_ENV: "production", BACKGROUND_JOBS_MODE: " External " }), "external prevents the API from starting timers");
    assert(!shouldStartInProcessJobs({ NODE_ENV: "development" }) && !shouldStartInProcessJobs({ NODE_ENV: "development", BACKGROUND_JOBS_MODE: "in-process" }) && !shouldStartInProcessJobs({}), "development (and unset NODE_ENV) never starts timers (unchanged)");
    let invalid = "";
    try { resolveBackgroundJobsMode("cron"); } catch (e) { invalid = (e as Error).message; }
    assert(/Invalid BACKGROUND_JOBS_MODE "cron"/.test(invalid) && /in-process, external/.test(invalid), "an invalid mode is rejected with the supported values");
    const base = { DATABASE_URL: "postgresql://x/y", JWT_SECRET: "test-only-secret-min-16-chars" };
    const bad = parseEnv({ ...base, BACKGROUND_JOBS_MODE: "both" });
    assert(!bad.success && JSON.stringify(bad.error.issues).includes("BACKGROUND_JOBS_MODE must be"), "startup environment validation rejects an invalid mode");
    assert(parseEnv({ ...base, BACKGROUND_JOBS_MODE: "external" }).success && parseEnv({ ...base }).success, "external and unset are valid");
    const index = src("index.ts");
    assert(/if \(shouldStartInProcessJobs\(env\)\) \{\s*startJobs\(30_000\);/.test(index) && !/env\.NODE_ENV === "production"\) \{\s*startJobs/.test(index), "API startup starts timers only through shouldStartInProcessJobs");
  } catch (error) {
    unwatchTimers();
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
