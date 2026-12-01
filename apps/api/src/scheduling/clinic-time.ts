/**
 * Clinic time-zone scheduling helpers.
 *
 * Built only on the platform's Intl API (no extra dependency). Nothing here uses
 * the server's local time zone (no getFullYear/getMonth/getDate/getHours), so
 * results are identical on a laptop in India and on a UTC server.
 *
 * Every function takes the instant ("now") or time zone as an argument so
 * callers and tests can inject them.
 */
import { resolveClinicTimeZone } from "../notifications/notification.templates.js";

const DAY_MS = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

function wallParts(instantMs: number, timeZone: string) {
  const parts = formatterFor(timeZone).formatToParts(new Date(instantMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const hour = get("hour");
  return { year: get("year"), month: get("month"), day: get("day"), hour: hour === 24 ? 0 : hour, minute: get("minute"), second: get("second") };
}

/** Offset of the time zone from UTC, in minutes, at the given instant (local - UTC). */
export function getUtcOffsetMinutes(instantMs: number, timeZone: string): number {
  const p = wallParts(instantMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(instantMs / 1000) * 1000) / 60_000);
}

/** The clinic's calendar date ("YYYY-MM-DD") at the given instant. */
export function getClinicDate(now: Date = new Date(), timeZone: string = resolveClinicTimeZone()): string {
  const p = wallParts(now.getTime(), timeZone);
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/**
 * Convert a clinic wall-clock date ("YYYY-MM-DD") and time ("HH:mm") to the UTC
 * instant it denotes in the given time zone.
 *
 * Daylight-saving policy:
 * - Ambiguous time (clocks go back, the wall time happens twice): the FIRST
 *   occurrence (the earlier instant).
 * - Nonexistent time (clocks go forward, the wall time is skipped): the NEXT
 *   VALID instant, i.e. the moment the clocks jump (first existing local time
 *   after the gap).
 */
export function clinicWallTimeToUtc(date: string, time: string, timeZone: string = resolveClinicTimeZone()): Date {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const tm = /^(\d{2}):(\d{2})$/.exec(time);
  if (!dm || !tm) throw new Error("Invalid clinic date or time");
  const [y, mo, d, hh, mm] = [dm[1], dm[2], dm[3], tm[1], tm[2]].map(Number);
  const wallAsUtc = Date.UTC(y, mo - 1, d, hh, mm);

  // The offset can only differ across a transition inside this window, so the
  // offsets a day before and a day after bound the candidates.
  const offsetBefore = getUtcOffsetMinutes(wallAsUtc - DAY_MS, timeZone);
  const offsetAfter = getUtcOffsetMinutes(wallAsUtc + DAY_MS, timeZone);

  const valid = [...new Set([offsetBefore, offsetAfter])]
    .map((offset) => ({ offset, instant: wallAsUtc - offset * 60_000 }))
    .filter((c) => getUtcOffsetMinutes(c.instant, timeZone) === c.offset)
    .map((c) => c.instant)
    .sort((a, b) => a - b);

  if (valid.length > 0) return new Date(valid[0]); // one match, or the first of two (ambiguous)

  // Nonexistent wall time: find the instant the clocks jump forward
  let lo = wallAsUtc - offsetAfter * 60_000; // still on the old offset
  let hi = wallAsUtc - offsetBefore * 60_000; // already on the new offset
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (getUtcOffsetMinutes(mid, timeZone) === offsetAfter) hi = mid;
    else lo = mid;
  }
  return new Date(hi);
}
