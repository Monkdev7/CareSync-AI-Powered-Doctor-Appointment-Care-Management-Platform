import { processPendingCalendarEvents, processPendingCalendarUpdates, processPendingCalendarDeletions } from "../calendar/calendar.sync.js";

/**
 * Calendar sync job. Processes PENDING CalendarEvent records (creation) and
 * PENDING_DELETE records (deletion after appointment cancellation).
 * Safe to run repeatedly (idempotent).
 * In production: scheduled via node-cron every 15 minutes.
 */
export async function runCalendarSyncJob(): Promise<void> {
  const result = await processPendingCalendarEvents();
  if (result.processed > 0) {
    console.log(`[calendar-sync] Processed ${result.processed}: ${result.synced} synced, ${result.failed} failed`);
  }
  const upd = await processPendingCalendarUpdates();
  if (upd.processed > 0) {
    console.log(`[calendar-sync] Updates ${upd.processed}: ${upd.updated} updated, ${upd.failed} failed`);
  }
  const del = await processPendingCalendarDeletions();
  if (del.processed > 0) {
    console.log(`[calendar-sync] Deletions ${del.processed}: ${del.deleted} deleted, ${del.failed} failed`);
  }
}
