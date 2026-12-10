/**
 * Where the recurring background jobs run.
 *
 * - "in-process" (default): the production API starts its own timers
 *   (startJobs), exactly as before.
 * - "external": the API never starts timers; an external scheduler (for example
 *   a Render Cron Job running `jobs:run-once`) executes the cycle instead.
 * Development and test never start timers, whatever the mode.
 */
export const BACKGROUND_JOBS_MODES = ["in-process", "external"] as const;
export type BackgroundJobsMode = (typeof BACKGROUND_JOBS_MODES)[number];

export function resolveBackgroundJobsMode(raw: string | undefined): BackgroundJobsMode {
  const value = raw?.trim().toLowerCase();
  if (!value) return "in-process";
  if ((BACKGROUND_JOBS_MODES as readonly string[]).includes(value)) return value as BackgroundJobsMode;
  throw new Error(`Invalid BACKGROUND_JOBS_MODE "${raw}". Supported values: ${BACKGROUND_JOBS_MODES.join(", ")}`);
}

/** True only when the API process itself should start the recurring job timers. */
export function shouldStartInProcessJobs(env: { NODE_ENV?: string; BACKGROUND_JOBS_MODE?: string }): boolean {
  return env.NODE_ENV === "production" && resolveBackgroundJobsMode(env.BACKGROUND_JOBS_MODE) === "in-process";
}
