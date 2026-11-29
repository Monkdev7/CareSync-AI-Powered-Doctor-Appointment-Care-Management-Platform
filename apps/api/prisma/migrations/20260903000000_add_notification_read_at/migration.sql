-- User-facing read state for notifications (independent of email delivery status)
ALTER TABLE "Notification" ADD COLUMN "readAt" TIMESTAMP(3);

-- Unread filtering/count and newest-first listing, per user
CREATE INDEX "Notification_userId_readAt_idx" ON "Notification"("userId", "readAt");
CREATE INDEX "Notification_userId_createdAt_idx" ON "Notification"("userId", "createdAt");
