/**
 * Doctor workspace sections (Patients, Visit Notes, Prescriptions) and the
 * redesigned registration page.
 *
 * Run: pnpm --filter @healthcare/web test:doctor-records
 * (the web package has no test runner; this reuses the API package's tsx, like the other UI tests)
 *
 * Synthetic data and a fake API client only: nothing is read from or written to a server.
 */
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { DoctorNotesView, DoctorPatientsView, DoctorPrescriptionsView } from "../src/components/DoctorRecordsView";
import {
  loadVisitRecords,
  notePreview,
  patientsFromAppointments,
  prescriptionEntries,
  type DoctorAppointment,
  type VisitRecord,
} from "../src/components/doctorRecords.logic";
import type { ApiResult, VisitApi } from "../src/components/visitWorkflow.logic";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}
const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (p: string) => readFileSync(join(web, "src", p), "utf8");
const noop = () => {};

const pat = (id: string, firstName: string, lastName: string) => ({ id, firstName, lastName, email: `${id}@example.test` });
const appt = (id: string, status: string, date: string, start: string, patient: ReturnType<typeof pat>): DoctorAppointment =>
  ({ id, status, slotDate: `${date}T00:00:00.000Z`, slotStartTime: start, slotEndTime: start, patient });
const ANN = pat("p-ann", "Ann", "Able");
const BOB = pat("p-bob", "Bob", "Baker");
const TODAY = "2026-12-10";
const LIST: DoctorAppointment[] = [
  appt("a1", "COMPLETED", "2026-12-01", "09:00", ANN),
  appt("a2", "COMPLETED", "2026-12-05", "10:00", ANN),
  appt("a3", "CONFIRMED", "2026-12-15", "11:00", ANN),
  appt("a4", "CANCELLED", "2026-12-12", "09:30", BOB),
  appt("a5", "COMPLETED", "2026-12-08", "14:00", BOB),
  appt("a6", "CONFIRMED", "2026-12-02", "08:00", BOB), // past, still CONFIRMED: not "upcoming"
];
const serverNote = (id: string, over: Record<string, unknown> = {}) => ({
  id: `vn-${id}`, appointmentId: id, doctorNotes: `Assessment for ${id}.\nSecond line.`, diagnosis: "Cold", followUpDate: null,
  createdAt: "2026-12-08T10:00:00.000Z", prescriptions: [], postVisitSummary: { rawLlmResponse: "never shown" }, ...over,
});
const serverRx = (id: string) => ({
  id, instructions: "Finish the course", createdAt: "2026-12-08T10:05:00.000Z",
  medications: [{ id: `${id}-m1`, name: "Amoxicillin", dosage: "500mg", frequency: "TWICE_DAILY", duration: "7 days", instructions: "After food", startDate: "2026-12-08T00:00:00.000Z", endDate: "2026-12-14T00:00:00.000Z" }],
});

function fakeApi(handler: (url: string) => Promise<ApiResult> | ApiResult) {
  const calls: string[] = [];
  const api: VisitApi = {
    get: async (url) => { calls.push(url); return handler(url); },
    post: async () => { throw new Error("no writes in this test"); },
  };
  return { api, calls };
}
const ok = (data: unknown): ApiResult => ({ data, error: null });
const notFound: ApiResult = { data: null, error: { code: "NOT_FOUND", message: "Visit note not found" } };

