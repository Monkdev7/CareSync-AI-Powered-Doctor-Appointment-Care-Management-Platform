/**
 * Google OAuth environment validation tests (pure; fake values only, no database, no Google).
 * Run: pnpm --filter @healthcare/api test:google-oauth-config
 */
import { randomBytes } from "node:crypto";
import { parseEnv, parseSmtpConfig } from "../src/config/env.js";
import { parseGoogleOAuthConfig, decodeEncryptionKey, isValidRedirectUri } from "../src/config/google-config.js";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const KEY = randomBytes(32).toString("base64");
const BASE = { DATABASE_URL: "postgresql://x/y", JWT_SECRET: "a-secret-that-is-long-enough" };
const GOOGLE = {
  GOOGLE_CLIENT_ID: "fake-client-id.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "GOCSPX-fake-client-secret-value",
  GOOGLE_REDIRECT_URI: "https://caresync-api.example.test/api/calendar/oauth/callback",
  CALENDAR_TOKEN_ENCRYPTION_KEY: KEY,
} as const;
const GOOGLE_KEYS = Object.keys(GOOGLE) as Array<keyof typeof GOOGLE>;
const paths = (r: ReturnType<typeof parseEnv>) => (r.success ? [] : r.error.issues.map((i) => String(i.path[0])));

console.log("\n🧪 OPTIONAL WHEN GOOGLE IS NOT CONFIGURED");
assert(parseEnv({ ...BASE }).success, "1. No Google settings at all is valid");
assert(parseEnv({ ...BASE, GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "  ", GOOGLE_REDIRECT_URI: "", CALENDAR_TOKEN_ENCRYPTION_KEY: "" }).success, "1b. Blank Google settings count as not configured");
const none = parseGoogleOAuthConfig({});
assert(none.ok && none.config === null, "1c. parseGoogleOAuthConfig reports 'not configured' as null");

console.log("\n🧪 COMPLETE CONFIGURATION");
assert(parseEnv({ ...BASE, ...GOOGLE }).success, "2. All four settings: valid");
const full = parseGoogleOAuthConfig({ ...GOOGLE });
assert(full.ok && !!full.config && full.config.clientId === GOOGLE.GOOGLE_CLIENT_ID && full.config.redirectUri === GOOGLE.GOOGLE_REDIRECT_URI && full.config.encryptionKey.length === 32, "2b. Parsed config exposes the client, redirect URI and a 32-byte key");
assert(parseEnv({ ...BASE, ...GOOGLE, GOOGLE_REDIRECT_URI: "http://localhost:3000/api/calendar/oauth/callback" }).success, "2c. A localhost http redirect URI is valid for development");

console.log("\n🧪 PARTIAL CONFIGURATION IS REJECTED (every combination)");
let partialAllRejected = true;
let combos = 0;
for (let mask = 1; mask < 15; mask++) {
  const subset: Record<string, string> = {};
  GOOGLE_KEYS.forEach((k, i) => { if (mask & (1 << i)) subset[k] = GOOGLE[k]; });
  const r = parseEnv({ ...BASE, ...subset });
  const missing = GOOGLE_KEYS.filter((k) => !(k in subset));
  combos++;
  if (r.success || !missing.every((k) => paths(r).includes(k))) partialAllRejected = false;
  const p = parseGoogleOAuthConfig(subset);
  if (p.ok) partialAllRejected = false;
}
assert(combos === 14 && partialAllRejected, "3. Each of the 14 partial combinations fails, naming exactly the missing variables");
const onlyKey = parseEnv({ ...BASE, CALENDAR_TOKEN_ENCRYPTION_KEY: KEY });
assert(!onlyKey.success && paths(onlyKey).includes("GOOGLE_CLIENT_ID"), "3b. Setting only the encryption key requires the rest");

console.log("\n🧪 REDIRECT URI VALIDATION");
for (const ok of ["https://api.example.test/api/calendar/oauth/callback", "https://api.example.test:8443/cb", "http://localhost:3000/cb", "http://127.0.0.1:3000/cb", "http://[::1]:3000/cb"]) {
  assert(isValidRedirectUri(ok), `4. Accepted: ${ok}`);
}
for (const no of ["", "not a url", "/relative/path", "ftp://api.example.test/cb", "javascript:alert(1)", "http://api.example.test/cb", "https://api.example.test/cb#fragment", "https://user:pass@api.example.test/cb", "data:text/plain,hi"]) {
  assert(!isValidRedirectUri(no), `4b. Rejected: ${no || "(empty)"}`);
  const r = parseEnv({ ...BASE, ...GOOGLE, GOOGLE_REDIRECT_URI: no || "x" });
  if (no) assert(!r.success && paths(r).includes("GOOGLE_REDIRECT_URI"), `4c. Environment validation rejects it: ${no}`);
}

