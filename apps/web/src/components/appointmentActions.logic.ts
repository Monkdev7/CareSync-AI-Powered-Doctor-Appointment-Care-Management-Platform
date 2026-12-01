/**
 * Patient appointment cancellation and rescheduling: eligibility, request
 * building and API flows (no React, no browser globals, so it is tested directly).
 *
 * Backend contracts (unchanged, see apps/api/src/appointments):
 * - POST /api/appointments/:id/cancel       { reason?: string (<= 500) }
 * - GET  /api/doctors/:doctorId/availability?date=YYYY-MM-DD   -> { data: { slots: [{ startTime, endTime }] } }
 * - POST /api/appointments/hold             { doctorProfileId, slotDate, slotStartTime, slotEndTime } -> { data: { id } }
 * - POST /api/appointments/:id/reschedule   { holdId, expectedSlotDate, expectedSlotStartTime }
 * Error codes used: INVALID_STATUS, VISIT_NOTE_EXISTS, NOT_FOUND, APPOINTMENT_CHANGED, HOLD_EXPIRED,
 * HOLD_DOCTOR_MISMATCH, SAME_SLOT, SLOT_UNAVAILABLE, SLOT_ALREADY_BOOKED, DOCTOR_NOT_FOUND.
 * Times are the clinic's local wall-clock times (HH:mm); dates are YYYY-MM-DD.
 */

export interface AppointmentLike {
  id: string;
  status: string;
  /** ISO timestamp of the (UTC-midnight) slot date, or YYYY-MM-DD. */
  slotDate: string;
  slotStartTime: string;
  slotEndTime: string;
  doctorProfileId?: string;
  doctorProfile?: { id?: string } | null;
}

export interface Slot {
  startTime: string;
  endTime: string;
}

export interface ApiResult {
  data: any;
  error: { code?: string; message?: string } | null;
}

/** The subset of the shared API client (src/api.ts) used here. */
export interface ActionsApi {
  get(url: string, token?: string | null): Promise<ApiResult>;
  post(url: string, body: any, token?: string | null): Promise<ApiResult>;
}

export const MAX_REASON_LENGTH = 500;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
const NETWORK_ERROR = "Could not reach the server. Please try again.";

/** The appointment's date as YYYY-MM-DD. */
export const dateOf = (a: Pick<AppointmentLike, "slotDate">): string => String(a.slotDate).slice(0, 10);

