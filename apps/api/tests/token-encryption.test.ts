/**
 * Token encryption tests (pure; fake keys and tokens only, no database, no Google).
 * Run: pnpm --filter @healthcare/api test:token-encryption
 */
import { randomBytes } from "node:crypto";
import { encryptToken, decryptToken, getTokenEncryptionKey, TokenEncryptionError } from "../src/calendar/token-encryption.js";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const K1 = randomBytes(32);
const K2 = randomBytes(32);
const TOKEN = "ya29.fake-access-token-value_with.symbols-1234567890";

const attempt = (fn: () => unknown): { ok: boolean; message: string; error: unknown } => {
  try { fn(); return { ok: true, message: "", error: null }; } catch (e: any) { return { ok: false, message: String(e?.message ?? ""), error: e }; }
};
/** Replace one character of a base64 part with a different valid one. */
const mutate = (value: string, partIndex: number): string => {
  const parts = value.split(":");
  const p = parts[partIndex];
  const i = Math.floor(p.length / 2);
  const swap = p[i] === "A" ? "B" : "A";
  parts[partIndex] = p.slice(0, i) + swap + p.slice(i + 1);
  return parts.join(":");
};

console.log("\n🧪 ROUND TRIP AND FORMAT");
const enc = encryptToken(TOKEN, K1);
assert(decryptToken(enc, K1) === TOKEN, "1. Encrypt then decrypt returns the original token");
const parts = enc.split(":");
assert(parts.length === 4 && parts[0] === "v1", "2. Stored format is v1:iv:tag:ciphertext");
assert(Buffer.from(parts[1], "base64").length === 12, "2b. The IV is 12 bytes");
assert(Buffer.from(parts[2], "base64").length === 16, "2c. The GCM authentication tag is 16 bytes");
assert(!enc.includes(TOKEN) && !Buffer.from(parts[3], "base64").toString("utf8").includes("fake-access"), "2d. The plaintext is not visible in the stored value");
const unicode = "tökén-ключ-令牌-🔐 " + "x".repeat(2000);
assert(decryptToken(encryptToken(unicode, K1), K1) === unicode, "3. Unicode and long tokens round-trip");
assert(decryptToken(encryptToken("", K1), K1) === "", "3b. An empty string round-trips");

console.log("\n🧪 UNIQUE RANDOM IVs");
const ivs = new Set<string>();
const cts = new Set<string>();
for (let i = 0; i < 200; i++) { const p = encryptToken(TOKEN, K1).split(":"); ivs.add(p[1]); cts.add(p[3]); }
assert(ivs.size === 200, "4. 200 encryptions of the same token use 200 different IVs");
assert(cts.size === 200, "4b. ...and produce 200 different ciphertexts");

console.log("\n🧪 TAMPERING");
for (const [name, idx] of [["IV", 1], ["authentication tag", 2], ["ciphertext", 3]] as const) {
  const r = attempt(() => decryptToken(mutate(enc, idx), K1));
  assert(!r.ok && r.error instanceof TokenEncryptionError, `5. A changed ${name} is rejected`);
}
const truncated = enc.slice(0, -4);
assert(!attempt(() => decryptToken(truncated, K1)).ok, "5b. A truncated ciphertext is rejected");
const swapped = encryptToken("another token", K1);
const mixed = [parts[0], parts[1], parts[2], swapped.split(":")[3]].join(":");
assert(!attempt(() => decryptToken(mixed, K1)).ok, "5c. Splicing another value's ciphertext is rejected");

console.log("\n🧪 WRONG KEY AND CONTEXT");
const wrongKey = attempt(() => decryptToken(enc, K2));
assert(!wrongKey.ok && wrongKey.error instanceof TokenEncryptionError, "6. A different key cannot decrypt");
const ctx = encryptToken(TOKEN, K1, "context-A");
assert(decryptToken(ctx, K1, "context-A") === TOKEN, "6b. The same context decrypts");
assert(!attempt(() => decryptToken(ctx, K1, "context-B")).ok && !attempt(() => decryptToken(ctx, K1)).ok, "6c. A different or missing context is rejected");
assert(!attempt(() => decryptToken(enc, K1, "unexpected-context")).ok, "6d. A value encrypted without context rejects a supplied context");

