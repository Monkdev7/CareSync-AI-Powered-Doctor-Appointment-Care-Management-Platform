/**
 * Clinic time-zone scheduling helper tests (pure; no database, no email).
 * Run: pnpm --filter @healthcare/api test:clinic-time
 */
import { getClinicDate, clinicWallTimeToUtc, getUtcOffsetMinutes } from "../src/scheduling/clinic-time.js";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); } }
const iso = (d: Date) => d.toISOString();

console.log("\n🧪 UTC OFFSETS");
const t = (s: string) => new Date(s).getTime();
assert(getUtcOffsetMinutes(t("2026-09-07T00:00:00Z"), "Asia/Kolkata") === 330, "1. Asia/Kolkata is UTC+5:30");
assert(getUtcOffsetMinutes(t("2026-07-01T12:00:00Z"), "America/New_York") === -240, "1b. New York in summer is UTC-4");
assert(getUtcOffsetMinutes(t("2026-01-15T12:00:00Z"), "America/New_York") === -300, "1c. New York in winter is UTC-5");
assert(getUtcOffsetMinutes(t("2026-01-15T12:00:00Z"), "UTC") === 0, "1d. UTC is offset 0");

console.log("\n🧪 CLINIC DATE (independent of the server time zone)");
assert(getClinicDate(new Date("2026-09-06T18:29:59Z"), "Asia/Kolkata") === "2026-09-06", "2. Kolkata: 23:59:59 IST is still 6 Sep");
assert(getClinicDate(new Date("2026-09-06T18:30:00Z"), "Asia/Kolkata") === "2026-09-07", "2b. Kolkata midnight boundary: 00:00 IST is 7 Sep");
assert(getClinicDate(new Date("2026-09-06T18:00:00Z"), "Pacific/Kiritimati") === "2026-09-07", "2c. UTC+14: the clinic date is a day ahead of the UTC date");
assert(getClinicDate(new Date("2026-09-08T03:00:00Z"), "America/Los_Angeles") === "2026-09-07", "2d. UTC-7: the clinic date is a day behind the UTC date");
assert(getClinicDate(new Date("2026-12-31T18:30:00Z"), "Asia/Kolkata") === "2027-01-01", "2e. Year boundary");

console.log("\n🧪 WALL TIME TO UTC (no daylight saving)");
assert(iso(clinicWallTimeToUtc("2026-09-07", "08:00", "Asia/Kolkata")) === "2026-09-07T02:30:00.000Z", "3. Kolkata 08:00 is 02:30 UTC");
assert(iso(clinicWallTimeToUtc("2026-09-07", "00:00", "Asia/Kolkata")) === "2026-09-06T18:30:00.000Z", "3b. Kolkata midnight is 18:30 UTC the day before");
assert(iso(clinicWallTimeToUtc("2026-09-07", "23:59", "Asia/Kolkata")) === "2026-09-07T18:29:00.000Z", "3c. Kolkata 23:59");
assert(iso(clinicWallTimeToUtc("2026-07-01", "09:00", "America/New_York")) === "2026-07-01T13:00:00.000Z", "3d. New York summer 09:00 is 13:00 UTC");
assert(iso(clinicWallTimeToUtc("2026-01-15", "09:00", "America/New_York")) === "2026-01-15T14:00:00.000Z", "3e. New York winter 09:00 is 14:00 UTC");
assert(iso(clinicWallTimeToUtc("2026-09-07", "08:00", "UTC")) === "2026-09-07T08:00:00.000Z", "3f. UTC is the identity");

console.log("\n🧪 DAYLIGHT SAVING: CLOCKS GO FORWARD (nonexistent time -> next valid instant)");
assert(iso(clinicWallTimeToUtc("2026-03-08", "02:30", "America/New_York")) === "2026-03-08T07:00:00.000Z", "4. New York 02:30 does not exist; result is 03:00 EDT (07:00 UTC)");
assert(iso(clinicWallTimeToUtc("2026-03-08", "02:00", "America/New_York")) === "2026-03-08T07:00:00.000Z", "4b. The first skipped minute also maps to 03:00 EDT");
assert(iso(clinicWallTimeToUtc("2026-03-08", "03:00", "America/New_York")) === "2026-03-08T07:00:00.000Z", "4c. 03:00 (first valid time) is the same instant");
assert(iso(clinicWallTimeToUtc("2026-03-08", "01:59", "America/New_York")) === "2026-03-08T06:59:00.000Z", "4d. 01:59 EST is unaffected");
assert(iso(clinicWallTimeToUtc("2026-03-29", "01:30", "Europe/London")) === "2026-03-29T01:00:00.000Z", "4e. London 01:30 does not exist; result is 02:00 BST (01:00 UTC)");
assert(iso(clinicWallTimeToUtc("2026-10-04", "02:30", "Australia/Sydney")) === "2026-10-03T16:00:00.000Z", "4f. Sydney (southern hemisphere) skipped time maps to 03:00 AEDT");
assert(iso(clinicWallTimeToUtc("2026-03-08", "06:00", "America/New_York")) === "2026-03-08T10:00:00.000Z", "4g. 06:00 on the transition day uses the new offset (EDT)");