/** Today's date in the browser's local time, YYYY-MM-DD. */
export function todayString(now: Date = new Date()): string {
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${m}-${d}`;
}

export const doctorIdOf = (a: AppointmentLike): string | null => a.doctorProfileId || a.doctorProfile?.id || null;

export const formatWhen = (date: string, start: string, end: string) => `${date}, ${start} – ${end}`;

export interface ActionAvailability {
  /** Why the action is unavailable, or null when it can be used. */
  cancel: string | null;
  reschedule: string | null;
}

/**
 * Which actions are allowed. Only upcoming CONFIRMED appointments qualify.
 * (A visit note also blocks both actions, but that is only known to the server,
 * which answers 409 VISIT_NOTE_EXISTS; the message is shown.)
 */
export function actionAvailability(appt: AppointmentLike, today: string = todayString()): ActionAvailability {
  if (appt.status !== "CONFIRMED") {
    const reason =
      appt.status === "CANCELLED" ? "This appointment is already cancelled."
      : appt.status === "COMPLETED" ? "This appointment is completed."
      : "Only confirmed appointments can be changed.";
    return { cancel: reason, reschedule: reason };
  }
  if (dateOf(appt) < today) {
    const reason = "This appointment date has passed.";
    return { cancel: reason, reschedule: reason };
  }
  return { cancel: null, reschedule: doctorIdOf(appt) ? null : "The doctor for this appointment is unavailable." };
}

/** Message shown to the patient: the server's message when it sent one, otherwise a generic one. */
function messageOf(result: ApiResult, fallback: string): string {
  const m = result.error?.message;
  return typeof m === "string" && m.trim() ? m : fallback;
}

export type ActionResult = { ok: true } | { ok: false; code: string | null; message: string };

/** Run a refresh callback after a successful change; a refresh failure never turns success into failure. */
async function afterSuccess(onSuccess?: () => Promise<void> | void) {
  try {
    await onSuccess?.();
  } catch {
    // The change itself succeeded; the next manual refresh will show it.
  }
}

/** Cancel an appointment. The reason is optional and trimmed; nothing is sent if it is too long. */
export async function cancelFlow(
  api: ActionsApi,
  token: string | null,
  appointmentId: string,
  reason: string,
  onSuccess?: () => Promise<void> | void
): Promise<ActionResult> {
  const clean = reason.trim();
  if (clean.length > MAX_REASON_LENGTH) {
    return { ok: false, code: "VALIDATION_ERROR", message: `Reason must be ${MAX_REASON_LENGTH} characters or fewer.` };
  }
  try {
    const res = await api.post(`/api/appointments/${appointmentId}/cancel`, clean ? { reason: clean } : {}, token);
    if (res.error) return { ok: false, code: res.error.code ?? null, message: messageOf(res, "Could not cancel the appointment.") };
  } catch {
    return { ok: false, code: null, message: NETWORK_ERROR };
  }
  await afterSuccess(onSuccess);
  return { ok: true };
}

/**
 * Cancel an appointment object, but only if it is eligible (confirmed and not in
 * the past). An ineligible appointment, such as one that is already cancelled,
 * never reaches the API.
 */
export async function guardedCancel(
  api: ActionsApi,
  token: string | null,
  appointment: AppointmentLike,
  reason: string,
  onSuccess?: () => Promise<void> | void,
  today: string = todayString()
): Promise<ActionResult> {
  const blocked = actionAvailability(appointment, today).cancel;
  if (blocked) return { ok: false, code: "INELIGIBLE", message: blocked };
  return cancelFlow(api, token, appointment.id, reason, onSuccess);
}

export type SlotsResult = { ok: true; slots: Slot[] } | { ok: false; message: string };

/** Available slots for the appointment's doctor on one date, sorted by start time. */
export async function loadAvailableSlots(
  api: ActionsApi,
  token: string | null,
  doctorProfileId: string,
  date: string,
  today: string = todayString()
): Promise<SlotsResult> {
  if (!DATE_REGEX.test(date)) return { ok: false, message: "Choose a date." };
  if (date < today) return { ok: false, message: "Choose today or a later date." };
  try {
    const res = await api.get(`/api/doctors/${doctorProfileId}/availability?date=${date}`, token);
    if (res.error) return { ok: false, message: messageOf(res, "Could not load available times.") };
    const raw = res.data?.slots;
    if (!Array.isArray(raw)) return { ok: false, message: "Could not load available times." };
    const slots = raw
      .filter((s): s is Slot => !!s && typeof s.startTime === "string" && typeof s.endTime === "string" && TIME_REGEX.test(s.startTime) && TIME_REGEX.test(s.endTime))
      .sort((a, b) => a.startTime.localeCompare(b.startTime));
    return { ok: true, slots };
  } catch {
    return { ok: false, message: NETWORK_ERROR };
  }
}

export interface RescheduleTarget {
  date: string;
  startTime: string;
  endTime: string;
}

export type RescheduleResult =
  | { ok: true; appointment: any }
  | {
      ok: false;
      stage: "validation" | "hold" | "reschedule";
      code: string | null;
      message: string;
      /** The chosen time is gone or invalid: reload the slot list and pick again. */
      reloadSlots: boolean;
      /** The appointment's state is out of date or unknown: reload it before anything else. */
      refreshAppointment: boolean;
    };

const SLOT_GONE_CODES = new Set(["SLOT_UNAVAILABLE", "SLOT_ALREADY_BOOKED", "HOLD_DOCTOR_MISMATCH"]);
const STALE_CODES = new Set(["APPOINTMENT_CHANGED", "INVALID_STATUS", "NOT_FOUND", "VISIT_NOTE_EXISTS"]);

function failure(
  stage: "validation" | "hold" | "reschedule",
  code: string | null,
  message: string,
  flags: { reloadSlots?: boolean; refreshAppointment?: boolean } = {}
): RescheduleResult {
  return { ok: false, stage, code, message, reloadSlots: flags.reloadSlots ?? false, refreshAppointment: flags.refreshAppointment ?? false };
}

/**
 * Move an appointment to a new slot: create a hold on the new slot, then submit
 * the reschedule with the hold id and the appointment's ORIGINAL date and start
 * time (the server rejects the request if the appointment changed meanwhile).
 *
 * Success is only reported when the server confirmed it. A hold that is not
 * followed by a successful reschedule is left to expire on its own. If the
 * reschedule request itself gets no answer, the outcome is unknown, so the
 * caller is told to reload the appointment instead of assuming either result.
 */
export async function rescheduleFlow(
  api: ActionsApi,
  token: string | null,
  appointment: AppointmentLike,
  target: RescheduleTarget,
  onSuccess?: () => Promise<void> | void
): Promise<RescheduleResult> {
  // Defence in depth: the UI disables the action, and the flow refuses too (no request is sent)
  if (appointment.status !== "CONFIRMED") {
    return failure("validation", "INVALID_STATUS", "Only confirmed appointments can be rescheduled.", { refreshAppointment: true });
  }
  const doctorId = doctorIdOf(appointment);
  if (!doctorId) return failure("validation", null, "The doctor for this appointment is unavailable.");
  const originalDate = dateOf(appointment);
  if (target.date === originalDate && target.startTime === appointment.slotStartTime) {
    return failure("validation", "SAME_SLOT", "That is already your current appointment time. Choose a different time.");
  }

  let holdId: string;
  try {
    const hold = await api.post(
      "/api/appointments/hold",
      { doctorProfileId: doctorId, slotDate: target.date, slotStartTime: target.startTime, slotEndTime: target.endTime },
      token
    );
    if (hold.error) {
      const code = hold.error.code ?? null;
      const gone = code === "SLOT_UNAVAILABLE";
      return failure("hold", code, gone ? "That time is no longer available. Please choose another slot." : messageOf(hold, "Could not reserve that time."), { reloadSlots: gone });
    }
    if (typeof hold.data?.id !== "string" || !hold.data.id) {
      return failure("hold", null, "Could not reserve that time. Please choose another slot.", { reloadSlots: true });
    }
    holdId = hold.data.id;
  } catch {
    return failure("hold", null, NETWORK_ERROR);
  }

  let res: ApiResult;
  try {
    res = await api.post(
      `/api/appointments/${appointment.id}/reschedule`,
      { holdId, expectedSlotDate: originalDate, expectedSlotStartTime: appointment.slotStartTime },
      token
    );
  } catch {
    return failure("reschedule", null, "We could not confirm whether your appointment was changed. Please check your appointment before trying again.", { refreshAppointment: true });
  }

  if (res.error) {
    const code = res.error.code ?? null;
    if (code === "HOLD_EXPIRED") return failure("reschedule", code, "Your reserved time expired. Please choose a time again.", { reloadSlots: true });
    if (code && SLOT_GONE_CODES.has(code)) return failure("reschedule", code, "That time is no longer available. Please choose another slot.", { reloadSlots: true });
    if (code === "APPOINTMENT_CHANGED") return failure("reschedule", code, "This appointment changed since you opened it. It has been reloaded; please try again.", { refreshAppointment: true });
    if (code && STALE_CODES.has(code)) return failure("reschedule", code, messageOf(res, "Could not reschedule the appointment."), { refreshAppointment: true });
    // The server answered with an error, and the change is atomic: the appointment was not changed.
    // The hold for the chosen time stays in place until it expires, so reload the list of times.
    return failure("reschedule", code, `${messageOf(res, "Could not reschedule the appointment.")} Your appointment has not been changed.`, { reloadSlots: true });
  }

  await afterSuccess(onSuccess);
  return { ok: true, appointment: res.data };
}

/**
 * Guards against repeated clicks: while one submission is running, further calls
 * are ignored (they resolve to undefined). A ref-style flag, so it works before
 * React re-renders with a disabled button.
 */
export function createSubmitGuard() {
  let busy = false;
  return {
    isBusy: () => busy,
    async run<T>(fn: () => Promise<T>): Promise<T | undefined> {
      if (busy) return undefined;
      busy = true;
      try {
        return await fn();
      } finally {
        busy = false;
      }
    },
  };
}
