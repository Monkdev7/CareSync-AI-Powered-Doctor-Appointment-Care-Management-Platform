/**
 * Doctor weekly working hours: validation, payload building and API flows
 * (no React, no browser globals, so it is tested directly).
 *
 * Backend contract (unchanged, see apps/api/src/doctors):
 * - GET   /api/doctors/:id/working-hours    -> rows { dayOfWeek, startTime, endTime, isActive }
 * - PUT   /api/doctors/:id/working-hours    -> { hours: [1..7 entries, one per day] }; each entry needs
 *                                              HH:mm times with startTime < endTime, even when inactive;
 *                                              days that are left out are not changed
 * - PATCH /api/doctors/:id                  -> { consultationDurationMin: 5..120 }
 * Times are the clinic's local wall-clock times (HH:mm); no time zone conversion happens.
 */

export type DayId = "MONDAY" | "TUESDAY" | "WEDNESDAY" | "THURSDAY" | "FRIDAY" | "SATURDAY" | "SUNDAY";

export const DAYS: ReadonlyArray<{ id: DayId; label: string }> = [
  { id: "MONDAY", label: "Monday" },
  { id: "TUESDAY", label: "Tuesday" },
  { id: "WEDNESDAY", label: "Wednesday" },
  { id: "THURSDAY", label: "Thursday" },
  { id: "FRIDAY", label: "Friday" },
  { id: "SATURDAY", label: "Saturday" },
  { id: "SUNDAY", label: "Sunday" },
];

export interface DaySchedule {
  day: DayId;
  enabled: boolean;
  start: string;
  end: string;
}

export const DEFAULT_START = "09:00";
export const DEFAULT_END = "17:00";
export const MIN_DURATION = 5;
export const MAX_DURATION = 120;
/** Same pattern the API validates with. */
export const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface ApiResult {
  data: any;
  error: { code?: string; message?: string; details?: Array<{ message?: string }> } | null;
}

/** The subset of the shared API client (src/api.ts) used here. */
export interface HoursApi {
  get(url: string, token?: string | null): Promise<ApiResult>;
  post(url: string, body: any, token?: string | null): Promise<ApiResult>;
  put(url: string, body: any, token?: string | null): Promise<ApiResult>;
  patch(url: string, body: any, token?: string | null): Promise<ApiResult>;
}

const hoursUrl = (doctorId: string) => `/api/doctors/${doctorId}/working-hours`;
const doctorUrl = (doctorId: string) => `/api/doctors/${doctorId}`;

/** Every day off, with the default times prefilled for when a day is switched on. */
export function emptySchedule(): DaySchedule[] {
  return DAYS.map((d) => ({ day: d.id, enabled: false, start: DEFAULT_START, end: DEFAULT_END }));
}

/** Suggested starting point for a doctor with no schedule: Monday to Friday, 09:00 to 17:00. */
export function defaultSchedule(): DaySchedule[] {
  return emptySchedule().map((d, i) => ({ ...d, enabled: i < 5 }));
}

/** Turn GET working-hours rows into the seven editable days (days without a row are off). Null when malformed. */
export function fromApi(rows: unknown): DaySchedule[] | null {
  if (!Array.isArray(rows)) return null;
  const days = emptySchedule();
  for (const row of rows) {
    const r = row as { dayOfWeek?: unknown; startTime?: unknown; endTime?: unknown; isActive?: unknown } | null;
    const target = days.find((d) => d.day === r?.dayOfWeek);
    if (!target || !r) continue;
    target.enabled = r.isActive === true;
    if (typeof r.startTime === "string" && TIME_REGEX.test(r.startTime)) target.start = r.startTime;
    if (typeof r.endTime === "string" && TIME_REGEX.test(r.endTime)) target.end = r.endTime;
  }
  return days;
}

const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const timesOk = (d: DaySchedule) => TIME_REGEX.test(d.start) && TIME_REGEX.test(d.end) && d.start < d.end;

