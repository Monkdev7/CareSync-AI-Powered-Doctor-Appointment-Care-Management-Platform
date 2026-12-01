/**
 * First-administrator bootstrap tests.
 *
 * Uses an in-memory fake store: no database is opened, nothing is written.
 *
 * Run: pnpm --filter @healthcare/api test:bootstrap-admin
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseBootstrapInput,
  runBootstrap,
  BOOTSTRAP_ENV,
  type BootstrapDeps,
  type BootstrapTx,
} from "../src/scripts/bootstrap-admin.logic.js";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  ✅ ${message}`);
    passed++;
  } else {
    console.error(`  ❌ ${message}`);
    failed++;
    failures.push(message);
  }
}

const PASSWORD = "Sup3rSecretPassw0rd";
const HASH_PREFIX = "fake-hash:";
const GOOD_ENV = {
  [BOOTSTRAP_ENV.email]: "  First.Admin@Example.COM ",
  [BOOTSTRAP_ENV.password]: PASSWORD,
  [BOOTSTRAP_ENV.firstName]: " Ada ",
  [BOOTSTRAP_ENV.lastName]: "Admin",
};

interface FakeUser { id: string; email: string; role: string; passwordHash: string; firstName: string; lastName: string; isActive?: boolean }

/** In-memory store that records every call, so tests can prove what was (not) touched. */
function fakeWorld(initial: FakeUser[] = [], opts: { failCreateWith?: Error; failDisconnect?: boolean } = {}) {
  const users = [...initial];
  const calls = { create: 0, update: 0, transaction: 0, disconnect: 0, hash: 0 };
  const logs: string[] = [];
  const errors: string[] = [];
  const tx: BootstrapTx = {
    countAdmins: async () => users.filter((u) => u.role === "ADMIN").length,
    findUserByEmail: async (email) => users.find((u) => u.email === email) ?? null,
    createAdmin: async (data) => {
      calls.create++;
      if (opts.failCreateWith) throw opts.failCreateWith;
      const user = { id: `new-${users.length + 1}`, role: "ADMIN", isActive: true, ...data };
      users.push(user);
      return { id: user.id };
    },
  };
  const deps: BootstrapDeps = {
    hash: async (p) => { calls.hash++; return HASH_PREFIX + p.length; },
    store: {
      transaction: async (fn) => { calls.transaction++; return fn(tx); },
      disconnect: async () => { calls.disconnect++; if (opts.failDisconnect) throw new Error("disconnect boom"); },
    },
    log: (m) => logs.push(m),
    error: (m) => errors.push(m),
  };
  return { users, calls, logs, errors, deps };
}

const existing = (over: Partial<FakeUser>): FakeUser => ({
  id: "u-existing", email: "someone@example.com", role: "PATIENT", passwordHash: "original-hash", firstName: "Old", lastName: "Name", ...over,
});

function testParsing() {
  console.log("\n🧪 A. INPUT VALIDATION");
  const ok = parseBootstrapInput(GOOD_ENV);
  assert(ok.ok && ok.input.email === "first.admin@example.com" && ok.input.firstName === "Ada", "1. Valid input is accepted; email normalized and names trimmed");
  assert(ok.ok && ok.input.password === PASSWORD, "2. Password is used exactly as given");

  for (const [key, label] of [
    [BOOTSTRAP_ENV.email, "email"], [BOOTSTRAP_ENV.password, "password"],
    [BOOTSTRAP_ENV.firstName, "first name"], [BOOTSTRAP_ENV.lastName, "last name"],
  ] as const) {
    const missing = { ...GOOD_ENV, [key]: undefined };
    const r = parseBootstrapInput(missing);
    assert(!r.ok && r.errors.some((e) => e.includes(key)), `3. Missing ${label} is rejected and names ${key}`);
  }
  const blank = parseBootstrapInput({ ...GOOD_ENV, [BOOTSTRAP_ENV.lastName]: "   " });
  assert(!blank.ok, "4. Whitespace-only value counts as missing");

  const badEmail = parseBootstrapInput({ ...GOOD_ENV, [BOOTSTRAP_ENV.email]: "not-an-email" });
  assert(!badEmail.ok && badEmail.errors.some((e) => e.startsWith(BOOTSTRAP_ENV.email)), "5. Invalid email is rejected");

  const weak: Array<[string, string]> = [
    ["short", "Ab1"], ["no uppercase", "lowercase1only"], ["no lowercase", "UPPERCASE1ONLY"],
    ["no digit", "NoDigitsHereAtAll"], ["over 128 characters", "Aa1" + "x".repeat(130)],
  ];
  for (const [label, pw] of weak) {
    const r = parseBootstrapInput({ ...GOOD_ENV, [BOOTSTRAP_ENV.password]: pw });
    assert(!r.ok && r.errors.some((e) => e.startsWith(BOOTSTRAP_ENV.password)), `6. Password rejected: ${label}`);
    if (!r.ok) assert(!r.errors.join("\n").includes(pw), `6b. Error for '${label}' does not echo the password`);
  }
}