console.log("\n🧪 ENCRYPTION KEY VALIDATION");
assert(decodeEncryptionKey(KEY)?.length === 32, "5. A base64 key of 32 bytes is accepted");
const invalidKeys: Array<[string, string]> = [
  ["16 bytes", randomBytes(16).toString("base64")],
  ["31 bytes", randomBytes(31).toString("base64")],
  ["33 bytes", randomBytes(33).toString("base64")],
  ["64-character hex string", randomBytes(32).toString("hex")],
  ["plain text", "this is not base64 at all!"],
  ["base64 without padding", randomBytes(32).toString("base64").replace(/=+$/, "").slice(0, -1)],
  ["empty", ""],
];
for (const [label, value] of invalidKeys) {
  assert(decodeEncryptionKey(value) === null, `5b. Rejected: ${label}`);
  if (value) {
    const r = parseEnv({ ...BASE, ...GOOGLE, CALENDAR_TOKEN_ENCRYPTION_KEY: value });
    assert(!r.success && paths(r).includes("CALENDAR_TOKEN_ENCRYPTION_KEY"), `5c. Environment validation rejects: ${label}`);
  }
}

console.log("\n🧪 NO SECRETS IN VALIDATION ERRORS");
const secrets = [GOOGLE.GOOGLE_CLIENT_SECRET, KEY, GOOGLE.GOOGLE_CLIENT_ID];
const bad1 = parseEnv({ ...BASE, GOOGLE_CLIENT_SECRET: GOOGLE.GOOGLE_CLIENT_SECRET, CALENDAR_TOKEN_ENCRYPTION_KEY: KEY });
const bad2 = parseEnv({ ...BASE, ...GOOGLE, GOOGLE_REDIRECT_URI: "ftp://fake-host.example/cb", CALENDAR_TOKEN_ENCRYPTION_KEY: randomBytes(8).toString("base64") });
const bad3 = parseGoogleOAuthConfig({ GOOGLE_CLIENT_SECRET: GOOGLE.GOOGLE_CLIENT_SECRET, CALENDAR_TOKEN_ENCRYPTION_KEY: KEY });
const dump = JSON.stringify([bad1.success ? null : bad1.error.format(), bad2.success ? null : bad2.error.format(), bad3]);
assert(!bad1.success && !bad2.success && !bad3.ok, "6. The invalid configurations really are rejected");
assert(secrets.every((s) => !dump.includes(s)) && !dump.includes("fake-host.example"), "6b. Error output contains no secret, key, client id or redirect value");

console.log("\n🧪 EXISTING CONFIGURATION IS PRESERVED");
assert(parseEnv({ ...BASE, SMTP_HOST: "smtp.example.test", SMTP_USER: "u", SMTP_PASSWORD: "p", CLINIC_TIME_ZONE: "Asia/Kolkata", ...GOOGLE }).success, "7. SMTP, CLINIC_TIME_ZONE and Google settings validate together");
const smtpPartial = parseEnv({ ...BASE, SMTP_HOST: "smtp.example.test", SMTP_USER: "u" });
assert(!smtpPartial.success && paths(smtpPartial).includes("SMTP_PASSWORD"), "7b. A partial SMTP configuration is still rejected");
const smtp = parseSmtpConfig({ SMTP_HOST: "smtp.example.test", SMTP_USER: "u", SMTP_PASSWORD: "p", EMAIL_FROM: "care@example.test" });
assert(smtp.ok && smtp.config?.port === 587 && smtp.config.from === "care@example.test", "7c. SMTP parsing and defaults are unchanged");
const both = parseEnv({ ...BASE, SMTP_HOST: "h", SMTP_USER: "u", GOOGLE_CLIENT_ID: "x" });
assert(!both.success && paths(both).includes("SMTP_PASSWORD") && paths(both).includes("GOOGLE_CLIENT_SECRET"), "7d. SMTP and Google problems are both reported");
const ok = parseEnv({ ...BASE });
assert(ok.success && ok.data.CLINIC_TIME_ZONE === undefined && ok.data.EMAIL_FROM === "noreply@healthcare-app.com" && ok.data.APPOINTMENT_REMINDER_HOURS_BEFORE === 24, "7e. Defaults for other settings are unchanged");

console.log(`\n══════════════════════════════════════════════════`);
console.log(`  Results: ${passed} passed, ${failed} failed`);
if (failures.length) failures.forEach((f) => console.log(`    - ${f}`));
console.log("══════════════════════════════════════════════════\n");
if (failed > 0) process.exit(1);