export interface ScheduleValidation {
  valid: boolean;
  dayErrors: Partial<Record<DayId, string>>;
  durationError: string | null;
  /** Not errors, but worth showing (for example: no working days at all). */
  warnings: string[];
}

export function validateDuration(durationMin: unknown): string | null {
  if (typeof durationMin !== "number" || !Number.isInteger(durationMin)) return "Enter the consultation length in whole minutes.";
  if (durationMin < MIN_DURATION || durationMin > MAX_DURATION) return `Consultation length must be between ${MIN_DURATION} and ${MAX_DURATION} minutes.`;
  return null;
}

/**
 * Check a weekly schedule. Each day has one window, so windows cannot overlap;
 * what can be wrong is a missing or reversed time, or a window too short to fit
 * one consultation. Days that are off are not checked (their times are not used).
 */
export function validateSchedule(days: DaySchedule[], durationMin: unknown): ScheduleValidation {
  const dayErrors: Partial<Record<DayId, string>> = {};
  const durationError = validateDuration(durationMin);
  for (const d of days) {
    if (!d.enabled) continue;
    if (!TIME_REGEX.test(d.start) || !TIME_REGEX.test(d.end)) {
      dayErrors[d.day] = "Enter a start and an end time.";
    } else if (d.start >= d.end) {
      dayErrors[d.day] = "Start time must be earlier than end time.";
    } else if (!durationError && toMinutes(d.end) - toMinutes(d.start) < (durationMin as number)) {
      dayErrors[d.day] = `Window is shorter than one ${durationMin}-minute consultation.`;
    }
  }
  const warnings: string[] = [];
  if (!days.some((d) => d.enabled)) warnings.push("No working days selected: this doctor will have no bookable slots.");
  return { valid: Object.keys(dayErrors).length === 0 && !durationError, dayErrors, durationError, warnings };
}

/**
 * The PUT body: all seven days, so the saved week always matches the editor.
 * A day that is off keeps valid placeholder times (the API checks them too).
 */
export function toPayload(days: DaySchedule[]) {
  return {
    hours: days.map((d) => {
      const usable = timesOk(d);
      return {
        dayOfWeek: d.day,
        startTime: usable ? d.start : DEFAULT_START,
        endTime: usable ? d.end : DEFAULT_END,
        isActive: d.enabled,
      };
    }),
  };
}

/** Whether two schedules differ. Times of days that are off do not count. */
export function schedulesDiffer(a: DaySchedule[], b: DaySchedule[]): boolean {
  return DAYS.some((x) => {
    const p = a.find((d) => d.day === x.id);
    const q = b.find((d) => d.day === x.id);
    if (!p || !q) return true;
    if (p.enabled !== q.enabled) return true;
    return p.enabled && (p.start !== q.start || p.end !== q.end);
  });
}

function errorText(result: ApiResult, fallback: string): string {
  const details = result.error?.details;
  if (Array.isArray(details) && details.length > 0) {
    const joined = details.map((d) => d?.message).filter((m): m is string => typeof m === "string" && m.trim() !== "").join(". ");
    if (joined) return joined;
  }
  const message = result.error?.message;
  return typeof message === "string" && message.trim() ? message : fallback;
}

const NETWORK_ERROR = "Could not reach the server. Please try again.";

export type LoadResult =
  | { ok: true; days: DaySchedule[]; /** the doctor has no saved working hours yet */ isNew: boolean }
  | { ok: false; message: string };

/** Load a doctor's schedule. A doctor with no rows gets the suggested weekday schedule, flagged as new. */
export async function loadWorkingHours(api: HoursApi, token: string | null, doctorId: string): Promise<LoadResult> {
  try {
    const res = await api.get(hoursUrl(doctorId), token);
    if (res.error) return { ok: false, message: errorText(res, "Could not load the working hours.") };
    const days = fromApi(res.data);
    if (!days) return { ok: false, message: "Could not load the working hours." };
    const isNew = Array.isArray(res.data) && res.data.length === 0;
    return { ok: true, days: isNew ? defaultSchedule() : days, isNew };
  } catch {
    return { ok: false, message: NETWORK_ERROR };
  }
}

