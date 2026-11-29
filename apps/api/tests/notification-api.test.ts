/**
 * Notifications API Tests
 * Run: pnpm --filter @healthcare/api test:notification-api
 */
import Fastify, { type FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { authRoutes } from "../src/auth/auth.routes.js";
import { notificationRoutes } from "../src/notifications/notification.routes.js";
import { hashPassword } from "../src/auth/password.js";
import { processPendingNotifications } from "../src/notifications/notification.sender.js";
import { setEmailSender, type EmailPayload } from "../src/notifications/email.sender.js";

const prisma = new PrismaClient();

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/healthcare_db";
process.env.JWT_SECRET = "dev-only-secret-change-in-production-min16chars";
process.env.JWT_EXPIRES_IN = "1h";
process.env.NODE_ENV = "test";

let app: FastifyInstance;
let patientToken: string;
let patient2Token: string;
let doctorToken: string;
let adminToken: string;
let patientId: string;
let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(c: boolean, m: string) { if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ ${m}`); failed++; failures.push(m); } }

const P = "m13t_";
const BYSTANDER = "m13x_"; // fixtures outside the worker scope (stand-in for other local records)
// The sender worker only touches this test's own notifications
const SCOPE = { user: { email: { startsWith: P } } };
const PUBLIC_FIELDS = ["body", "createdAt", "id", "readAt", "referenceId", "referenceType", "status", "subject", "type"];
const HIDDEN_FIELDS = ["userId", "attempts", "maxAttempts", "lastAttemptAt", "errorMessage", "sentAt"];

async function cleanup() {
  await prisma.notification.deleteMany({ where: { user: { email: { startsWith: BYSTANDER } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: BYSTANDER } } });
  await prisma.notification.deleteMany({ where: { user: { email: { startsWith: P } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: P } } });
}

async function login(email: string): Promise<string> {
  const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: "ValidPass123" } });
  return JSON.parse(r.body).data.token;
}
const get = (url: string, token?: string) => app.inject({ method: "GET", url, headers: token ? { authorization: `Bearer ${token}` } : {} });
const patch = (url: string, token?: string, payload?: unknown) =>
  app.inject({ method: "PATCH", url, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload !== undefined ? { payload: payload as any } : {}) });
const list = async (query: string, token: string) => JSON.parse((await get(`/api/notifications${query}`, token)).body).data as any[];

// Fixture ids filled in by setup()
const ids: Record<string, string> = {};
let tieIds: string[] = [];

async function setup() {
  await cleanup();
  const hash = await hashPassword("ValidPass123");
  const mk = (name: string, role: "PATIENT" | "DOCTOR" | "ADMIN") =>
    prisma.user.create({ data: { email: `${P}${name}@t.dev`, passwordHash: hash, firstName: name, lastName: "T", role } });
  const patient = await mk("pat", "PATIENT");
  const patient2 = await mk("pat2", "PATIENT");
  const doctor = await mk("doc", "DOCTOR");
  const admin = await mk("admin", "ADMIN");
  patientId = patient.id;

  const t0 = Date.now() - 60_000;
  const at = (offsetSec: number) => new Date(t0 + offsetSec * 1000);

  // Patient: N1..N5 (older to newer) plus two notifications sharing the newest timestamp
  for (let i = 1; i <= 5; i++) {
    const n = await prisma.notification.create({
      data: {
        userId: patient.id, type: "BOOKING_CONFIRMATION", subject: `N${i}`, body: `Body ${i}`,
        status: i === 5 ? "FAILED" : "SENT", createdAt: at(i),
        // Delivery internals that must never be exposed
        ...(i === 5 ? { attempts: 2, maxAttempts: 3, lastAttemptAt: at(30), errorMessage: "smtp secret failure" } : { attempts: 1, sentAt: at(i + 1) }),
        referenceId: `ref-${i}`, referenceType: "appointment",
      },
    });
    ids[`N${i}`] = n.id;
  }
  const tieTime = at(10);
  const tieA = await prisma.notification.create({ data: { userId: patient.id, type: "CANCELLATION", subject: "TieA", body: "x", status: "SENT", createdAt: tieTime } });
  const tieB = await prisma.notification.create({ data: { userId: patient.id, type: "CANCELLATION", subject: "TieB", body: "x", status: "SENT", createdAt: tieTime } });
  tieIds = [tieA.id, tieB.id].sort().reverse(); // id descending
  // N1 and N3 already read; the rest unread (5 unread in total)
  await prisma.notification.updateMany({ where: { id: { in: [ids.N1, ids.N3] } }, data: { readAt: at(40) } });

  // Other users
  await prisma.notification.create({ data: { userId: patient2.id, type: "DOCTOR_LEAVE", subject: "P2-private", body: "secret of patient 2", status: "SENT", createdAt: at(11) } });
  await prisma.notification.create({ data: { userId: patient2.id, type: "CANCELLATION", subject: "P2-second", body: "y", status: "PENDING", createdAt: at(12) } });
  await prisma.notification.create({ data: { userId: doctor.id, type: "BOOKING_CONFIRMATION", subject: "Doctor-own", body: "d", status: "SENT", createdAt: at(13) } });
  await prisma.notification.create({ data: { userId: admin.id, type: "DOCTOR_LEAVE", subject: "Admin-own", body: "a", status: "SENT", createdAt: at(14) } });
  ids.p2first = (await prisma.notification.findFirstOrThrow({ where: { userId: patient2.id, subject: "P2-private" } })).id;

  app = Fastify({ logger: false });
  await app.register(authRoutes);
  await app.register(notificationRoutes);
  await app.ready();
  patientToken = await login(`${P}pat@t.dev`);
  patient2Token = await login(`${P}pat2@t.dev`);
  doctorToken = await login(`${P}doc@t.dev`);
  adminToken = await login(`${P}admin@t.dev`);
}

async function runTests() {
  console.log("\n🧪 OWN NOTIFICATIONS PER ROLE");
  const pat = await list("", patientToken);
  assert(pat.length === 7 && pat.every((n) => !n.subject.startsWith("P2-") && n.subject !== "Doctor-own" && n.subject !== "Admin-own"), "1. Patient sees only their own 7 notifications");
  const doc = await list("", doctorToken);
  assert(doc.length === 1 && doc[0].subject === "Doctor-own", "1b. Doctor sees only their own notification");
  const adm = await list("", adminToken);
  assert(adm.length === 1 && adm[0].subject === "Admin-own", "1c. Admin sees only their own notification (no cross-user access)");
  const pat2 = await list("", patient2Token);
  assert(pat2.length === 2 && pat2.every((n) => !pat.some((p) => p.id === n.id)), "2. Another patient's notifications are never returned to the first patient");
  assert(!JSON.stringify(pat).includes("secret of patient 2"), "2b. Other user's content absent from response");

  console.log("\n🧪 ORDERING, LIMIT AND OFFSET");
  const order = pat.map((n) => n.id);
  const expected = [...tieIds, ids.N5, ids.N4, ids.N3, ids.N2, ids.N1];
  assert(JSON.stringify(order) === JSON.stringify(expected), "3. Newest first, ties broken by id descending");
  const page1 = await list("?limit=3", patientToken);
  const page2 = await list("?limit=3&offset=3", patientToken);
  const page3 = await list("?limit=3&offset=6", patientToken);
  assert(page1.length === 3 && page2.length === 3 && page3.length === 1, "4. Limit and offset page through the results (3, 3, 1)");
  assert(JSON.stringify([...page1, ...page2, ...page3].map((n) => n.id)) === JSON.stringify(expected), "4b. Pages are contiguous with no overlap or gaps");
  assert((await list("?offset=50", patientToken)).length === 0, "4c. Offset past the end returns an empty array");
  const limited = await get("/api/notifications?limit=100", patientToken);
  assert(limited.statusCode === 200, "4d. limit=100 (maximum) accepted");

  console.log("\n🧪 QUERY VALIDATION");
  for (const q of ["limit=0", "limit=101", "limit=abc", "limit=1.5", "offset=-1", "offset=x", "unread=maybe", "unread=1"]) {
    const r = await get(`/api/notifications?${q}`, patientToken);
    const body = JSON.parse(r.body);
    assert(r.statusCode === 400 && body.error?.code === "VALIDATION_ERROR" && Array.isArray(body.error.details) && body.error.details.length > 0, `5. ?${q} rejected with 400 VALIDATION_ERROR`);
  }

  console.log("\n🧪 UNREAD FILTER AND COUNT");
  const unread = await list("?unread=true", patientToken);
  assert(unread.length === 5 && unread.every((n) => n.readAt === null), "6. unread=true returns only unread notifications");
  assert(!unread.some((n) => n.id === ids.N1 || n.id === ids.N3), "6b. Read notifications excluded");
  assert((await list("?unread=false", patientToken)).length === 7, "6c. unread=false returns all notifications");
  const c1 = await get("/api/notifications/unread-count", patientToken);
  assert(c1.statusCode === 200 && JSON.parse(c1.body).data.count === 5, "7. Unread count is correct ({ data: { count } })");
  assert(JSON.parse((await get("/api/notifications/unread-count", patient2Token)).body).data.count === 2, "7b. Count covers only the caller's own notifications");
  assert(JSON.parse((await get("/api/notifications/unread-count", doctorToken)).body).data.count === 1, "7c. Doctor count");

  console.log("\n🧪 NO INTERNAL FIELDS");
  const sample = pat.find((n) => n.id === ids.N5)!;
  assert(JSON.stringify(Object.keys(sample).sort()) === JSON.stringify(PUBLIC_FIELDS), "8. Only the public fields are returned");
  assert(HIDDEN_FIELDS.every((f) => !(f in sample)) && !JSON.stringify(pat).includes("smtp secret failure"), "8b. userId, attempts, maxAttempts, lastAttemptAt, errorMessage and sentAt are never exposed");

  console.log("\n🧪 MARK AS READ");
  const before = await prisma.notification.findUniqueOrThrow({ where: { id: ids.N5 } });
  assert(before.readAt === null && before.status === "FAILED", "9. Fixture is unread and FAILED before marking");
  const m1 = await patch(`/api/notifications/${ids.N5}/read`, patientToken, {});
  const m1body = JSON.parse(m1.body).data;
  assert(m1.statusCode === 200 && m1body.id === ids.N5 && m1body.readAt !== null, "9b. Marking read returns 200 with readAt set");
  assert(JSON.stringify(Object.keys(m1body).sort()) === JSON.stringify(PUBLIC_FIELDS), "9c. Response uses the same public fields as the list");
  const after = await prisma.notification.findUniqueOrThrow({ where: { id: ids.N5 } });
  assert(after.status === before.status && after.attempts === before.attempts && after.maxAttempts === before.maxAttempts && after.errorMessage === before.errorMessage && after.sentAt === before.sentAt && after.lastAttemptAt?.getTime() === before.lastAttemptAt?.getTime(), "10. Delivery status and retry fields are unchanged");
  await sleepMs(30);
  const m2 = await patch(`/api/notifications/${ids.N5}/read`, patientToken, {});
  assert(m2.statusCode === 200 && JSON.parse(m2.body).data.readAt === m1body.readAt, "11. Repeated mark-as-read preserves the original readAt");
  assert((await prisma.notification.findUniqueOrThrow({ where: { id: ids.N5 } })).readAt?.toISOString() === m1body.readAt, "11b. Stored timestamp unchanged");
  const already = await patch(`/api/notifications/${ids.N1}/read`, patientToken, {});
  assert(already.statusCode === 200 && JSON.parse(already.body).data.readAt !== null, "11c. Marking an already-read notification succeeds");
  assert(JSON.parse((await get("/api/notifications/unread-count", patientToken)).body).data.count === 4, "12. Unread count drops after marking read");
  assert((await list("?unread=true", patientToken)).length === 4, "12b. Unread filter reflects the change");
  const noBody = await patch(`/api/notifications/${ids.N4}/read`, patientToken);
  assert(noBody.statusCode === 200, "13. Request without a body accepted");
  const emptyBody = await patch(`/api/notifications/${ids.N2}/read`, patientToken, {});
  assert(emptyBody.statusCode === 200, "13b. Empty JSON body (as sent by the frontend helper) accepted");

  console.log("\n🧪 OWNERSHIP");
  const foreign = await patch(`/api/notifications/${ids.p2first}/read`, patientToken, {});
  assert(foreign.statusCode === 404 && JSON.parse(foreign.body).error.code === "NOT_FOUND", "14. Another user's notification returns 404 NOT_FOUND");
  assert((await prisma.notification.findUniqueOrThrow({ where: { id: ids.p2first } })).readAt === null, "14b. Other user's notification stays unread");
  const unknown = await patch("/api/notifications/00000000-0000-4000-8000-000000000001/read", patientToken, {});
  assert(unknown.statusCode === 404 && JSON.parse(unknown.body).error.code === "NOT_FOUND", "15. Unknown notification returns 404 NOT_FOUND");
  const badId = await patch("/api/notifications/not-a-uuid/read", patientToken, {});
  assert(badId.statusCode === 404, "15b. Malformed id returns 404");
  assert(JSON.stringify(JSON.parse(foreign.body)) === JSON.stringify(JSON.parse(unknown.body)), "15c. Foreign and unknown ids are indistinguishable");
  const adminForeign = await patch(`/api/notifications/${ids.N3}/read`, adminToken, {});
  assert(adminForeign.statusCode === 404, "15d. Admin cannot mark another user's notification");

  console.log("\n🧪 AUTHENTICATION");
  assert((await get("/api/notifications")).statusCode === 401, "16. GET list without token returns 401");
  assert((await get("/api/notifications/unread-count")).statusCode === 401, "16b. GET unread-count without token returns 401");
  assert((await patch(`/api/notifications/${ids.N2}/read`)).statusCode === 401, "16c. PATCH without token returns 401");
  assert((await get("/api/notifications", "not.a.token")).statusCode === 401, "16d. Invalid token returns 401");

  console.log("\n🧪 SENDER STILL PROCESSES READ NOTIFICATIONS");
  const sent: EmailPayload[] = [];
  setEmailSender({ send: async (p) => { sent.push(p); } });
  const pending = await prisma.notification.create({ data: { userId: patientId, type: "BOOKING_CONFIRMATION", subject: "Sender-after-read", body: "z", status: "PENDING" } });
  const mr = await patch(`/api/notifications/${pending.id}/read`, patientToken, {});
  assert(mr.statusCode === 200, "17. A still-pending notification can be marked read");
  const afterRead = await prisma.notification.findUniqueOrThrow({ where: { id: pending.id } });
  assert(afterRead.status === "PENDING" && afterRead.attempts === 0 && afterRead.readAt !== null, "17b. Marking read leaves it PENDING with 0 attempts");
  // Notifications OUTSIDE this test's scope: one pending, one failed and retry-eligible
  const bystander = await prisma.user.create({ data: { email: `${BYSTANDER}pat@t.dev`, passwordHash: "x", firstName: "B", lastName: "Y", role: "PATIENT" } });
  const byPending = await prisma.notification.create({ data: { userId: bystander.id, type: "BOOKING_CONFIRMATION", subject: "Bystander-pending", body: "b", status: "PENDING" } });
  const byFailed = await prisma.notification.create({ data: { userId: bystander.id, type: "CANCELLATION", subject: "Bystander-failed", body: "b", status: "FAILED", attempts: 1, lastAttemptAt: new Date(Date.now() - 60 * 60_000), errorMessage: "old failure" } });
  // In-scope failed notification that is retry-eligible (backoff elapsed)
  const inFailed = await prisma.notification.create({ data: { userId: patientId, type: "CANCELLATION", subject: "Scoped-retry", body: "r", status: "FAILED", attempts: 1, lastAttemptAt: new Date(Date.now() - 60 * 60_000), errorMessage: "old failure" } });

  const run = await processPendingNotifications(SCOPE);
  const processed = await prisma.notification.findUniqueOrThrow({ where: { id: pending.id } });
  assert(run.sent >= 1 && sent.some((e) => e.subject === "Sender-after-read"), "17c. Sender delivers the notification after it was marked read");
  assert(processed.status === "SENT" && processed.attempts === 1 && processed.sentAt !== null, "17d. Delivery status moves to SENT normally");
  assert(processed.readAt?.getTime() === afterRead.readAt?.getTime(), "17e. Delivery does not alter readAt");

  console.log("\n🧪 WORKER SCOPE ISOLATION");
  const inFailedAfter = await prisma.notification.findUniqueOrThrow({ where: { id: inFailed.id } });
  assert(inFailedAfter.status === "SENT" && sent.some((e) => e.subject === "Scoped-retry"), "18. Scope still covers this test's retry-eligible FAILED notification");
  const byPendingAfter = await prisma.notification.findUniqueOrThrow({ where: { id: byPending.id } });
  assert(byPendingAfter.status === "PENDING" && byPendingAfter.attempts === 0 && byPendingAfter.sentAt === null, "19. Out-of-scope PENDING notification left untouched");
  const byFailedAfter = await prisma.notification.findUniqueOrThrow({ where: { id: byFailed.id } });
  assert(byFailedAfter.status === "FAILED" && byFailedAfter.attempts === 1 && byFailedAfter.errorMessage === "old failure" && byFailedAfter.sentAt === null, "19b. Out-of-scope retry-eligible FAILED notification left untouched");
  assert(!sent.some((e) => e.subject.startsWith("Bystander-")), "19c. No email was sent for out-of-scope notifications");
}

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function run() {
  console.log("══════════════════════════════════════════════════");
  console.log("  Notifications API Tests");
  console.log("══════════════════════════════════════════════════");
  try { await setup(); await runTests(); } catch (e) { console.error("\n💥", e); failed++; } finally {
    await cleanup(); await app?.close(); await prisma.$disconnect();
  }
  console.log(`\n══════════════════════════════════════════════════`);
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length) failures.forEach((f) => console.log(`    - ${f}`));
  console.log("══════════════════════════════════════════════════\n");
  if (failed > 0) process.exit(1);
}
run();