async function testCreation() {
  console.log("\n🧪 B. SUCCESSFUL BOOTSTRAP");
  const w = fakeWorld();
  const code = await runBootstrap(GOOD_ENV, w.deps);
  assert(code === 0, "1. Exit code 0 when the administrator is created");
  assert(w.calls.create === 1 && w.users.length === 1, "2. Exactly one user is created");
  const u = w.users[0];
  assert(u.role === "ADMIN" && u.isActive === true, "3. The user is an active ADMIN");
  assert(u.email === "first.admin@example.com" && u.firstName === "Ada" && u.lastName === "Admin", "4. Identity fields are stored normalized");
  assert(u.passwordHash.startsWith(HASH_PREFIX) && u.passwordHash !== PASSWORD && w.calls.hash === 1, "5. The injected hasher is used and the plaintext password is not stored");
  assert(w.calls.transaction === 1 && w.calls.disconnect === 1, "6. Runs in one transaction and disconnects once");
  assert(w.calls.update === 0, "7. No update operation exists or is used");
}

async function testRefusals() {
  console.log("\n🧪 C. SAFETY REFUSALS");
  const admin = existing({ id: "u-admin", email: "root@example.com", role: "ADMIN" });
  const w1 = fakeWorld([admin]);
  const c1 = await runBootstrap(GOOD_ENV, w1.deps);
  assert(c1 === 1 && w1.calls.create === 0 && w1.users.length === 1, "1. Refuses when an ADMIN already exists; nothing created");
  assert(w1.users[0].passwordHash === "original-hash", "2. The existing admin is untouched");
  assert(w1.errors.join("\n").includes("administrator account already exists"), "3. Refusal explains why");

  const patient = existing({ email: "first.admin@example.com", role: "PATIENT" });
  const w2 = fakeWorld([patient]);
  const c2 = await runBootstrap(GOOD_ENV, w2.deps);
  assert(c2 === 1 && w2.calls.create === 0, "4. Refuses when the email belongs to an existing patient");
  assert(w2.users.length === 1 && w2.users[0].role === "PATIENT" && w2.users[0].passwordHash === "original-hash", "5. The existing user is not promoted, overwritten or reset");

  const doctor = existing({ id: "u-doc", email: "first.admin@example.com", role: "DOCTOR" });
  const w3 = fakeWorld([doctor]);
  const c3 = await runBootstrap(GOOD_ENV, w3.deps);
  assert(c3 === 1 && w3.users[0].role === "DOCTOR" && w3.calls.create === 0, "6. A doctor with that email is not promoted either");

  const other = fakeWorld([existing({ email: "other@example.com", role: "PATIENT" })]);
  const c4 = await runBootstrap(GOOD_ENV, other.deps);
  assert(c4 === 0 && other.users.length === 2 && other.users[0].role === "PATIENT", "7. Unrelated existing users do not block the first admin and stay unchanged");

  const second = fakeWorld();
  assert((await runBootstrap(GOOD_ENV, second.deps)) === 0, "8a. First run succeeds");
  const rerun = await runBootstrap({ ...GOOD_ENV, [BOOTSTRAP_ENV.email]: "another@example.com" }, second.deps);
  assert(rerun === 1 && second.users.length === 1, "8b. A second run cannot add another administrator");

  const invalid = fakeWorld();
  const c5 = await runBootstrap({ ...GOOD_ENV, [BOOTSTRAP_ENV.password]: "weak" }, invalid.deps);
  assert(c5 === 1 && invalid.calls.transaction === 0 && invalid.calls.create === 0, "9. Invalid input stops before the database is used");
  assert(invalid.calls.disconnect === 1, "10. The client is still disconnected after invalid input");
}

