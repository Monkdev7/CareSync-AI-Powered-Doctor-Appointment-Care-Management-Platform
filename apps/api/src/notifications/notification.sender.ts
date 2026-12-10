import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";
import { getEmailSender } from "./email.sender.js";
import {
  APPOINTMENT_REMINDER_REFERENCE_TYPE,
  isQueuedAppointmentReminderValid,
  discardStaleAppointmentReminder,
} from "./appointment-reminder.shared.js";

/**
 * Optional extra filter for the notification worker. The background job never
 * passes one (it processes every notification). Tests pass a filter so they
 * only touch their own fixtures, never other records in a shared local database.
 */
export type NotificationScope = Prisma.NotificationWhereInput;

/**
 * Deterministic email idempotency key for a notification: every delivery
 * attempt of the same notification uses the same key. (Resend keeps keys for
 * 24 hours; this is retry protection, not permanent deduplication.)
 */
export const notificationIdempotencyKey = (notificationId: string) => `caresync-notification-${notificationId}`;

/**
 * Process pending notifications (outbox sender).
 *
 * Algorithm (per ARCHITECTURE_REVISED.md):
 * 1. SELECT notifications WHERE status = 'PENDING' AND attempts = 0
 *    OR status = 'FAILED' AND retry eligible (backoff elapsed, attempts < maxAttempts)
 * 2. For each: attempt email send
 * 3. Success: status = SENT, sentAt = now
 * 4. Failure: status = FAILED, attempts++, lastAttemptAt = now, errorMessage
 *
 * Idempotent: already-SENT notifications are never reprocessed.
 * Safe for repeated execution.
 */
export async function processPendingNotifications(scope?: NotificationScope): Promise<{
  processed: number;
  sent: number;
  failed: number;
  /** Stale appointment reminders discarded instead of delivered. */
  suppressed: number;
}> {
  const now = new Date();

  // Find eligible notifications. The optional scope is ANDed with the whole OR
  // below, so it constrains both pending and retry-eligible failed rows.
  const notifications = await prisma.notification.findMany({
    where: {
      OR: [
        { status: "PENDING", attempts: 0 },
        { status: "FAILED", attempts: { lt: 3 } },
      ],
      ...(scope ? { AND: [scope] } : {}),
    },
    include: { user: { select: { email: true } } },
    orderBy: { createdAt: "asc" },
    take: 50,
  });

  // Filter retry-eligible (backoff check)
  const eligible = notifications.filter((n) => {
    if (n.status === "PENDING" && n.attempts === 0) return true;
    if (n.status !== "FAILED") return false;
    if (n.attempts >= n.maxAttempts) return false;
    if (!n.lastAttemptAt) return true;
    const backoffMs = Math.pow(2, n.attempts) * 60_000;
    const nextRetryAt = new Date(n.lastAttemptAt.getTime() + backoffMs);
    return now >= nextRetryAt;
  });

  const sender = getEmailSender();
  let sent = 0;
  let failed = 0;
  let suppressed = 0;

  for (const notification of eligible) {
    try {
      // A queued appointment reminder is only delivered while its appointment is
      // still CONFIRMED in the slot it was generated for (tracking-row check).
      if (
        notification.type === "APPOINTMENT_REMINDER" &&
        notification.referenceType === APPOINTMENT_REMINDER_REFERENCE_TYPE &&
        !(await isQueuedAppointmentReminderValid(notification.referenceId))
      ) {
        await discardStaleAppointmentReminder(notification.id, notification.referenceId);
        suppressed++;
        continue;
      }

      await sender.send({
        to: notification.user.email,
        subject: notification.subject,
        body: notification.body,
        // Same key on every retry of this notification (providers may deduplicate with it)
        idempotencyKey: notificationIdempotencyKey(notification.id),
      });

      await prisma.notification.update({
        where: { id: notification.id },
        data: {
          status: "SENT",
          sentAt: now,
          attempts: notification.attempts + 1,
          lastAttemptAt: now,
        },
      });
      sent++;
    } catch (error: any) {
      const newAttempts = notification.attempts + 1;
      await prisma.notification.update({
        where: { id: notification.id },
        data: {
          status: newAttempts >= notification.maxAttempts ? "FAILED" : "FAILED",
          attempts: newAttempts,
          lastAttemptAt: now,
          errorMessage: error.message || "Delivery failed",
        },
      });
      failed++;
    }
  }

  return { processed: eligible.length, sent, failed, suppressed };
}
