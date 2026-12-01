/**
 * Daily reminder times per medication frequency, as clinic wall-clock "HH:mm"
 * times (the clinic time zone, never the server's).
 *
 * This is the single source of truth: the reminder job uses it to decide when to
 * create reminders, and the patient medication API uses it to show the schedule.
 */
export const FREQUENCY_TIMES: Record<string, string[]> = {
  ONCE_DAILY: ["08:00"],
  TWICE_DAILY: ["08:00", "20:00"],
  THREE_TIMES_DAILY: ["08:00", "14:00", "20:00"],
  EVERY_8_HOURS: ["06:00", "14:00", "22:00"],
  EVERY_12_HOURS: ["08:00", "20:00"],
};

/** Used for a frequency that has no entry above. */
export const DEFAULT_REMINDER_TIMES: readonly string[] = ["08:00"];

/** The daily reminder times for a frequency (a copy, so callers cannot change the shared mapping). */
export function scheduleTimesFor(frequency: string): string[] {
  return [...(FREQUENCY_TIMES[frequency] ?? DEFAULT_REMINDER_TIMES)];
}