async function testSecretsAndFailures() {
  console.log("\n🧪 D. SECRETS AND FAILURES");
  const ok = fakeWorld();
  await runBootstrap(GOOD_ENV, ok.deps);
  const out = [...ok.logs, ...ok.errors].join("\n");
  assert(!out.includes(PASSWORD), "1. Success output never contains the password");
  assert(!out.includes(HASH_PREFIX) && !/\$2[aby]\$/.test(out), "2. Success output never contains a password hash");
  assert(!out.toLowerCase().includes("first.admin@example.com"), "3. Success output does not print the email address");

  const secretBearing = Object.assign(new Error(`insert failed for first.admin@example.com ${PASSWORD} postgresql://user:dbpass@host/db`), { code: "P2002" });
  const fail = fakeWorld([], { failCreateWith: secretBearing });
  const code = await runBootstrap(GOOD_ENV, fail.deps);
  const failOut = [...fail.logs, ...fail.errors].join("\n");
  assert(code === 1 && fail.users.length === 0, "4. A database failure exits 1 with no administrator created");
  assert(!failOut.includes(PASSWORD) && !failOut.includes("dbpass") && !failOut.includes("first.admin@example.com"), "5. Database error text (which may contain secrets) is never printed");
  assert(failOut.includes("P2002"), "6. Only the Prisma error code is reported");
  assert(fail.calls.disconnect === 1, "7. The client is disconnected after a failure");

  const dc = fakeWorld([], { failDisconnect: true });
  const dcCode = await runBootstrap(GOOD_ENV, dc.deps);
  assert(dcCode === 0 && !([...dc.logs, ...dc.errors].join("\n")).includes("boom"), "8. A failing disconnect neither changes the result nor leaks details");
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function testNotWired() {
  console.log("\n🧪 E. EXPLICIT INVOCATION ONLY");
  const apiRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const srcFiles = walk(join(apiRoot, "src")).filter((f) => /\.ts$/.test(f) && !/[\\/]scripts[\\/]bootstrap-admin/.test(f));
  const importers = srcFiles.filter((f) => /bootstrap-admin/.test(readFileSync(f, "utf8")));
  assert(importers.length === 0, "1. No application source imports or references the bootstrap command");
  const seed = readFileSync(join(apiRoot, "prisma", "seed.ts"), "utf8");
  assert(!/bootstrap/i.test(seed), "2. The seed does not invoke bootstrap");

  const pkg = JSON.parse(readFileSync(join(apiRoot, "package.json"), "utf8")) as { scripts: Record<string, string> };
  // Match the command's own path (scripts/bootstrap-admin); the test script legitimately mentions tests/bootstrap-admin.test.ts
  const refs = Object.entries(pkg.scripts).filter(([, cmd]) => /scripts[\\/]bootstrap-admin/.test(cmd)).map(([name]) => name);
  assert(refs.length === 1 && refs[0] === "bootstrap:admin", "3. Only the explicit bootstrap:admin script runs the command");
  assert(pkg.scripts["bootstrap:admin"] === "node dist/src/scripts/bootstrap-admin.js", "4. The script runs the compiled output with node, not tsx");
  for (const lifecycle of ["build", "start", "dev", "postinstall", "prebuild", "postbuild", "prestart", "db:migrate:deploy", "db:seed"]) {
    assert(!(pkg.scripts[lifecycle] ?? "").includes("bootstrap"), `5. '${lifecycle}' does not run bootstrap`);
  }
  const render = readFileSync(join(apiRoot, "..", "..", "render.yaml"), "utf8");
  assert(!/bootstrap/i.test(render), "6. render.yaml does not reference bootstrap or its variables");
  const example = readFileSync(join(apiRoot, "..", "..", ".env.example"), "utf8");
  assert(!/BOOTSTRAP_ADMIN_PASSWORD\s*=\s*\S/.test(example), "7. .env.example carries no bootstrap password");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  First-Administrator Bootstrap Tests (no database)");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    testParsing();
    await testCreation();
    await testRefusals();
    await testSecretsAndFailures();
    testNotWired();
  } catch (error) {
    console.error("\n💥 Unexpected error:", error);
    failed++;
  }
  console.log("\n═══════════════════════════════════════════════════════════");
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length > 0) {
    console.log("  Failures:");
    failures.forEach((f) => console.log(`    - ${f}`));
  }
  console.log("═══════════════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}

run();
