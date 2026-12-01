/**
 * Calendar OAuth state and PKCE tests. Local test database only; fake keys and
 * values; no Google contact.
 * Run: pnpm --filter @healthcare/api test:calendar-oauth-state
 */
import { createHash, randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/auth/password.js";
import {
  createOAuthState,
  validateOAuthState,
  consumeOAuthState,
  purgeExpiredOAuthStates,
  hashOAuthState,
  generatePkce,
  pkceChallengeFor,
  OAuthStateError,
  OAUTH_STATE_TTL_MS,
} from "../src/calendar/oauth-state.js";
import { decryptToken, TokenEncryptionError } from "../src/calendar/token-encryption.js";

const prisma = new PrismaClient();

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.NODE_ENV = "test";
for (const k of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI", "CALENDAR_TOKEN_ENCRYPTION_KEY"]) delete process.env[k];

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const P = "m17t_";
const KEY = randomBytes(32);
const OTHER_KEY = randomBytes(32);
const T0 = new Date("2026-10-12T10:00:00.000Z");
const MIN = 60_000;
let userA = "";
let userB = "";

const sha256b64url = (s: string) => createHash("sha256").update(s, "ascii").digest("base64url");
const failure = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return e; } };
const reasonOf = (e: unknown) => (e instanceof OAuthStateError ? e.reason : "not-an-oauth-state-error");

async function cleanup() {
  await prisma.calendarOAuthState.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
}