console.log("\n🧪 DAYLIGHT SAVING: CLOCKS GO BACK (ambiguous time -> first occurrence)");
assert(iso(clinicWallTimeToUtc("2026-11-01", "01:30", "America/New_York")) === "2026-11-01T05:30:00.000Z", "5. New York 01:30 happens twice; the first (EDT, 05:30 UTC) is used");
assert(iso(clinicWallTimeToUtc("2026-11-01", "01:00", "America/New_York")) === "2026-11-01T05:00:00.000Z", "5b. 01:00 first occurrence");
assert(iso(clinicWallTimeToUtc("2026-11-01", "02:00", "America/New_York")) === "2026-11-01T07:00:00.000Z", "5c. 02:00 happens once, in EST");
assert(iso(clinicWallTimeToUtc("2026-10-25", "01:30", "Europe/London")) === "2026-10-25T00:30:00.000Z", "5d. London 01:30 first occurrence (BST)");
assert(iso(clinicWallTimeToUtc("2026-04-05", "02:30", "Australia/Sydney")) === "2026-04-04T15:30:00.000Z", "5e. Sydney ambiguous time first occurrence (AEDT)");
assert(iso(clinicWallTimeToUtc("2026-11-01", "06:00", "America/New_York")) === "2026-11-01T11:00:00.000Z", "5f. 06:00 on the transition day uses the new offset (EST)");

console.log("\n🧪 ROUND TRIP AND VALIDATION");
let roundTripOk = true;
for (const [tz, date, time] of [["Asia/Kolkata", "2026-09-07", "13:45"], ["America/New_York", "2026-07-01", "22:15"], ["Australia/Sydney", "2026-01-10", "00:05"], ["America/New_York", "2026-11-01", "05:00"]] as const) {
  const instant = clinicWallTimeToUtc(date, time, tz);
  const back = getClinicDate(instant, tz);
  const off = getUtcOffsetMinutes(instant.getTime(), tz);
  const local = new Date(instant.getTime() + off * 60_000).toISOString();
  if (back !== date || local.slice(11, 16) !== time) roundTripOk = false;
}
assert(roundTripOk, "6. Converting back to the zone gives the original date and time");
let threw = false;
try { clinicWallTimeToUtc("2026-9-7", "8:00", "Asia/Kolkata"); } catch { threw = true; }
assert(threw, "6b. Malformed date/time is rejected");

console.log("\n🧪 INDEPENDENCE FROM THE SERVER TIME ZONE");
const original = process.env.TZ;
const zones = ["UTC", "Asia/Kolkata", "America/Los_Angeles", "Pacific/Kiritimati"];
const seenOffsets = new Set<number>();
const results = new Set<string>();
for (const z of zones) {
  process.env.TZ = z;
  seenOffsets.add(new Date(2026, 8, 7, 12, 0).getTimezoneOffset());
  results.add([getClinicDate(new Date("2026-09-06T18:30:00Z"), "Asia/Kolkata"), iso(clinicWallTimeToUtc("2026-09-07", "08:00", "Asia/Kolkata")), iso(clinicWallTimeToUtc("2026-03-08", "02:30", "America/New_York"))].join("|"));
}
if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
assert(results.size === 1, "7. The same results under every server time zone");
console.log(`     (server time zone switch took effect on this platform: ${seenOffsets.size > 1})`);

console.log(`\n══════════════════════════════════════════════════`);
console.log(`  Results: ${passed} passed, ${failed} failed`);
if (failures.length) failures.forEach((f) => console.log(`    - ${f}`));
console.log("══════════════════════════════════════════════════\n");
if (failed > 0) process.exit(1);
