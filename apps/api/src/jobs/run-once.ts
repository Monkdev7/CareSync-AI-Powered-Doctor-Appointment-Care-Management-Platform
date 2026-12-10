/**
 * One-shot background-job runner, for an external scheduler (Render Cron Job).
 *
 *   pnpm --filter @healthcare/api jobs:run-once   (runs dist/src/jobs/run-once.js)
 *
 * Executes one complete cycle (see registry.ts for the jobs and their order),
 * closes the database connection and exits: exit code 0 when every job
 * succeeded, 1 otherwise. It starts no HTTP server and no timers, and it runs
 * regardless of BACKGROUND_JOBS_MODE (set the API to "external" so the two
 * schedulers never run at the same time).
 */
import { loadEnv } from "../config/env.js";
import { prisma } from "../db.js";
import { buildScheduledJobs } from "./registry.js";
import { runJobsOnce } from "./run-once.logic.js";

loadEnv(); // fail fast (exit 1) on an invalid environment, before any connection is opened

runJobsOnce(buildScheduledJobs(), { cleanup: () => prisma.$disconnect() }).then(
  (result) => {
    // exitCode (not exit()) so stdout/stderr flush and nothing is cut short
    process.exitCode = result.ok ? 0 : 1;
  },
  (e) => {
    console.error("[jobs:run-once] unexpected runner failure", e instanceof Error ? e.name : "");
    process.exitCode = 1;
  }
);
