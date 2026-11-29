-- Calendar deletion queue states for appointment cancellation.
-- PENDING_DELETE: remote event exists and must be deleted by the sync worker.
-- DELETED: no remote event remains (deleted, or never created).
ALTER TYPE "CalendarSyncStatus" ADD VALUE IF NOT EXISTS 'PENDING_DELETE';
ALTER TYPE "CalendarSyncStatus" ADD VALUE IF NOT EXISTS 'DELETED';
