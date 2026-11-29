import { prisma } from "../db.js";
import { AppError } from "../appointments/appointment.service.js";
import type { ListNotificationsQuery } from "./notification.schemas.js";

/**
 * Public notification fields. Delivery internals (userId, attempts,
 * maxAttempts, lastAttemptAt, errorMessage, sentAt) are never exposed.
 */
const PUBLIC_SELECT = {
  id: true,
  type: true,
  subject: true,
  body: true,
  status: true,
  referenceId: true,
  referenceType: true,
  createdAt: true,
  readAt: true,
} as const;

/** List the user's own notifications, newest first. */
export async function listNotifications(userId: string, query: ListNotificationsQuery) {
  return prisma.notification.findMany({
    where: { userId, ...(query.unread ? { readAt: null } : {}) },
    select: PUBLIC_SELECT,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: query.limit,
    skip: query.offset,
  });
}

/** Count the user's own unread notifications (readAt IS NULL). */
export async function countUnreadNotifications(userId: string): Promise<number> {
  return prisma.notification.count({ where: { userId, readAt: null } });
}

/**
 * Mark one of the user's own notifications as read.
 *
 * The ownership filter and the write are one statement (updateMany with id,
 * userId and readAt null), so there is no check-then-write gap. An already-read
 * notification is left untouched, which preserves the original readAt.
 * Only readAt is written; delivery status and retry fields are never modified.
 * A missing id and another user's id are indistinguishable (404).
 */
export async function markNotificationRead(userId: string, notificationId: string) {
  await prisma.notification.updateMany({
    where: { id: notificationId, userId, readAt: null },
    data: { readAt: new Date() },
  });

  const notification = await prisma.notification.findFirst({
    where: { id: notificationId, userId },
    select: PUBLIC_SELECT,
  });
  if (!notification) {
    throw new AppError(404, "NOT_FOUND", "Notification not found");
  }
  return notification;
}
