/**
 * One-shot background-job cycle (pure: jobs and cleanup are injected).
 *
 * Runs every job once, in the given order, awaiting each before the next.
 * A failing job is recorded and the cycle continues with the remaining jobs
 * (they are independent: a failed reminder generation must not stop delivery of
 * what is already queued). Cleanup always runs last, after every job settled.
 * No timers are started here.
 */

export interface ScheduledJob {
  name: string;
  run: () => Promise<unknown>;
}

export interface JobOutcome {
  name: string;
  ok: boolean;
  durationMs: number;
  /** Sanitised error summary (never message bodies, payloads or secrets). */
  error?: string;
}

export interface RunOnceResult {
  ok: boolean;
  outcomes: JobOutcome[];
  /** Set when cleanup itself failed. */
  cleanupError?: string;
}

export interface RunOnceDeps {
  cleanup: () => Promise<void>;
  log?: (message: string) => void;
  error?: (message: string) => void;
  now?: () => number;
}

/**
 * A short, log-safe description of an error: Prisma errors are reduced to their
 * class and code (their messages can contain query values); other errors keep
 * only the first line of the message, truncated.
 */
export function sanitizeError(e: unknown): string {
  if (!e || typeof e !== "object") return "Unknown error";
  const err = e as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof err.name === "string" && err.name ? err.name : "Error";
  const code = typeof err.code === "string" && /^[A-Z0-9_]{1,20}$/i.test(err.code) ? ` ${err.code}` : "";
  if (name.startsWith("Prisma")) return `${name}${code}`;
  const first = typeof err.message === "string" ? err.message.split(/\r?\n/)[0].trim() : "";
  const message = first.length > 200 ? `${first.slice(0, 200)}…` : first;
  return message ? `${name}${code}: ${message}` : `${name}${code}`;
}

export async function runJobsOnce(jobs: ScheduledJob[], deps: RunOnceDeps): Promise<RunOnceResult> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const error = deps.error ?? ((m: string) => console.error(m));
  const now = deps.now ?? (() => Date.now());
  const outcomes: JobOutcome[] = [];
  let cleanupError: string | undefined;
  try {
    for (const job of jobs) {
      const started = now();
      try {
        await job.run();
        const durationMs = now() - started;
        outcomes.push({ name: job.name, ok: true, durationMs });
        log(`[jobs:run-once] ${job.name} succeeded in ${durationMs} ms`);
      } catch (e) {
        const durationMs = now() - started;
        const summary = sanitizeError(e);
        outcomes.push({ name: job.name, ok: false, durationMs, error: summary });
        error(`[jobs:run-once] ${job.name} failed after ${durationMs} ms: ${summary}`);
      }
    }
  } finally {
    try {
      await deps.cleanup();
    } catch (e) {
      cleanupError = sanitizeError(e);
      error(`[jobs:run-once] cleanup failed: ${cleanupError}`);
    }
  }
  const failedJobs = outcomes.filter((o) => !o.ok).map((o) => o.name);
  const ok = failedJobs.length === 0 && !cleanupError;
  if (ok) log(`[jobs:run-once] cycle complete: ${outcomes.length} jobs succeeded`);
  else error(`[jobs:run-once] cycle finished with failures: ${failedJobs.length ? failedJobs.join(", ") : "cleanup"}`);
  return { ok, outcomes, ...(cleanupError ? { cleanupError } : {}) };
}
