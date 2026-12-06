/**
 * Inactive doctors: patient directory visibility, availability validation, and
 * admin activation / deactivation through PATCH /api/doctors/:id.
 *
 * Run: pnpm --filter @healthcare/api test:doctor-active-visibility
 *
 * No database: an in-memory fake Prisma client is installed on globalThis.prisma
 * before src/db.ts is imported (db.ts reuses that global outside production), so
 * every query below is answered by the fake. DATABASE_URL points at an unusable
 * address so an unexpected real query would fail instead of touching data.
 * No appointments or slot holds are created anywhere.
 */
process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.JWT_SECRET = "test-only-secret-min-16-chars";
process.env.JWT_EXPIRES_IN = "1h";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}

// ─── Fake data ──────────────────────────────────────────────────────────────
const USERS: Record<string, { id: string; email: string; role: "ADMIN" | "PATIENT" | "DOCTOR"; isActive: boolean }> = {
  admin: { id: "admin", email: "admin@fake.test", role: "ADMIN", isActive: true },
  patient: { id: "patient", email: "patient@fake.test", role: "PATIENT", isActive: true },
  doctorUser: { id: "doctorUser", email: "doc@fake.test", role: "DOCTOR", isActive: true },
};
function doctor(id: string, lastName: string, isActive: boolean) {
  return {
    id,
    user: { id: `u-${id}`, email: `${id}@fake.test`, firstName: "Fake", lastName, phone: null, role: "DOCTOR", isActive, createdAt: new Date(0) },
    specialisation: { id: "spec", name: "Cardiology" },
    qualifications: ["MD"],
    bio: null,
    consultationDurationMin: 30,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}
const ACTIVE = doctor("doc-active", "Active", true);
const INACTIVE = doctor("doc-inactive", "Inactive", false);
const DOCTORS = [ACTIVE, INACTIVE];

const calls: { model: string; method: string; args: any }[] = [];
const matchesWhere = (d: (typeof DOCTORS)[number], where: any) =>
  (where?.user?.isActive === undefined || d.user.isActive === where.user.isActive) &&
  (where?.specialisationId === undefined || d.specialisation.id === where.specialisationId);

const handlers: Record<string, Record<string, (args: any) => any>> = {
  user: {
    findUnique: ({ where }) => Object.values(USERS).find((u) => u.id === where.id) ?? null,
    // In-memory only: flips the fake doctor's user record.
    update: ({ where, data }) => {
      const d = DOCTORS.find((x) => x.user.id === where.id);
      if (!d) throw new Error("fake: no such user");
      Object.assign(d.user, data);
      return d.user;
    },
  },
  doctorProfile: {
    findMany: ({ where }) => DOCTORS.filter((d) => matchesWhere(d, where)),
    findUnique: ({ where }) => {
      const d = DOCTORS.find((x) => x.id === where.id) ?? null;
      return d ? { ...d, userId: d.user.id } : null;
    },
    update: () => { throw new Error("fake: doctorProfile.update must not be called by a status change"); },
  },
  // Monday 09:00-10:00 for every doctor, no leave, nothing booked or held.
  doctorWorkingHour: { findFirst: ({ where }) => (where.dayOfWeek === "MONDAY" ? { startTime: "09:00", endTime: "10:00" } : null) },
  doctorLeave: { findFirst: () => null },
  appointment: { findMany: () => [] },
  slotHold: { findMany: () => [] },
};
const fakePrisma = new Proxy({}, {
  get(_t, model: string) {
    if (model === "$transaction") return async (fn: (tx: any) => any) => fn(fakePrisma);
    return new Proxy({}, {
      get(_m, method: string) {
        return async (args: any) => {
          calls.push({ model, method, args });
          const h = handlers[model]?.[method];
          if (!h) throw new Error(`Unexpected prisma.${model}.${method} in test`);
          return h(args);
        };
      },
    });
  },
});
(globalThis as any).prisma = fakePrisma;

async function run() {
  const Fastify = (await import("fastify")).default;
  const { doctorRoutes } = await import("../src/doctors/doctor.routes.js");
  const { signToken } = await import("../src/auth/jwt.js");
  const { createSlotHold, AppError } = await import("../src/appointments/appointment.service.js");

  const app = Fastify();
  await app.register(doctorRoutes);
  await app.ready();
  const token = (u: keyof typeof USERS) =>
    signToken({ sub: USERS[u].id, role: USERS[u].role, email: USERS[u].email }, process.env.JWT_SECRET!, "1h");
  const get = (url: string, u: keyof typeof USERS) =>
    app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token(u)}` } });

  try {
    console.log("\n1. Patient-facing directory");
    const pr = await get("/api/doctors", "patient");
    const pIds = (pr.json().data as any[]).map((d) => d.id);
    assert(pr.statusCode === 200, "patient list: 200");
    assert(pIds.includes(ACTIVE.id), "active doctor appears for patients");
    assert(!pIds.includes(INACTIVE.id), "inactive doctor hidden from patients");
    const prForced = await get("/api/doctors?isActive=false", "patient");
    assert(!(prForced.json().data as any[]).some((d) => d.id === INACTIVE.id), "patient cannot ask for inactive doctors with ?isActive=false");
    const first = (pr.json().data as any[])[0];
    assert(first && first.user && "isActive" in first.user && "specialisation" in first && "consultationDurationMin" in first, "response contract unchanged ({data:[doctor...]} with the same fields)");
    const dr = await get("/api/doctors", "doctorUser");
    assert(!(dr.json().data as any[]).some((d) => d.id === INACTIVE.id), "non-admin doctor role also gets active doctors only");

    console.log("\n2. Admin still sees inactive doctors");
    const ar = await get("/api/doctors", "admin");
    const aIds = (ar.json().data as any[]).map((d) => d.id);
    assert(ar.statusCode === 200 && aIds.includes(ACTIVE.id) && aIds.includes(INACTIVE.id), "admin list includes active and inactive doctors");
    const aInactive = await get("/api/doctors?isActive=false", "admin");
    assert(JSON.stringify((aInactive.json().data as any[]).map((d) => d.id)) === JSON.stringify([INACTIVE.id]), "admin ?isActive=false returns inactive doctors");
    const aActive = await get("/api/doctors?isActive=true", "admin");
    assert(JSON.stringify((aActive.json().data as any[]).map((d) => d.id)) === JSON.stringify([ACTIVE.id]), "admin ?isActive=true still filters");
    const aDetail = await get(`/api/doctors/${INACTIVE.id}`, "admin");
    assert(aDetail.statusCode === 200 && aDetail.json().data.id === INACTIVE.id, "admin can still open an inactive doctor's record");

    console.log("\n3. Availability");
    const MONDAY = "2026-12-07";
    const ok = await get(`/api/doctors/${ACTIVE.id}/availability?date=${MONDAY}`, "patient");
    const okData = ok.json().data;
    assert(ok.statusCode === 200, "active doctor: 200");
    assert(okData.doctorId === ACTIVE.id && okData.date === MONDAY && okData.consultationDurationMin === 30, "active doctor: same response shape");
    assert(JSON.stringify(okData.slots) === JSON.stringify([{ startTime: "09:00", endTime: "09:30" }, { startTime: "09:30", endTime: "10:00" }]), "active doctor: slots as before");
    const tuesday = await get(`/api/doctors/${ACTIVE.id}/availability?date=2026-12-08`, "patient");
    assert(tuesday.statusCode === 200 && tuesday.json().data.slots.length === 0, "active doctor without hours that day: 200 with no slots");

    calls.length = 0;
    const inactive = await get(`/api/doctors/${INACTIVE.id}/availability?date=${MONDAY}`, "patient");
    assert(inactive.statusCode === 404, "inactive doctor: 404");
    assert(inactive.json().error?.code === "DOCTOR_NOT_FOUND" && inactive.json().error?.message === "Doctor not found or inactive", "inactive doctor: same error as slot hold");
    assert(inactive.json().data === undefined, "inactive doctor: no slots returned");
    assert(!calls.some((c) => c.model === "doctorWorkingHour" || c.model === "slotHold" || c.model === "appointment"), "inactive doctor: slots never computed");
    const adminInactive = await get(`/api/doctors/${INACTIVE.id}/availability?date=${MONDAY}`, "admin");
    assert(adminInactive.statusCode === 404, "inactive doctor has no bookable availability for any role");
    const missing = await get(`/api/doctors/no-such-doctor/availability?date=${MONDAY}`, "patient");
    assert(missing.statusCode === 404 && missing.json().error?.code === "NOT_FOUND", "missing doctor: existing 404 NOT_FOUND unchanged");
    const badDate = await get(`/api/doctors/${INACTIVE.id}/availability?date=nope`, "patient");
    assert(badDate.statusCode === 400, "invalid date still 400 VALIDATION_ERROR");
    const noAuth = await app.inject({ method: "GET", url: `/api/doctors/${ACTIVE.id}/availability?date=${MONDAY}` });
    assert(noAuth.statusCode === 401, "availability still requires authentication");

    console.log("\n4. Slot-hold validation unchanged");
    for (const [label, id] of [["inactive", INACTIVE.id], ["missing", "no-such-doctor"]] as const) {
      calls.length = 0;
      let err: any = null;
      try {
        await createSlotHold(USERS.patient.id, { doctorProfileId: id, slotDate: MONDAY, slotStartTime: "09:00", slotEndTime: "09:30" } as any);
      } catch (e) { err = e; }
      assert(err instanceof AppError && err.statusCode === 404 && err.code === "DOCTOR_NOT_FOUND" && err.message === "Doctor not found or inactive", `hold for ${label} doctor rejected with 404 DOCTOR_NOT_FOUND`);
      assert(!calls.some((c) => c.model === "slotHold"), `hold for ${label} doctor never touches slot holds`);
    }

    console.log("\n5. Admin activation / deactivation (existing PATCH /api/doctors/:id)");
    const patch = (id: string, body: unknown, u?: keyof typeof USERS) =>
      app.inject({ method: "PATCH", url: `/api/doctors/${id}`, payload: body as any, headers: u ? { authorization: `Bearer ${token(u)}` } : {} });
    const statusWrites = () => calls.filter((c) => (c.model === "user" && c.method === "update") || c.model === "doctorProfile" && c.method === "update");

    for (const u of ["patient", "doctorUser"] as const) {
      calls.length = 0;
      const res = await patch(INACTIVE.id, { isActive: true }, u);
      assert(res.statusCode === 403 && res.json().error?.code === "FORBIDDEN", `${u} gets 403`);
      assert(statusWrites().length === 0 && INACTIVE.user.isActive === false, `${u}: nothing written`);
    }
    const anon = await patch(INACTIVE.id, { isActive: true });
    assert(anon.statusCode === 401, "unauthenticated gets 401");

    calls.length = 0;
    const missingDoc = await patch("no-such-doctor", { isActive: true }, "admin");
    assert(missingDoc.statusCode === 404 && missingDoc.json().error?.code === "NOT_FOUND" && statusWrites().length === 0, "missing doctor id: 404, nothing written");
    const oddId = await patch("%20%27;drop", { isActive: true }, "admin");
    assert(oddId.statusCode === 404, "malformed doctor id handled safely (404)");
    for (const bad of [{ isActive: "yes" }, { isActive: 1 }, { isActive: null }]) {
      calls.length = 0;
      const res = await patch(INACTIVE.id, bad, "admin");
      assert(res.statusCode === 400 && res.json().error?.code === "VALIDATION_ERROR" && statusWrites().length === 0, `invalid isActive ${JSON.stringify(bad.isActive)}: 400, nothing written`);
    }

    // Activate the inactive doctor.
    calls.length = 0;
    const before = JSON.stringify({ ...INACTIVE, user: { ...INACTIVE.user, isActive: undefined } });
    const act = await patch(INACTIVE.id, { isActive: true }, "admin");
    const updates = calls.filter((c) => c.model === "user" && c.method === "update");
    assert(act.statusCode === 200 && act.json().data.id === INACTIVE.id && act.json().data.user.isActive === true, "admin activates an inactive doctor (200, isActive true)");
    assert(updates.length === 1 && updates[0].args.where.id === INACTIVE.user.id && JSON.stringify(updates[0].args.data) === '{"isActive":true}', "only User.isActive is written, on the doctor's own user");
    assert(!calls.some((c) => c.model === "doctorProfile" && c.method === "update"), "doctor profile fields untouched");
    assert(!calls.some((c) => ["appointment", "doctorWorkingHour", "doctorLeave", "slotHold"].includes(c.model)), "no appointment, working-hours, leave or hold access");
    assert(JSON.stringify({ ...INACTIVE, user: { ...INACTIVE.user, isActive: undefined } }) === before, "no other field changed");
    assert(!("passwordHash" in act.json().data.user), "response has no password hash");
    const nowListed = await get("/api/doctors", "patient");
    assert((nowListed.json().data as any[]).some((d) => d.id === INACTIVE.id), "after activation the doctor appears in the patient directory");
    const nowAvail = await get(`/api/doctors/${INACTIVE.id}/availability?date=${MONDAY}`, "patient");
    assert(nowAvail.statusCode === 200 && nowAvail.json().data.slots.length === 2, "after activation availability follows saved working hours");

    // Deactivate the active doctor.
    calls.length = 0;
    const deact = await patch(ACTIVE.id, { isActive: false }, "admin");
    assert(deact.statusCode === 200 && deact.json().data.user.isActive === false, "admin deactivates an active doctor (200, isActive false)");
    const dUpdates = calls.filter((c) => c.model === "user" && c.method === "update");
    assert(dUpdates.length === 1 && JSON.stringify(dUpdates[0].args.data) === '{"isActive":false}', "deactivation writes only User.isActive");
    assert(!calls.some((c) => c.model === "appointment"), "existing appointments are not cancelled or modified");
    const hidden = await get("/api/doctors", "patient");
    assert(!(hidden.json().data as any[]).some((d) => d.id === ACTIVE.id), "after deactivation the doctor leaves the patient directory");
    const noAvail = await get(`/api/doctors/${ACTIVE.id}/availability?date=${MONDAY}`, "patient");
    assert(noAvail.statusCode === 404 && noAvail.json().error?.code === "DOCTOR_NOT_FOUND", "after deactivation availability is refused");
    let holdErr: any = null;
    try { await createSlotHold(USERS.patient.id, { doctorProfileId: ACTIVE.id, slotDate: MONDAY, slotStartTime: "09:00", slotEndTime: "09:30" } as any); } catch (e) { holdErr = e; }
    assert(holdErr instanceof AppError && holdErr.code === "DOCTOR_NOT_FOUND", "after deactivation holds are refused");
    const adminSees = await get("/api/doctors", "admin");
    assert((adminSees.json().data as any[]).some((d) => d.id === ACTIVE.id && d.user.isActive === false), "admin still sees the deactivated doctor");
  } catch (error) {
    console.error("\n💥 Unexpected error:", error);
    failed++;
  } finally {
    await app.close();
  }

  console.log("\n═══════════════════════════════════════════════════════════");
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  if (failures.length > 0) {
    console.log("  Failures:");
    failures.forEach((f) => console.log(`    - ${f}`));
  }
  console.log("═══════════════════════════════════════════════════════════\n");
  process.exit(failed > 0 ? 1 : 0);
}
run();