async function run() {
  try {
    console.log("\nA. Patients from the doctor's own appointments");
    const patients = patientsFromAppointments(LIST, TODAY);
    assert(patients.length === 2 && patients[0].name === "Ann Able" && patients[1].name === "Bob Baker", "one entry per patient, sorted by name");
    const ann = patients[0], bob = patients[1];
    assert(ann.total === 3 && ann.completed === 2 && ann.upcoming === 1 && ann.cancelled === 0, "appointment counts per patient");
    assert(ann.lastVisit === "2026-12-05" && ann.next?.id === "a3", "last completed visit and next confirmed appointment");
    assert(bob.upcoming === 0 && bob.next === null && bob.cancelled === 1 && bob.latest.id === "a4", "past CONFIRMED and cancelled appointments are not 'upcoming'");
    assert(patientsFromAppointments([{ ...LIST[0], patient: null }], TODAY).length === 0, "appointments without a patient are skipped");
    assert(patientsFromAppointments([], TODAY).length === 0, "no appointments: no patients");

    console.log("\nB. Visit records (existing visit-note endpoint, per completed appointment)");
    const { api, calls } = fakeApi((url) => {
      if (url.includes("/a1/")) return ok(serverNote("a1"));
      if (url.includes("/a2/")) return ok(serverNote("a2", { prescriptions: [serverRx("rx-1"), serverRx("rx-2")] }));
      if (url.includes("/a5/")) return notFound;
      return { data: null, error: { code: "INTERNAL_ERROR", message: "boom" } };
    });
    const res = await loadVisitRecords(api, "tok", LIST);
    assert(res.ok, "records load");
    const records = res.ok ? res.records : [];
    assert(calls.length === 3 && calls.every((u) => /^\/api\/appointments\/a[125]\/visit-note$/.test(u)), "only COMPLETED appointments are fetched, via GET /api/appointments/:id/visit-note");
    assert(records.map((r) => r.appointment.id).join(",") === "a2,a1", "appointments without a note are skipped; newest visit first");
    assert(res.ok && res.failed === 0, "a missing note is not a failure");
    assert(!JSON.stringify(records).includes("never shown"), "the post-visit summary payload is not carried into the list");
    const partial = await loadVisitRecords(fakeApi((u) => (u.includes("/a1/") ? ok(serverNote("a1")) : { data: null, error: { code: "INTERNAL_ERROR" } })).api, "t", LIST);
    assert(partial.ok && partial.records.length === 1 && partial.failed === 2, "individual failures are counted, not hidden");
    const allFail = await loadVisitRecords(fakeApi(() => { throw new TypeError("Failed to fetch"); }).api, "t", LIST);
    assert(!allFail.ok, "every load failing is an error");
    const none = await loadVisitRecords(fakeApi(() => ok(null)).api, "t", [LIST[2]]);
    assert(none.ok && none.records.length === 0, "no completed appointments: empty, no request");

    console.log("\nC. Prescriptions");
    const entries = prescriptionEntries(records);
    assert(entries.length === 2 && entries[0].prescription.id === "rx-1" && entries[0].index === 1 && entries[1].index === 2 && entries[0].record.appointment.id === "a2", "prescriptions keep their patient and visit");
    assert(notePreview("First line.\nSecond line.") === "First line." && notePreview("x".repeat(200)).length === 160, "note preview is the first line, shortened");

    console.log("\nD. Rendered sections");
    const pHtml = renderToStaticMarkup(<DoctorPatientsView phase="loaded" appointments={LIST} today={TODAY} onOpen={noop} onRetry={noop} />);
    assert(pHtml.includes("Ann Able") && pHtml.includes("p-ann@example.test") && pHtml.includes("2026-12-15 · 11:00") && pHtml.includes("None booked"), "patients table shows contact and appointment context");
    assert(/<button[^>]*aria-label="Open next appointment for Ann Able"/.test(pHtml) && /<button[^>]*aria-label="Open latest appointment for Bob Baker"/.test(pHtml), "each patient has a labelled open action");
    let opened = "";
    const pTree = DoctorPatientsView({ phase: "loaded", appointments: LIST, today: TODAY, onOpen: (a) => { opened = a.id; }, onRetry: noop });
    const findButtons = (node: any, out: any[] = []): any[] => {
      if (Array.isArray(node)) { node.forEach((n) => findButtons(n, out)); return out; }
      if (!node || typeof node !== "object" || !("props" in node)) return out;
      if (node.type === "button") out.push(node);
      findButtons(node.props?.children, out);
      return out;
    };
    findButtons(pTree)[0]?.props.onClick();
    assert(opened === "a3", "opening a patient opens their next appointment");
    const loading = renderToStaticMarkup(<DoctorPatientsView phase="loading" appointments={[]} onOpen={noop} onRetry={noop} />);
    const err = renderToStaticMarkup(<DoctorPatientsView phase="error" appointments={[]} onOpen={noop} onRetry={noop} />);
    const empty = renderToStaticMarkup(<DoctorPatientsView phase="loaded" appointments={[]} onOpen={noop} onRetry={noop} />);
    assert(loading.includes('role="status"') && err.includes("alert-error") && /<button[^>]*>Try again<\/button>/.test(err) && empty.includes("No patients yet"), "patients loading, error and empty states");

    const nHtml = renderToStaticMarkup(<DoctorNotesView phase="loaded" records={records} failed={0} onOpen={noop} onRetry={noop} />);
    assert(nHtml.includes("Assessment for a2.") && !nHtml.includes("Second line.") && nHtml.includes("Dx:</strong> Cold") && nHtml.includes("2 prescriptions"), "notes list shows patient, preview, diagnosis and prescription count");
    assert(/aria-label="Open visit note for Ann Able on 2026-12-05"/.test(nHtml), "each note opens its visit");
    assert(renderToStaticMarkup(<DoctorNotesView phase="loaded" records={[]} failed={0} onOpen={noop} onRetry={noop} />).includes("No visit notes yet"), "notes empty state");
    assert(renderToStaticMarkup(<DoctorNotesView phase="loaded" records={records} failed={2} onOpen={noop} onRetry={noop} />).includes("2 visit notes could not be loaded"), "partial failures are reported");
    assert(renderToStaticMarkup(<DoctorNotesView phase="error" records={[]} failed={0} message="Could not load visit notes. Please try again." onOpen={noop} onRetry={noop} />).includes("Could not load visit notes"), "notes error state");

    const rxHtml = renderToStaticMarkup(<DoctorPrescriptionsView phase="loaded" records={records} failed={0} onOpen={noop} onRetry={noop} />);
    assert(rxHtml.includes("Amoxicillin") && rxHtml.includes("500mg") && rxHtml.includes("Twice daily") && !rxHtml.includes("TWICE_DAILY") && rxHtml.includes("7 days") && rxHtml.includes("2026-12-08 to 2026-12-14"), "medication, dosage, frequency, duration and dates are shown");
    assert(rxHtml.includes("Ann Able") && rxHtml.includes("Visit 2026-12-05 · Prescription 1") && rxHtml.includes("Finish the course") && rxHtml.includes("After food"), "prescriptions show patient, visit and instructions");
    assert(renderToStaticMarkup(<DoctorPrescriptionsView phase="loaded" records={[{ ...records[1] } as VisitRecord]} failed={0} onOpen={noop} onRetry={noop} />).includes("No prescriptions yet"), "prescriptions empty state");
    assert(renderToStaticMarkup(<DoctorPrescriptionsView phase="loading" records={[]} failed={0} onOpen={noop} onRetry={noop} />).includes("Loading prescriptions"), "prescriptions loading state");

    console.log("\nE. Doctor dashboard navigation");
    const doctor = src("pages/doctor/Dashboard.tsx");
    for (const [v, label] of [["patients", "Patients"], ["notes", "Visit Notes"], ["prescriptions", "Prescriptions"]]) {
      assert(doctor.includes(`className={\`sidebar-link \${view==="${v}"?"active":""}\`} onClick={()=>openSection("${v}")} aria-current={view==="${v}"?"page":undefined}><`) && doctor.includes(`/>${label}</button>`), `sidebar ${label} navigates and shows its active state`);
      assert(doctor.includes(`{view==="${v}"&&(<>`), `${label} section renders`);
    }
    assert(!/<button className="sidebar-link"><(Users|FileText|ClipboardList)/.test(doctor), "no inert sidebar buttons remain");
    assert(doctor.includes("loadVisitRecords(api,token,list)") && doctor.includes('api.get("/api/appointments",token)'), "sections use the existing appointments and visit-note endpoints");
    assert(doctor.includes("onClick={()=>{setView(returnTo);setSelected(null);}}") && doctor.includes("if(view!==\"selected\") setReturnTo("), "Back returns to the section an appointment was opened from");
    assert(doctor.includes("<DoctorVisitPanel key={selected.id} appointment={selected} onCompleted={onVisitCompleted}/>"), "opened visits reuse the existing visit workflow");
    const logic = src("components/doctorRecords.logic.ts");
    assert(!/api\.(post|put|patch|delete)\(/.test(logic) && !/\/api\/(patients|prescriptions|visit-notes)\b/.test(logic), "no writes and no invented endpoints");

    console.log("\nF. Registration page");
    const reg = src("pages/Register.tsx");
    assert(reg.includes("try{await register(form);nav(\"/\");}catch(err:any){setError(err.message);}"), "registration call, redirect and error handling unchanged");
    assert(reg.includes('{ok:pw.length>=8,l:"8+ characters"},{ok:/[A-Z]/.test(pw),l:"Uppercase"},{ok:/[a-z]/.test(pw),l:"Lowercase"},{ok:/[0-9]/.test(pw),l:"Number"}'), "password checks unchanged");
    for (const [id, label] of [["reg-first", "First name"], ["reg-last", "Last name"], ["reg-email", "Email"], ["reg-password", "Password"]]) {
      assert(reg.includes(`<label className="form-label" htmlFor="${id}">${label}</label><input id="${id}"`), `${label} label is tied to its input`);
    }
    assert((reg.match(/ required\/>/g) ?? []).length === 4 && reg.includes('type="email"') && reg.includes('type="password"'), "all fields stay required with the same input types");
    assert(reg.includes('className="auth-wrap login-page register-page"') && reg.includes('className="login-logo-mark"') && reg.includes('className="auth-form login-card"'), "uses the Login brand panel, logo tile and form card");
    assert(reg.includes('role="alert"') && reg.includes('aria-describedby="reg-password-rules"'), "errors are announced and password rules are linked to the field");
    assert(reg.includes('<Link to="/login"'), "link back to sign in kept");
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
