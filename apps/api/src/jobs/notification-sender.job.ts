import {
  processPendingNotifications,
  type NotificationScope,
} from "../notifications/notification.sender.js";
import { getEmailSender, UnavailableEmailSender } from "../notifications/email.sender.js";

/**
 * In-process guard: only one notification-processing run at a time in this
 * process. This prevents a slow run (for example a slow SMTP server) from
 * overlapping the next 30-second tick and sending the same rows twice.
 * It does NOT protect against several API instances running the worker, nor
 * against a crash between a successful send and the SENT update (delivery is
 * at-least-once).
 */
let running = false;
let skippedTicks = 0;
let lastUnavailableLogAt = 0;
const UNAVAILABLE_LOG_INTERVAL_MS = 5 * 60_000;
const SKIP_LOG_EVERY = 20;

/**
 * Notification sender job.
 * Processes pending/failed notifications from the outbox.
 * Safe to run repeatedly (idempotent).
 *
 * In production: scheduled every 30 seconds. The optional scope is only for
 * tests; the scheduler never passes one.
 */
export async function runNotificationSenderJob(scope?: NotificationScope): Promise<void> {
  if (running) {
    skippedTicks++;
    // Log the first skip, then only every SKIP_LOG_EVERY-th, to avoid flooding
    if (skippedTicks === 1 || skippedTicks % SKIP_LOG_EVERY === 0) {
      console.warn(`[notification-sender] previous run still in progress; skipped ${skippedTicks} tick(s)`);
    }
    return;
  }

  running = true;
  skippedTicks = 0;
  try {
    // Real delivery is required but not possible: leave notifications PENDING
    // (no attempts consumed, nothing marked SENT) until SMTP is configured.
    const sender = getEmailSender();
    if (sender instanceof UnavailableEmailSender) {
      const now = Date.now();
      if (now - lastUnavailableLogAt >= UNAVAILABLE_LOG_INTERVAL_MS) {
        lastUnavailableLogAt = now;
        console.error(`[notification-sender] email delivery unavailable (${sender.reason}); notifications stay pending`);
      }
      return;
    }

    const result = await processPendingNotifications(scope);
    if (result.processed > 0) {
      console.log(`[notification-sender] Processed ${result.processed}: ${result.sent} sent, ${result.failed} failed`);
    }
  } finally {
    running = false;
  }
}
