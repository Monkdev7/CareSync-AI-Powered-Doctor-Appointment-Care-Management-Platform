import { runSlotHoldExpiryCleanup } from "./slot-hold-expiry.job.js";
import { runNotificationSenderJob } from "./notification-sender.job.js";
import { runCalendarSyncJob } from "./calendar-sync.job.js";
import { runMedicationReminderJob } from "./medication-reminder.job.js";
import { runAppointmentReminderJob } from "./appointment-reminder.job.js";
import { isEmailDeliveryAvailable } from "../notifications/email.sender.js";
import type { ScheduledJob } from "./run-once.logic.js";

export interface JobFunctions {
  slotHoldExpiry: () => Promise<unknown>;
  appointmentReminders: () => Promise<unknown>;
  medicationReminders: () => Promise<unknown>;
  notificationSender: () => Promise<unknown>;
  calendarSync: () => Promise<unknown>;
  emailDeliveryAvailable: () => boolean;
}

/** The same five job functions startJobs() schedules in-process. */
export const DEFAULT_JOB_FUNCTIONS: JobFunctions = {
  slotHoldExpiry: runSlotHoldExpiryCleanup,
  appointmentReminders: runAppointmentReminderJob,
  medicationReminders: runMedicationReminderJob,
  notificationSender: runNotificationSenderJob,
  calendarSync: runCalendarSyncJob,
  emailDeliveryAvailable: isEmailDeliveryAvailable,
};

/**
 * One background cycle, in dependency order:
 * 1. slot-hold-expiry       release expired holds first (independent cleanup);
 * 2. appointment-reminders  queue due appointment reminders (patient + doctor);
 * 3. medication-reminders   queue due medication reminders;
 * 4. notification-sender    deliver everything queued, including the reminders
 *                           just created by 2 and 3 (and booking, cancellation,
 *                           reschedule and leave notifications);
 * 5. calendar-sync          Google Calendar creates, then updates, then deletes
 *                           (independent of email).
 * When email delivery is unavailable (misconfigured provider) the sender job
 * would only log and return, so the cycle reports it as a failure instead.
 */
export function buildScheduledJobs(fns: JobFunctions = DEFAULT_JOB_FUNCTIONS): ScheduledJob[] {
  return [
    { name: "slot-hold-expiry", run: fns.slotHoldExpiry },
    { name: "appointment-reminders", run: fns.appointmentReminders },
    { name: "medication-reminders", run: fns.medicationReminders },
    {
      name: "notification-sender",
      run: async () => {
        if (!fns.emailDeliveryAvailable()) {
          throw new Error("Email delivery unavailable; check EMAIL_PROVIDER and its settings (notifications stay pending)");
        }
        await fns.notificationSender();
      },
    },
    { name: "calendar-sync", run: fns.calendarSync },
  ];
}
