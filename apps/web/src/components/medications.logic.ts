/**
 * Patient medication list: response parsing, display labels and the load flow
 * (no React, no browser globals, so it is tested directly).
 *
 * Backend contract: GET /api/medications (patient only) ->
 *   { data: { clinicDate, timeZone, medications: PatientMedication[] } }
 * Dates are clinic-local "YYYY-MM-DD"; schedule times are clinic wall-clock "HH:mm".
 *
 * A reminder's delivery status says whether the reminder NOTIFICATION went out.
 * It never says whether a dose was taken; CareSync does not record that.
 */

export type MedicationStatus = "UPCOMING" | "ACTIVE" | "COMPLETED" | "INACTIVE";
export type DeliveryStatus = "PENDING" | "SENT" | "FAILED";

export interface LatestReminder {
  scheduledDate: string;
  scheduledTime: string;
  deliveryStatus: DeliveryStatus;
  sentAt: string | null;
  readAt: string | null;
}

export interface PatientMedication {
  id: string;
  name: string;
  dosage: string;
  frequency: string;
  duration: string;
  instructions: string | null;
  startDate: string;
  endDate: string;
  isActive: boolean;
  status: MedicationStatus;
  scheduleTimes: string[];
  prescription: { instructions: string | null; createdAt: string };
  appointment: { date: string; doctorName: string };
  latestReminder: LatestReminder | null;
}

export interface MedicationList {
  clinicDate: string;
  timeZone: string;
  medications: PatientMedication[];
}

export interface ApiResult {
  data: any;
  error: { code?: string; message?: string } | null;
}

/** The subset of the shared API client (src/api.ts) used here. */
export interface MedicationsApi {
  get(url: string, token?: string | null): Promise<ApiResult>;
}

export const MEDICATIONS_URL = "/api/medications";

const STATUSES: MedicationStatus[] = ["ACTIVE", "UPCOMING", "COMPLETED", "INACTIVE"];
const DELIVERY: DeliveryStatus[] = ["PENDING", "SENT", "FAILED"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const optStr = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);

function parseReminder(value: unknown): LatestReminder | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  const status = r.deliveryStatus as DeliveryStatus;
  if (!DELIVERY.includes(status) || !DATE_RE.test(String(r.scheduledDate)) || !TIME_RE.test(String(r.scheduledTime))) return null;
  return { scheduledDate: String(r.scheduledDate), scheduledTime: String(r.scheduledTime), deliveryStatus: status, sentAt: str(r.sentAt), readAt: str(r.readAt) };
}

/** Keep only well-formed medications and only the documented fields. */
export function parseMedication(value: unknown): PatientMedication | null {
  if (!value || typeof value !== "object") return null;
  const m = value as Record<string, any>;
  const status = m.status as MedicationStatus;
  if (typeof m.id !== "string" || typeof m.name !== "string" || !STATUSES.includes(status)) return null;
  if (!DATE_RE.test(String(m.startDate)) || !DATE_RE.test(String(m.endDate))) return null;
  return {
    id: m.id,
    name: m.name,
    dosage: str(m.dosage) ?? "",
    frequency: str(m.frequency) ?? "",
    duration: str(m.duration) ?? "",
    instructions: optStr(m.instructions),
    startDate: m.startDate,
    endDate: m.endDate,
    isActive: m.isActive === true,
    status,
    scheduleTimes: Array.isArray(m.scheduleTimes) ? m.scheduleTimes.filter((t: unknown) => typeof t === "string" && TIME_RE.test(t)) : [],
    prescription: { instructions: optStr(m.prescription?.instructions), createdAt: str(m.prescription?.createdAt) ?? "" },
    appointment: { date: DATE_RE.test(String(m.appointment?.date)) ? m.appointment.date : "", doctorName: str(m.appointment?.doctorName) ?? "" },
    latestReminder: parseReminder(m.latestReminder),
  };
}

export function parseMedicationList(data: unknown): MedicationList | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (!Array.isArray(d.medications)) return null;
  return {
    clinicDate: DATE_RE.test(String(d.clinicDate)) ? String(d.clinicDate) : "",
    timeZone: str(d.timeZone) ?? "",
    medications: d.medications.map(parseMedication).filter((m): m is PatientMedication => m !== null),
  };
}

export type LoadResult = { ok: true; list: MedicationList } | { ok: false; message: string };

export async function loadMedications(api: MedicationsApi, token: string | null): Promise<LoadResult> {
  try {
    const res = await api.get(MEDICATIONS_URL, token);
    if (res.error) {
      const message = typeof res.error.message === "string" && res.error.message.trim() ? res.error.message : "Could not load your medications.";
      return { ok: false, message };
    }
    const list = parseMedicationList(res.data);
    if (!list) return { ok: false, message: "Could not load your medications." };
    return { ok: true, list };
  } catch {
    return { ok: false, message: "Could not reach the server. Please try again." };
  }
}

export const FREQUENCY_LABELS: Record<string, string> = {
  ONCE_DAILY: "Once daily",
  TWICE_DAILY: "Twice daily",
  THREE_TIMES_DAILY: "Three times daily",
  EVERY_8_HOURS: "Every 8 hours",
  EVERY_12_HOURS: "Every 12 hours",
};

/** Human label for a frequency; unknown values become "Some Value" rather than raw enum text. */
export function frequencyLabel(frequency: string): string {
  if (FREQUENCY_LABELS[frequency]) return FREQUENCY_LABELS[frequency];
  const words = frequency.toLowerCase().split("_").filter(Boolean);
  return words.length ? words.map((w, i) => (i === 0 ? w[0].toUpperCase() + w.slice(1) : w)).join(" ") : "Schedule not set";
}

export const STATUS_BADGES: Record<MedicationStatus, { label: string; className: string }> = {
  ACTIVE: { label: "Active", className: "badge-confirmed" },
  UPCOMING: { label: "Upcoming", className: "badge-pending" },
  COMPLETED: { label: "Completed", className: "badge-completed" },
  INACTIVE: { label: "Inactive", className: "badge-cancelled" },
};

/**
 * What to say about the latest reminder. Every wording is about the reminder
 * notification, never about whether the medication was taken.
 */
export function reminderSummary(r: LatestReminder | null): { label: string; detail: string; className: string } {
  if (!r) return { label: "No reminders yet", detail: "No reminder delivery record exists yet. Reminders are sent at the scheduled times.", className: "badge-pending" };
  const when = `${r.scheduledDate} at ${r.scheduledTime}`;
  if (r.deliveryStatus === "SENT") return { label: "Reminder sent", detail: `Reminder for ${when} was sent${r.readAt ? " and opened" : ""}.`, className: "badge-confirmed" };
  if (r.deliveryStatus === "FAILED") return { label: "Reminder not delivered", detail: `Reminder for ${when} could not be delivered.`, className: "badge-cancelled" };
  return { label: "Reminder queued", detail: `Reminder for ${when} is waiting to be sent.`, className: "badge-pending" };
}

export const ADHERENCE_NOTE = "Reminder status shows whether a reminder was sent to you. It does not record whether you took a dose.";

export function counts(list: PatientMedication[]): Record<MedicationStatus, number> {
  const c: Record<MedicationStatus, number> = { ACTIVE: 0, UPCOMING: 0, COMPLETED: 0, INACTIVE: 0 };
  for (const m of list) c[m.status]++;
  return c;
}
