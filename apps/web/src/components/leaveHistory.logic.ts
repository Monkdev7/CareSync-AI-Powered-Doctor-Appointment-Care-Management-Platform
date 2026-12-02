/**
 * Admin doctor leave history: parsing, ordering, status and the load flow
 * (no React, no browser globals, so it is tested directly).
 *
 * Backend contract (unchanged, apps/api/src/leaves):
 *   GET /api/doctors/:doctorId/leave  (authenticated)
 *   -> { data: [{ id, doctorProfileId, startDate, endDate, reason, createdBy, createdAt }] }
 * startDate/endDate are calendar dates stored as @db.Date (inclusive range); the
 * API orders by startDate descending. Leave cannot be edited or cancelled.
 */

export interface LeaveRecord {
  id: string;
  /** Inclusive calendar dates, YYYY-MM-DD. */
  startDate: string;
  endDate: string;
  reason: string | null;
  /** ISO timestamp when the leave was created. */
  createdAt: string;
}

export type LeaveStatus = "UPCOMING" | "CURRENT" | "PAST";

export interface ApiResult {
  data: any;
  error: { code?: string; message?: string } | null;
}
export interface LeaveApi {
  get(url: string, token?: string | null): Promise<ApiResult>;
}

export const leaveUrl = (doctorId: string) => `/api/doctors/${encodeURIComponent(doctorId)}/leave`;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const dateOnly = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const d = v.slice(0, 10);
  return DATE_RE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) ? d : null;
};

/** Keep only the fields the screen shows; ids of the admin who created it are dropped. */
export function parseLeave(value: unknown): LeaveRecord | null {
  if (!value || typeof value !== "object") return null;
  const l = value as Record<string, unknown>;
  const startDate = dateOnly(l.startDate);
  const endDate = dateOnly(l.endDate);
  if (typeof l.id !== "string" || !startDate || !endDate) return null;
  return {
    id: l.id,
    startDate,
    endDate,
    reason: typeof l.reason === "string" && l.reason.trim() ? l.reason : null,
    createdAt: typeof l.createdAt === "string" && !Number.isNaN(Date.parse(l.createdAt)) ? l.createdAt : "",
  };
}

/** Newest first: latest start date, then latest end date, then most recently created. */
export function sortNewestFirst(list: LeaveRecord[]): LeaveRecord[] {
  return [...list].sort((a, b) => b.startDate.localeCompare(a.startDate) || b.endDate.localeCompare(a.endDate) || b.createdAt.localeCompare(a.createdAt));
}

/** Status against a calendar date (YYYY-MM-DD); the range is inclusive on both ends. */
export function leaveStatus(leave: Pick<LeaveRecord, "startDate" | "endDate">, today: string): LeaveStatus {
  if (today < leave.startDate) return "UPCOMING";
  if (today > leave.endDate) return "PAST";
  return "CURRENT";
}

/** Number of calendar days covered (inclusive). */
export function leaveDays(leave: Pick<LeaveRecord, "startDate" | "endDate">): number {
  const ms = Date.parse(`${leave.endDate}T00:00:00Z`) - Date.parse(`${leave.startDate}T00:00:00Z`);
  return Math.round(ms / 86_400_000) + 1;
}

export const STATUS_BADGES: Record<LeaveStatus, { label: string; className: string }> = {
  CURRENT: { label: "On leave now", className: "badge-pending" },
  UPCOMING: { label: "Upcoming", className: "badge-confirmed" },
  PAST: { label: "Past", className: "badge-completed" },
};

/** "28 Dec 2026" for a YYYY-MM-DD calendar date (formatted in UTC, so the day never shifts). */
export function formatDay(date: string): string {
  const t = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(t)) return "";
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(t));
}

/** Creation timestamp as a date in the given (or the browser's) time zone. */
export function formatCreated(iso: string, timeZone?: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", ...(timeZone ? { timeZone } : {}) }).format(new Date(t));
}

export type LoadResult = { ok: true; leaves: LeaveRecord[] } | { ok: false; message: string };

export async function loadLeaves(api: LeaveApi, token: string | null, doctorId: string): Promise<LoadResult> {
  try {
    const res = await api.get(leaveUrl(doctorId), token);
    if (res.error) {
      const m = res.error.message;
      return { ok: false, message: typeof m === "string" && m.trim() ? m : "Could not load leave records." };
    }
    if (!Array.isArray(res.data)) return { ok: false, message: "Could not load leave records." };
    const leaves = res.data.map(parseLeave).filter((l): l is LeaveRecord => l !== null);
    return { ok: true, leaves: sortNewestFirst(leaves) };
  } catch {
    return { ok: false, message: "Could not reach the server. Please try again." };
  }
}

/**
 * Applies only the newest request's result: when the admin switches doctors
 * quickly, an older (slower) response can never overwrite the current doctor's list.
 */
export function createLatestOnly() {
  let current = 0;
  return {
    async run<T>(fn: () => Promise<T>, apply: (result: T) => void): Promise<boolean> {
      const mine = ++current;
      const result = await fn();
      if (mine !== current) return false;
      apply(result);
      return true;
    },
    cancel() { current++; },
  };
}
