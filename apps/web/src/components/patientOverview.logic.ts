/**
 * Patient Overview: derived figures and display helpers (no React, no browser
 * globals except where a value is passed in, so it is tested directly).
 *
 * Every number shown comes from data the dashboard already loads:
 *   GET /api/appointments  (the patient's own appointments)
 *   GET /api/doctors       (doctors the patient can book)
 * Nothing is estimated or invented.
 */

export interface OverviewAppointment {
  id: string;
  status: string;
  slotDate: string;
  slotStartTime: string;
  slotEndTime?: string;
  doctorProfile?: { user?: { firstName?: string; lastName?: string } | null; specialisation?: { name?: string } | null } | null;
}

export interface OverviewDoctor {
  id: string;
  user: { firstName: string; lastName: string };
  specialisation?: { name?: string } | null;
  consultationDurationMin?: number;
  qualifications?: string[];
}

export type LoadPhase = "loading" | "loaded" | "error";

export interface OverviewStats {
  upcoming: number;
  completed: number;
  doctors: number;
  totalVisits: number;
}

/**
 * Same definitions the dashboard has always used: Upcoming = CONFIRMED,
 * Completed = COMPLETED, Total visits = all of the patient's appointments.
 */
export function overviewStats(appointments: OverviewAppointment[], doctors: OverviewDoctor[]): OverviewStats {
  return {
    upcoming: appointments.filter((a) => a.status === "CONFIRMED").length,
    completed: appointments.filter((a) => a.status === "COMPLETED").length,
    doctors: doctors.length,
    totalVisits: appointments.length,
  };
}

/** A stat value, or a dash while its data is not (successfully) loaded: never a guessed 0. */
export const statDisplay = (value: number, phase: LoadPhase): string => (phase === "loaded" ? String(value) : "—");

const dayOf = (a: OverviewAppointment) => String(a.slotDate).slice(0, 10);

/** Confirmed appointments, soonest first (date, then start time). */
export function upcomingAppointments(appointments: OverviewAppointment[], limit = 4): OverviewAppointment[] {
  return appointments
    .filter((a) => a.status === "CONFIRMED")
    .sort((a, b) => dayOf(a).localeCompare(dayOf(b)) || String(a.slotStartTime).localeCompare(String(b.slotStartTime)))
    .slice(0, limit);
}

/** Greeting for the local hour: morning before 12, afternoon before 17, evening after. */
export function greeting(hour: number): string {
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

/** "Wednesday, 2 December 2026" for the given local date. */
export function longDate(d: Date): string {
  return new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(d);
}

/** Day number and short month for an appointment (the date is a calendar date, so UTC is used). */
export function dateTile(slotDate: string): { day: string; month: string; weekday: string } {
  const t = Date.parse(`${String(slotDate).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(t)) return { day: "", month: "", weekday: "" };
  const d = new Date(t);
  return {
    day: String(d.getUTCDate()),
    month: new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" }).format(d),
    weekday: new Intl.DateTimeFormat("en", { weekday: "short", timeZone: "UTC" }).format(d),
  };
}

export const doctorName = (u?: { firstName?: string; lastName?: string } | null) =>
  `Dr. ${u?.firstName ?? ""} ${u?.lastName ?? ""}`.replace(/\s+/g, " ").trim();

export const initialsOf = (u?: { firstName?: string; lastName?: string } | null) =>
  `${u?.firstName?.[0] ?? ""}${u?.lastName?.[0] ?? ""}`.toUpperCase();

/** "10:00 – 10:20", or just the start time when there is no end time. */
export const timeRange = (start: string, end?: string) => (end ? `${start} – ${end}` : start);

/** Short subtitle under the greeting, describing the real situation. */
export function welcomeSubtitle(stats: OverviewStats, phase: LoadPhase): string {
  if (phase === "loading") return "Loading your healthcare overview…";
  if (phase === "error") return "Your appointments could not be loaded right now.";
  if (stats.upcoming === 0) return "You have no upcoming appointments. Book a consultation whenever you need one.";
  return `You have ${stats.upcoming} upcoming appointment${stats.upcoming === 1 ? "" : "s"}.`;
}
