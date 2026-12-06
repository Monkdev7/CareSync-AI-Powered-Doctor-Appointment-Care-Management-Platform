/**
 * Patient booking flow helpers (no React, no browser globals, so they are tested directly).
 *
 * Backend contract (unchanged, see apps/api/src/appointments):
 * - GET  /api/doctors/:id/availability?date=YYYY-MM-DD -> { data: { slots: [{ startTime, endTime }] } }
 * - POST /api/appointments/hold    { doctorProfileId, slotDate, slotStartTime, slotEndTime } -> { data: { id, expiresAt } }
 * - POST /api/appointments/confirm { holdId, symptoms }
 * The server enforces the 5-minute hold and slot uniqueness. The countdown here is only
 * a display aid; the server's answer (HOLD_EXPIRED, SLOT_ALREADY_BOOKED ...) is authoritative.
 */
import { todayString, type ActionsApi, type Slot } from "./appointmentActions.logic";

export const HOLD_SECONDS = 300;
export const MAX_SYMPTOMS_LENGTH = 2000;
const NETWORK_ERROR = "Could not reach the server. Please try again.";

/** Hands out request numbers; only the newest number is current, so older responses are dropped. */
export function createLatestGate() {
  let latest = 0;
  return { next: () => ++latest, isLatest: (n: number) => n === latest };
}
/** Tomorrow in the browser's local calendar, YYYY-MM-DD (no UTC conversion). */
export function tomorrowString(now: Date = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return todayString(d);
}

/** Whole seconds left until expiresAtMs, never negative. */
export function remainingSeconds(expiresAtMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000));
}

/** 4:59 style countdown text. */
export function formatCountdown(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export type HoldTone = "normal" | "warning" | "expired";
/** The countdown turns to a warning for the final minute. */
export function holdTone(seconds: number): HoldTone {
  return seconds <= 0 ? "expired" : seconds <= 60 ? "warning" : "normal";
}

/** Expiry time of a new hold: the server's expiresAt when valid, otherwise the standard 5 minutes. */
export function holdExpiryMs(data: { expiresAt?: unknown } | null | undefined, nowMs: number): number {
  const parsed = typeof data?.expiresAt === "string" ? Date.parse(data.expiresAt) : NaN;
  const max = nowMs + HOLD_SECONDS * 1000;
  // Never trust a value further out than the standard hold (clock skew), and never one already past.
  return Number.isFinite(parsed) && parsed > nowMs ? Math.min(parsed, max) : max;
}

/** "2025-06-03" -> "Tuesday, 3 June 2025", from the date parts only (no timezone shift). */
export function formatLongDate(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (d.getMonth() !== Number(m[2]) - 1) return date;
  return d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

export const slotLabel = (s: Slot) => `${s.startTime} – ${s.endTime}`;

function messageOf(res: { error: { message?: string } | null }, fallback: string): string {
  const m = res.error?.message;
  return typeof m === "string" && m.trim() ? m : fallback;
}

export type HoldResult =
  | { ok: true; holdId: string; expiresAtMs: number }
  | { ok: false; code: string | null; message: string; reloadSlots: boolean; /** The server says this doctor is missing or inactive: no time can be booked. */ doctorUnavailable: boolean };

export const DOCTOR_UNAVAILABLE_MESSAGE = "Doctor not found or inactive";

/** Reserves one slot for five minutes. A taken or removed slot asks the patient to pick another. */
export async function holdFlow(
  api: ActionsApi,
  token: string | null,
  doctorProfileId: string,
  date: string,
  slot: Slot,
  nowMs: number = Date.now()
): Promise<HoldResult> {
  try {
    const res = await api.post(
      "/api/appointments/hold",
      { doctorProfileId, slotDate: date, slotStartTime: slot.startTime, slotEndTime: slot.endTime },
      token
    );
    if (res.error || !res.data?.id) {
      const code = res.error?.code ?? null;
      const taken = code === "SLOT_UNAVAILABLE" || code === "SLOT_ALREADY_BOOKED";
      const doctorUnavailable = code === "DOCTOR_NOT_FOUND";
      return {
        ok: false,
        code,
        message: taken ? "That time is no longer available. Please choose another." : messageOf(res, "Could not reserve this time. Please try again."),
        reloadSlots: taken || !res.error,
        doctorUnavailable,
      };
    }
    return { ok: true, holdId: String(res.data.id), expiresAtMs: holdExpiryMs(res.data, nowMs) };
  } catch {
    return { ok: false, code: null, message: NETWORK_ERROR, reloadSlots: false, doctorUnavailable: false };
  }
}

export type ConfirmResult =
  | { ok: true }
  | { ok: false; code: string | null; message: string; /** The hold is gone: the patient must pick a time again. */ holdLost: boolean };

/** Why Confirm cannot be used yet, or null. */
export function confirmBlocker(symptoms: string): string | null {
  const t = symptoms.trim();
  if (!t) return "Describe your symptoms or reason for the visit.";
  if (t.length > MAX_SYMPTOMS_LENGTH) return `Please keep this under ${MAX_SYMPTOMS_LENGTH} characters.`;
  return null;
}

/** Confirms the held slot. The request body is exactly { holdId, symptoms }. */
export async function confirmFlow(api: ActionsApi, token: string | null, holdId: string, symptoms: string): Promise<ConfirmResult> {
  const blocked = confirmBlocker(symptoms);
  if (blocked) return { ok: false, code: "VALIDATION", message: blocked, holdLost: false };
  try {
    const res = await api.post("/api/appointments/confirm", { holdId, symptoms: symptoms.trim() }, token);
    if (res.error) {
      const code = res.error.code ?? null;
      if (code === "HOLD_EXPIRED") return { ok: false, code, message: "Your reservation has expired. Please choose a time again.", holdLost: true };
      if (code === "SLOT_ALREADY_BOOKED" || code === "SLOT_UNAVAILABLE") return { ok: false, code, message: "That time was just taken. Please choose another.", holdLost: true };
      return { ok: false, code, message: messageOf(res, "Could not confirm the appointment. Please try again."), holdLost: false };
    }
    return { ok: true };
  } catch {
    return { ok: false, code: null, message: NETWORK_ERROR, holdLost: false };
  }
}