async function runTests() {
  console.log("\n🧪 PKCE");
  assert(pkceChallengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk") === "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", "1. S256 matches the RFC 7636 test vector");
  const pk = generatePkce();
  assert(pk.verifier.length === 43 && /^[A-Za-z0-9_-]+$/.test(pk.verifier) && pk.challenge === sha256b64url(pk.verifier), "1b. Generated verifier is 43 URL-safe characters and the challenge is BASE64URL(SHA256(verifier))");
  assert(generatePkce().verifier !== pk.verifier, "1c. Verifiers are random");

  console.log("\n🧪 VALID STATE");
  const created = await createOAuthState(userA, { now: T0, key: KEY });
  assert(/^[A-Za-z0-9_-]{43}$/.test(created.state), "2. State is 32 random bytes, base64url (43 characters)");
  assert(created.codeChallengeMethod === "S256" && /^[A-Za-z0-9_-]{43}$/.test(created.codeChallenge), "2b. An S256 code challenge is returned");
  assert(created.expiresAt.getTime() - T0.getTime() === OAUTH_STATE_TTL_MS && OAUTH_STATE_TTL_MS === 10 * MIN, "2c. The state is valid for exactly 10 minutes");
  const pre = await validateOAuthState(created.state, { now: new Date(T0.getTime() + MIN) });
  assert(pre.valid && pre.userId === userA, "2d. Read-only validation accepts it and shows the initiating user");
  assert((await prisma.calendarOAuthState.findUniqueOrThrow({ where: { stateHash: hashOAuthState(created.state) } })).consumedAt === null, "2e. Validation does not consume the state");
  const ok = await consumeOAuthState(created.state, { now: new Date(T0.getTime() + 2 * MIN), key: KEY });
  assert(ok.userId === userA, "2f. Consuming returns the initiating user id");
  assert(ok.codeVerifier.length === 43 && sha256b64url(ok.codeVerifier) === created.codeChallenge, "2g. The decrypted verifier matches the S256 challenge that was sent");

  const other = await createOAuthState(userB, { now: T0, key: KEY });
  assert(other.state !== created.state && other.codeChallenge !== created.codeChallenge, "3. Every state and challenge is unique");
  assert((await consumeOAuthState(other.state, { now: T0, key: KEY })).userId === userB, "3b. A state is bound to the user who started it");

  console.log("\n🧪 UNKNOWN AND MALFORMED STATES");
  const unknownState = randomBytes(32).toString("base64url");
  const unknownErr = await failure(consumeOAuthState(unknownState, { now: T0, key: KEY }));
  assert(unknownErr instanceof OAuthStateError && unknownErr.reason === "unknown" && unknownErr.code === "INVALID_OAUTH_STATE", "4. An unknown state is rejected");
  for (const bad of ["", "short", "x".repeat(42), "x".repeat(44), `${"a".repeat(42)}!`, "'; DROP TABLE \"CalendarOAuthState\";--", " " + "a".repeat(43), "a".repeat(43) + "\n"]) {
    assert(reasonOf(await failure(consumeOAuthState(bad, { now: T0, key: KEY }))) === "malformed", `4b. Malformed state rejected: ${JSON.stringify(bad).slice(0, 40)}`);
  }
  assert(reasonOf(await failure(consumeOAuthState(undefined as unknown as string, { now: T0, key: KEY }))) === "malformed", "4c. A missing state is rejected");
  assert(reasonOf(await failure(consumeOAuthState(hashOAuthState(created.state).slice(0, 43), { now: T0, key: KEY }))) !== "not-an-oauth-state-error", "4d. Presenting the stored hash instead of the state does not work");

  console.log("\n🧪 EXPIRY");
  const exp = await createOAuthState(userA, { now: T0, key: KEY });
  assert(reasonOf(await failure(consumeOAuthState(exp.state, { now: new Date(T0.getTime() + OAUTH_STATE_TTL_MS), key: KEY }))) === "expired", "5. Exactly at the expiry instant: rejected");
  assert(reasonOf(await failure(consumeOAuthState(exp.state, { now: new Date(T0.getTime() + 11 * MIN), key: KEY }))) === "expired", "5b. Eleven minutes later: rejected");
  assert((await prisma.calendarOAuthState.findUniqueOrThrow({ where: { stateHash: hashOAuthState(exp.state) } })).consumedAt === null, "5c. A rejected expired state is not marked consumed");
  const edge = await createOAuthState(userA, { now: T0, key: KEY });
  assert((await consumeOAuthState(edge.state, { now: new Date(T0.getTime() + OAUTH_STATE_TTL_MS - 1), key: KEY })).userId === userA, "5d. One millisecond before expiry: accepted");
  const v = await validateOAuthState(exp.state, { now: new Date(T0.getTime() + 11 * MIN) });
  assert(!v.valid && v.reason === "expired", "5e. Read-only validation reports expiry");

  console.log("\n🧪 TAMPERED STATES");
  const tam = await createOAuthState(userA, { now: T0, key: KEY });
  const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
  for (const i of [0, 21, 42]) {
    assert(reasonOf(await failure(consumeOAuthState(flip(tam.state, i), { now: T0, key: KEY }))) === "unknown", `6. A state with character ${i} changed is rejected`);
  }
  assert(reasonOf(await failure(consumeOAuthState(tam.state.toLowerCase() === tam.state ? tam.state.toUpperCase() : tam.state.toLowerCase(), { now: T0, key: KEY }))) !== "not-an-oauth-state-error", "6b. A case-changed state is rejected");
  assert((await consumeOAuthState(tam.state, { now: T0, key: KEY })).userId === userA, "6c. Failed tampered attempts did not consume the genuine state");

  console.log("\n🧪 REPLAY");
  const rp = await createOAuthState(userA, { now: T0, key: KEY });
  await consumeOAuthState(rp.state, { now: T0, key: KEY });
  assert(reasonOf(await failure(consumeOAuthState(rp.state, { now: T0, key: KEY }))) === "consumed", "7. A replayed state is rejected");
  assert(reasonOf(await failure(consumeOAuthState(rp.state, { now: new Date(T0.getTime() + MIN), key: KEY }))) === "consumed", "7b. ...every time");
  const rv = await validateOAuthState(rp.state, { now: T0 });
  assert(!rv.valid && rv.reason === "consumed", "7c. Read-only validation also reports it as consumed");

  console.log("\n🧪 CONCURRENT CONSUMPTION");
  const cc = await createOAuthState(userA, { now: T0, key: KEY });
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => consumeOAuthState(cc.state, { now: T0, key: KEY })));
  const wins = results.filter((r) => r.status === "fulfilled");
  const losses = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert(wins.length === 1, "8. Of 12 simultaneous attempts exactly one succeeds");
  assert(losses.length === 11 && losses.every((l) => l.reason instanceof OAuthStateError), "8b. The other 11 are rejected as invalid state");
  assert(wins[0].status === "fulfilled" && (wins[0] as PromiseFulfilledResult<{ userId: string; codeVerifier: string }>).value.userId === userA, "8c. The winner receives the user and verifier");

  console.log("\n🧪 NOTHING SENSITIVE IS STORED");
  const st = await createOAuthState(userA, { now: T0, key: KEY });
  const row = await prisma.calendarOAuthState.findUniqueOrThrow({ where: { stateHash: hashOAuthState(st.state) } });
  const consumed = await consumeOAuthState(st.state, { now: T0, key: KEY });
  const rowAfter = await prisma.calendarOAuthState.findUniqueOrThrow({ where: { stateHash: hashOAuthState(st.state) } });
  const dump = JSON.stringify([row, rowAfter]);
  assert(row.stateHash === createHash("sha256").update(st.state).digest("hex") && row.stateHash !== st.state && row.stateHash.length === 64, "9. Only the SHA-256 hash of the state is stored");
  assert(!dump.includes(st.state), "9b. The state value itself is not in the database row");
  assert(!dump.includes(consumed.codeVerifier) && !dump.includes(KEY.toString("base64")) && !dump.includes(KEY.toString("hex")), "9c. The PKCE verifier and the key are not stored in plain text");
  assert(row.encryptedCodeVerifier.startsWith("v1:") && row.encryptedCodeVerifier.split(":").length === 4, "9d. The verifier is stored as a versioned encrypted value");
  assert(!JSON.stringify(await prisma.$queryRawUnsafe(`select * from "CalendarOAuthState" where "id" = $1`, row.id)).includes(consumed.codeVerifier), "9e. A raw table read shows no plaintext verifier either");
  assert(!!(await failure(Promise.resolve().then(() => decryptToken(row.encryptedCodeVerifier, KEY)))), "9f. The encrypted verifier needs its state-bound context to decrypt");
  assert(decryptToken(row.encryptedCodeVerifier, KEY, `calendar-oauth-pkce:${row.stateHash}`) === consumed.codeVerifier, "9g. ...and decrypts with it");

  console.log("\n🧪 KEY AND CIPHERTEXT INTEGRITY");
  const s1 = await createOAuthState(userA, { now: T0, key: KEY });
  const s2 = await createOAuthState(userA, { now: T0, key: KEY });
  const r1 = await prisma.calendarOAuthState.findUniqueOrThrow({ where: { stateHash: hashOAuthState(s1.state) } });
  await prisma.calendarOAuthState.update({ where: { stateHash: hashOAuthState(s2.state) }, data: { encryptedCodeVerifier: r1.encryptedCodeVerifier } });
  assert((await failure(consumeOAuthState(s2.state, { now: T0, key: KEY }))) instanceof TokenEncryptionError, "10. A verifier ciphertext moved to another state row cannot be used");
  const wk = await createOAuthState(userA, { now: T0, key: KEY });
  assert((await failure(consumeOAuthState(wk.state, { now: T0, key: OTHER_KEY }))) instanceof TokenEncryptionError, "10b. The wrong encryption key fails closed");
  assert(reasonOf(await failure(consumeOAuthState(wk.state, { now: T0, key: KEY }))) === "consumed", "10c. ...and the state stays consumed (the user must start again)");
  assert((await failure(createOAuthState(userA, { now: T0 }))) instanceof TokenEncryptionError, "10d. Without a configured key, no state can be created");
  assert(!!(await failure(createOAuthState("00000000-0000-4000-8000-000000000000", { now: T0, key: KEY }))), "10e. A state cannot be created for a nonexistent user");

  console.log("\n🧪 HOUSEKEEPING");
  const old = await createOAuthState(userA, { now: new Date(T0.getTime() - 3 * 60 * MIN), key: KEY });
  const fresh = await createOAuthState(userA, { now: T0, key: KEY });
  const purged = await purgeExpiredOAuthStates(T0);
  assert(purged >= 1 && !(await prisma.calendarOAuthState.findUnique({ where: { stateHash: hashOAuthState(old.state) } })) && !!(await prisma.calendarOAuthState.findUnique({ where: { stateHash: hashOAuthState(fresh.state) } })), "11. Long-expired states are purged; current ones are kept");
}

async function main() {
  console.log("══════════════════════════════════════════════════");
  console.log("  Calendar OAuth State Tests");
  console.log("══════════════════════════════════════════════════");
  try {
    await cleanup();
    const hash = await hashPassword("ValidPass123");
    userA = (await prisma.user.create({ data: { email: `${P}a@t.dev`, passwordHash: hash, firstName: "A", lastName: "T", role: "PATIENT" } })).id;
    userB = (await prisma.user.create({ data: { email: `${P}b@t.dev`, passwordHash: hash, firstName: "B", lastName: "T", role: "DOCTOR" } })).id;
    await runTests();
  } catch (e) { console.error("\n💥", e); failed++; } finally {
    await cleanup();
    await prisma.$disconnect();
  }
  console.log(`\n══════════════════════════════════════════════════`);
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length) failures.forEach((f) => console.log(`    - ${f}`));
  console.log("══════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}
main();