export type SaveResult =
  | { ok: true; hoursSaved: boolean; durationSaved: boolean }
  | { ok: false; stage: "validation" | "hours" | "duration"; message: string; hoursSaved: boolean };

/**
 * Save an existing doctor's changes through the existing endpoints: the weekly
 * hours (PUT) and, only when it changed, the consultation length (PATCH).
 * Nothing is sent when the schedule is invalid. `hoursSaved` tells the caller
 * which part already went through if the second request fails.
 */
export async function saveWorkingHours(
  api: HoursApi,
  token: string | null,
  doctorId: string,
  days: DaySchedule[],
  durationMin: number,
  changes: { hours: boolean; duration: boolean }
): Promise<SaveResult> {
  const check = validateSchedule(days, durationMin);
  if (!check.valid) return { ok: false, stage: "validation", message: "Fix the highlighted problems before saving.", hoursSaved: false };

  let hoursSaved = false;
  if (changes.hours) {
    try {
      const res = await api.put(hoursUrl(doctorId), toPayload(days), token);
      if (res.error) return { ok: false, stage: "hours", message: errorText(res, "Could not save the working hours."), hoursSaved: false };
      hoursSaved = true;
    } catch {
      return { ok: false, stage: "hours", message: NETWORK_ERROR, hoursSaved: false };
    }
  }
  if (changes.duration) {
    try {
      const res = await api.patch(doctorUrl(doctorId), { consultationDurationMin: durationMin }, token);
      if (res.error) return { ok: false, stage: "duration", message: errorText(res, "Could not save the consultation length."), hoursSaved };
    } catch {
      return { ok: false, stage: "duration", message: NETWORK_ERROR, hoursSaved };
    }
  }
  return { ok: true, hoursSaved, durationSaved: changes.duration };
}

export interface NewDoctorPayload {
  consultationDurationMin: number;
  [key: string]: unknown;
}

export type CreateResult =
  | { stage: "complete"; doctorId: string }
  | { stage: "invalid"; validation: ScheduleValidation }
  | { stage: "create-failed"; message: string }
  | { stage: "schedule-failed"; doctorId: string; message: string };

/** Message shown when the doctor exists but the schedule did not save. */
export function partialSuccessMessage(reason: string): string {
  return `Doctor account created, but the working hours could not be saved: ${reason} The doctor has no bookable slots until a schedule is saved. Retry below; no second account will be created.`;
}

/**
 * Create a doctor and save their schedule. The schedule is validated first so an
 * invalid one never leaves a half-configured doctor. If the account is created but
 * the schedule fails, the result carries the new doctor's id so the caller can
 * retry the schedule alone (retryScheduleSave) without creating another account.
 */
export async function createDoctorWithSchedule(
  api: HoursApi,
  token: string | null,
  doctor: NewDoctorPayload,
  days: DaySchedule[]
): Promise<CreateResult> {
  const validation = validateSchedule(days, doctor.consultationDurationMin);
  if (!validation.valid) return { stage: "invalid", validation };

  let doctorId: string;
  try {
    const res = await api.post("/api/doctors", doctor, token);
    if (res.error || !res.data?.id || typeof res.data.id !== "string") {
      return { stage: "create-failed", message: res.error ? errorText(res, "Could not create the doctor.") : "Could not create the doctor." };
    }
    doctorId = res.data.id;
  } catch {
    return { stage: "create-failed", message: NETWORK_ERROR };
  }

  const saved = await retryScheduleSave(api, token, doctorId, days, doctor.consultationDurationMin);
  return saved.ok ? { stage: "complete", doctorId } : { stage: "schedule-failed", doctorId, message: saved.message };
}

/** Save only the weekly hours for a doctor that already exists (used to retry after a partial failure). */
export function retryScheduleSave(api: HoursApi, token: string | null, doctorId: string, days: DaySchedule[], durationMin: number): Promise<SaveResult> {
  return saveWorkingHours(api, token, doctorId, days, durationMin, { hours: true, duration: false });
}
