/**
 * All / Upcoming / Completed filters for the patient Appointments list.
 *
 * Dates: appointments store a clinic-local calendar date (slotDate, sent as
 * "YYYY-MM-DDT00:00:00.000Z") and a clinic-local "HH:mm" start time. The date is
 * read as text (dateOf), never through new Date(), so no UTC shift can move it to
 * another day. "Now" is the browser's local date and time, the same convention the
 * cancel/reschedule actions use; the frontend is not told the clinic time zone.
 */
import { dateOf, todayString } from "./appointmentActions.logic";

export type AppointmentFilter = "all" | "upcoming" | "completed";

export const APPOINTMENT_FILTERS: { id: AppointmentFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "upcoming", label: "Upcoming" },
  { id: "completed", label: "Completed" },
];

export interface FilterableAppointment {
  id: string;
  status: string;
  slotDate: string;
  slotStartTime: string;
}

/** Browser-local "HH:mm". */
export function nowTime(now: Date): string {
  return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
}

/** A CONFIRMED appointment whose date and start time have not passed (a start at this exact minute counts as passed). */
export function isUpcoming(a: FilterableAppointment, now: Date): boolean {
  if (a.status !== "CONFIRMED") return false;
  const day = dateOf(a);
  const today = todayString(now);
  if (day !== today) return day > today;
  return String(a.slotStartTime) > nowTime(now);
}

/** Sort key "YYYY-MM-DD HH:mm"; zero-padded text sorts in time order. */
const whenKey = (a: FilterableAppointment) => `${dateOf(a)} ${a.slotStartTime}`;

function compare(a: FilterableAppointment, b: FilterableAppointment, direction: 1 | -1): number {
  const ka = whenKey(a), kb = whenKey(b);
  if (ka !== kb) return ka < kb ? -direction : direction;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; // stable tie-break
}

/**
 * Upcoming: soonest first. All and Completed: most recent first.
 * Returns a new array; the input is not modified.
 */
export function filterAppointments<T extends FilterableAppointment>(list: T[], filter: AppointmentFilter, now: Date): T[] {
  if (filter === "upcoming") return list.filter((a) => isUpcoming(a, now)).sort((a, b) => compare(a, b, 1));
  const kept = filter === "completed" ? list.filter((a) => a.status === "COMPLETED") : list.slice();
  return kept.sort((a, b) => compare(a, b, -1));
}

export function filterCounts(list: FilterableAppointment[], now: Date): Record<AppointmentFilter, number> {
  return {
    all: list.length,
    upcoming: list.filter((a) => isUpcoming(a, now)).length,
    completed: list.filter((a) => a.status === "COMPLETED").length,
  };
}

export const FILTER_EMPTY: Record<AppointmentFilter, { title: string; text: string }> = {
  all: { title: "No appointments", text: "Book a consultation to get started." },
  upcoming: { title: "No upcoming appointments", text: "Confirmed appointments that haven't started yet appear here." },
  completed: { title: "No completed appointments", text: "Appointments your doctor has completed appear here." },
};

/** Next tab for arrow / Home / End keys (wraps around); null for other keys. */
export function nextFilter(current: AppointmentFilter, key: string): AppointmentFilter | null {
  const ids = APPOINTMENT_FILTERS.map((f) => f.id);
  const i = ids.indexOf(current);
  if (key === "ArrowRight") return ids[(i + 1) % ids.length];
  if (key === "ArrowLeft") return ids[(i - 1 + ids.length) % ids.length];
  if (key === "Home") return ids[0];
  if (key === "End") return ids[ids.length - 1];
  return null;
}