console.log("\n🧪 INVALID KEYS");
for (const [label, key] of [["16 bytes", randomBytes(16)], ["31 bytes", randomBytes(31)], ["33 bytes", randomBytes(33)], ["0 bytes", Buffer.alloc(0)]] as const) {
  assert(!attempt(() => encryptToken(TOKEN, key)).ok && !attempt(() => decryptToken(enc, key)).ok, `7. A ${label} key is rejected for encryption and decryption`);
}
assert(!attempt(() => encryptToken(TOKEN, "not-a-buffer" as unknown as Buffer)).ok, "7b. A non-Buffer key is rejected");

console.log("\n🧪 MALFORMED VALUES");
const bad: Array<[string, unknown]> = [
  ["empty string", ""],
  ["no separators", "justsomething"],
  ["too few parts", "v1:AAAA:BBBB"],
  ["too many parts", enc + ":extra"],
  ["unsupported version v2", enc.replace(/^v1/, "v2")],
  ["no version", enc.split(":").slice(1).join(":") + ":"],
  ["non-base64 IV", ["v1", "!!!!", parts[2], parts[3]].join(":")],
  ["short IV", ["v1", Buffer.alloc(8).toString("base64"), parts[2], parts[3]].join(":")],
  ["short tag", ["v1", parts[1], Buffer.alloc(8).toString("base64"), parts[3]].join(":")],
  ["non-base64 ciphertext", ["v1", parts[1], parts[2], "***"].join(":")],
  ["null", null],
  ["number", 42],
  ["object", {}],
];
for (const [label, value] of bad) {
  const r = attempt(() => decryptToken(value as string, K1));
  assert(!r.ok && r.error instanceof TokenEncryptionError, `8. Rejected: ${label}`);
}

console.log("\n🧪 NO LEAKS");
const messages = [
  attempt(() => decryptToken(enc, K2)).message,
  attempt(() => decryptToken(mutate(enc, 3), K1)).message,
  attempt(() => decryptToken("v1:bad", K1)).message,
  attempt(() => encryptToken(TOKEN, randomBytes(5))).message,
];
const secrets = [TOKEN, K1.toString("base64"), K2.toString("base64"), K1.toString("hex"), parts[3], parts[1]];
assert(messages.every((m) => m.length > 0 && secrets.every((s) => !m.includes(s))), "9. Error messages never contain plaintext, keys or ciphertext");
const logged: string[] = [];
const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
console.log = console.warn = console.error = console.info = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
try { const e2 = encryptToken(TOKEN, K1); decryptToken(e2, K1); attempt(() => decryptToken(e2, K2)); } finally { Object.assign(console, orig); }
assert(logged.length === 0, "9b. Encrypting, decrypting and failing never write to the console");

console.log("\n🧪 KEY FROM THE VALIDATED ENVIRONMENT");
const goodEnv = { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret", GOOGLE_REDIRECT_URI: "https://app.example.test/api/calendar/oauth/callback", CALENDAR_TOKEN_ENCRYPTION_KEY: K1.toString("base64") };
assert(getTokenEncryptionKey(goodEnv).equals(K1), "10. The key is read from CALENDAR_TOKEN_ENCRYPTION_KEY (32 bytes)");
const noGoogle = attempt(() => getTokenEncryptionKey({}));
assert(!noGoogle.ok && noGoogle.error instanceof TokenEncryptionError, "10b. Not configured: throws instead of using a default key");
const badKeyEnv = attempt(() => getTokenEncryptionKey({ ...goodEnv, CALENDAR_TOKEN_ENCRYPTION_KEY: randomBytes(16).toString("base64") }));
assert(!badKeyEnv.ok && !badKeyEnv.message.includes(goodEnv.GOOGLE_CLIENT_SECRET), "10c. A key that is not 32 bytes is rejected without echoing configuration");
const partialEnv = attempt(() => getTokenEncryptionKey({ CALENDAR_TOKEN_ENCRYPTION_KEY: K1.toString("base64") }));
assert(!partialEnv.ok, "10d. Partial Google configuration does not yield a key");
const saved = process.env.CALENDAR_TOKEN_ENCRYPTION_KEY;
Object.assign(process.env, goodEnv);
const viaDefault = decryptToken(encryptToken(TOKEN), undefined);
for (const k of Object.keys(goodEnv)) delete process.env[k];
if (saved !== undefined) process.env.CALENDAR_TOKEN_ENCRYPTION_KEY = saved;
assert(viaDefault === TOKEN, "10e. Without an explicit key, encryption uses the environment key");

console.log(`\n══════════════════════════════════════════════════`);
console.log(`  Results: ${passed} passed, ${failed} failed`);
if (failures.length) failures.forEach((f) => console.log(`    - ${f}`));
console.log("══════════════════════════════════════════════════\n");
if (failed > 0) process.exit(1);
