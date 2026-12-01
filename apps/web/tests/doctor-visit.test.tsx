/**
 * Doctor visit workflow tests: visit note (with follow-up date), multi-medication
 * prescriptions, saved prescription history, duplicate-submit prevention and
 * rendered states.
 *
 * Run: pnpm --filter @healthcare/web test:doctor-visit
 * (the web package has no test runner; this reuses the API package's tsx, like the other UI tests)
 *
 * Uses a fake API client and synthetic data: nothing is written anywhere.
 */

import React from "react"; // tests/ is outside the tsconfig include, so tsx uses the classic JSX transform here
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import DoctorVisitView, { type DoctorVisitViewState, type DoctorVisitHandlers } from "../src/components/DoctorVisitView";
import { createSubmitGuard } from "../src/components/appointmentActions.logic";
import {
  addRow,
  appendPrescription,
  emptyNoteForm,
  emptyRow,
  emptyRxForm,
  loadVisitNote,
  notePayload,
  parseNote,
  removeRow,
  rxPayload,
  savePrescription,
  saveVisitNote,
  updateRow,
  validateNote,
  validateRx,
  type ApiResult,
  type RxForm,
  type SavedNote,
  type VisitApi,
} from "../src/components/visitWorkflow.logic";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}

const ok = (data: unknown): ApiResult => ({ data, error: null });
const err = (code: string, message: string, details?: Array<{ message: string }>): ApiResult => ({ data: null, error: { code, message, details } });
type Call = { method: "GET" | "POST"; url: string; body?: any };
function fakeApi(handler: (c: Call) => ApiResult | Promise<ApiResult>) {
  const calls: Call[] = [];
  const api: VisitApi = {
    get: async (url) => { const c: Call = { method: "GET", url }; calls.push(c); return handler(c); },
    post: async (url, body) => { const c: Call = { method: "POST", url, body }; calls.push(c); return handler(c); },
  };
  return { api, calls };
}
const throwing: VisitApi = { get: async () => { throw new Error("boom internal"); }, post: async () => { throw new Error("boom internal"); } };

const filledRow = (over: Partial<ReturnType<typeof emptyRow>> = {}) => ({ ...emptyRow(), name: "Amoxicillin", dosage: "500mg", frequency: "TWICE_DAILY" as const, duration: "7 days", startDate: "2026-12-14", endDate: "2026-12-20", ...over });
const serverNote = (over: Record<string, unknown> = {}) => ({
  id: "vn-1", appointmentId: "a-1", doctorNotes: "Examined.", diagnosis: "Cold", followUpDate: "2026-12-28T00:00:00.000Z", createdAt: "2026-12-14T10:00:00.000Z",
  prescriptions: [], postVisitSummary: { rawLlmResponse: "secret" }, ...over,
});
const serverRx = (id: string, meds: Array<Record<string, unknown>>, createdAt = "2026-12-14T10:05:00.000Z") => ({
  id, visitNoteId: "vn-1", instructions: "Finish the course", createdAt,
  medications: meds.map((m, i) => ({ id: `${id}-m${i}`, prescriptionId: id, name: "Amoxicillin", dosage: "500mg", frequency: "TWICE_DAILY", duration: "7 days", instructions: null, startDate: "2026-12-14T00:00:00.000Z", endDate: "2026-12-20T00:00:00.000Z", isActive: true, ...m })),
});

async function testNote() {
  console.log("\n🧪 A. VISIT NOTE AND FOLLOW-UP DATE");
  assert(Object.keys(validateNote(emptyNoteForm())).join() === "doctorNotes", "1. Notes are required");
  assert(Object.keys(validateNote({ doctorNotes: "ok", diagnosis: "", followUpDate: "" })).length === 0, "2. Diagnosis and follow-up date are optional");
  assert(!!validateNote({ doctorNotes: "ok", diagnosis: "", followUpDate: "2026-13-45" }).followUpDate, "3. An invalid follow-up date is rejected");
  assert(!!validateNote({ doctorNotes: "x".repeat(5001), diagnosis: "", followUpDate: "" }).doctorNotes && !!validateNote({ doctorNotes: "ok", diagnosis: "x".repeat(1001), followUpDate: "" }).diagnosis, "4. Length limits match the API");
  assert(JSON.stringify(notePayload({ doctorNotes: "  Seen  ", diagnosis: " Cold ", followUpDate: "2026-12-28" })) === JSON.stringify({ doctorNotes: "Seen", diagnosis: "Cold", followUpDate: "2026-12-28" }), "5. The follow-up date is submitted with the note");
  assert(JSON.stringify(notePayload({ doctorNotes: "Seen", diagnosis: "  ", followUpDate: "" })) === JSON.stringify({ doctorNotes: "Seen" }), "6. Empty optional fields are omitted");

  const f = fakeApi(() => ok(serverNote()));
  const r = await saveVisitNote(f.api, "t", "a-1", { doctorNotes: "Examined.", diagnosis: "Cold", followUpDate: "2026-12-28" });
  assert(r.ok && f.calls[0].method === "POST" && f.calls[0].url === "/api/appointments/a-1/visit-note" && f.calls[0].body.followUpDate === "2026-12-28", "7. Saves with POST /api/appointments/:id/visit-note including the follow-up date");
  assert(r.ok && r.note.followUpDate === "2026-12-28" && r.note.prescriptions.length === 0, "8. A note without any prescription is a valid result");
  const v = fakeApi(() => ok(serverNote()));
  const rv = await saveVisitNote(v.api, "t", "a-1", emptyNoteForm());
  assert(!rv.ok && rv.code === "VALIDATION" && v.calls.length === 0 && !!rv.errors?.doctorNotes, "9. An invalid note sends nothing");
  const dup = await saveVisitNote(fakeApi(() => err("DUPLICATE", "Visit note already exists for this appointment")).api, "t", "a-1", { doctorNotes: "x", diagnosis: "", followUpDate: "" });
  assert(!dup.ok && dup.code === "DUPLICATE" && /already exists/.test(dup.message), "10. A duplicate note is reported");
  const cancelled = await saveVisitNote(fakeApi(() => err("APPOINTMENT_CANCELLED", "x")).api, "t", "a-1", { doctorNotes: "x", diagnosis: "", followUpDate: "" });
  assert(!cancelled.ok && /cancelled/.test(cancelled.message), "11. A cancelled appointment is reported");
  const net = await saveVisitNote(throwing, "t", "a-1", { doctorNotes: "x", diagnosis: "", followUpDate: "" });
  assert(!net.ok && !net.message.includes("boom"), "12. A network failure is generic");

  const none = await loadVisitNote(fakeApi(() => err("NOT_FOUND", "Visit note not found")).api, "t", "a-1");
  assert(none.ok && none.note === null, "13. No note yet (404) is not an error");
  const loaded = await loadVisitNote(fakeApi(() => ok(serverNote({ prescriptions: [serverRx("rx-2", [{}], "2026-12-14T11:00:00.000Z"), serverRx("rx-1", [{}, { name: "Ibuprofen" }], "2026-12-14T10:00:00.000Z")] }))).api, "t", "a-1");
  assert(loaded.ok && loaded.note!.prescriptions.map((p) => p.id).join() === "rx-1,rx-2", "14. Saved prescriptions are loaded oldest first");
  assert(loaded.ok && loaded.note!.prescriptions[0].medications.length === 2 && loaded.note!.prescriptions[0].medications[0].startDate === "2026-12-14", "15. Medications and plain dates are parsed");
  assert(loaded.ok && !JSON.stringify(loaded.note).includes("secret") && !JSON.stringify(loaded.note).includes("prescriptionId"), "16. Unrelated fields (summary internals) are not kept");
  assert(!(await loadVisitNote(fakeApi(() => err("INTERNAL_ERROR", "boom")).api, "t", "a-1")).ok, "17. Other load errors are reported");
}

function testRows() {
  console.log("\n🧪 B. MULTIPLE MEDICATION ROWS");
  let form = emptyRxForm();
  assert(form.rows.length === 1, "1. The form starts with one medication row");
  form = addRow(addRow(form));
  assert(form.rows.length === 3 && new Set(form.rows.map((r) => r.key)).size === 3, "2. Rows can be added, each with its own key");
  const middle = form.rows[1].key;
  form = updateRow(form, middle, { name: "Ibuprofen", dosage: "200mg" });
  assert(form.rows[1].name === "Ibuprofen" && form.rows[0].name === "" && form.rows[2].name === "", "3. Editing one row leaves the others unchanged");
  form = removeRow(form, form.rows[0].key);
  assert(form.rows.length === 2 && form.rows[0].key === middle, "4. A row can be removed");
  form = removeRow(form, form.rows[1].key);
  const last = removeRow(form, form.rows[0].key);
  assert(last.rows.length === 1 && last === form, "5. The last row can never be removed");

  const invalid = validateRx(emptyRxForm());
  const key = Object.keys(invalid.rowErrors)[0];
  assert(!invalid.valid && ["name", "dosage", "duration", "startDate", "endDate"].every((f) => (invalid.rowErrors[key] as any)[f]), "6. An empty row reports every required field");
  const good: RxForm = { instructions: "", rows: [filledRow(), filledRow({ name: "Ibuprofen", dosage: "200mg", frequency: "THREE_TIMES_DAILY" as any })] };
  assert(validateRx(good).valid, "7. Two complete rows are valid");
  const mixed: RxForm = { instructions: "", rows: [filledRow(), { ...emptyRow() }] };
  const mv = validateRx(mixed);
  assert(!mv.valid && Object.keys(mv.rowErrors).length === 1 && mv.rowErrors[mixed.rows[1].key] !== undefined, "8. Only the incomplete row is flagged");
  const backwards = validateRx({ instructions: "", rows: [filledRow({ startDate: "2026-12-20", endDate: "2026-12-14" })] });
  assert(!backwards.valid && /on or after/.test(Object.values(backwards.rowErrors)[0].endDate ?? ""), "9. An end date before the start date is rejected");
  assert(!validateRx({ instructions: "x".repeat(2001), rows: [filledRow()] }).valid, "10. Prescription instructions are length-limited");
  assert(!validateRx({ instructions: "", rows: [filledRow({ frequency: "HOURLY" as any })] }).valid, "11. An unknown frequency is rejected");

  const payload = rxPayload({ instructions: "  Finish the course ", rows: [filledRow({ instructions: " With food " }), filledRow({ name: " Ibuprofen ", dosage: "200mg", instructions: "  " })] });
  assert(payload.medications.length === 2 && payload.instructions === "Finish the course", "12. The payload has one entry per row and trimmed instructions");
  assert(!JSON.stringify(payload).includes("\"key\"") && payload.medications[1].name === "Ibuprofen", "13. Row keys are not sent and values are trimmed");
  assert(payload.medications[0].instructions === "With food" && !("instructions" in payload.medications[1]), "14. Optional row instructions are sent only when present");
  assert(!("instructions" in rxPayload({ instructions: " ", rows: [filledRow()] })), "15. Empty prescription instructions are omitted");
}

async function testPrescriptionSave() {
  console.log("\n🧪 C. SAVING PRESCRIPTIONS AND HISTORY");
  const form: RxForm = { instructions: "Finish the course", rows: [filledRow(), filledRow({ name: "Ibuprofen", dosage: "200mg" })] };
  const f = fakeApi(() => ok(serverRx("rx-9", [{}, { name: "Ibuprofen", dosage: "200mg" }])));
  const r = await savePrescription(f.api, "t", "a-1", form);
  assert(r.ok && f.calls[0].url === "/api/appointments/a-1/prescription" && f.calls[0].body.medications.length === 2, "1. Both medications are sent in one request");
  assert(r.ok && r.prescription.medications.length === 2 && r.prescription.instructions === "Finish the course", "2. The saved prescription is returned for display");
  const v = fakeApi(() => ok({}));
  const rv = await savePrescription(v.api, "t", "a-1", emptyRxForm());
  assert(!rv.ok && rv.code === "VALIDATION" && v.calls.length === 0, "3. An invalid prescription sends nothing");
  const noNote = await savePrescription(fakeApi(() => err("NO_VISIT_NOTE", "x")).api, "t", "a-1", form);
  assert(!noNote.ok && /visit note before/.test(noNote.message), "4. A missing visit note is explained");
  const api400 = await savePrescription(fakeApi(() => err("VALIDATION_ERROR", "Invalid request data", [{ message: "Must be YYYY-MM-DD" }])).api, "t", "a-1", form);
  assert(!api400.ok && api400.message === "Must be YYYY-MM-DD", "5. API validation details are shown");
  assert(!(await savePrescription(throwing, "t", "a-1", form)).ok, "6. A network failure is handled");

  const note = parseNote(serverNote({ prescriptions: [serverRx("rx-1", [{}])] }))!;
  const p = parseNote(serverNote({ prescriptions: [serverRx("rx-2", [{}, {}])] }))!.prescriptions[0];
  const appended = appendPrescription(note, p);
  assert(appended.prescriptions.map((x) => x.id).join() === "rx-1,rx-2", "7. A new prescription is appended to the history");
  assert(appendPrescription(appended, p).prescriptions.length === 2, "8. The same prescription is never listed twice");

  // Repeated clicks: one request while saving
  const guard = createSubmitGuard();
  const slow = fakeApi(async () => { await new Promise((res) => setTimeout(res, 15)); return ok(serverRx("rx-3", [{}])); });
  await Promise.all([1, 2, 3].map(() => guard.run(() => savePrescription(slow.api, "t", "a-1", form))));
  assert(slow.calls.length === 1, "9. Triple-clicking Save prescription sends one request");
  const noteGuard = createSubmitGuard();
  const slowNote = fakeApi(async () => { await new Promise((res) => setTimeout(res, 15)); return ok(serverNote()); });
  await Promise.all([1, 2].map(() => noteGuard.run(() => saveVisitNote(slowNote.api, "t", "a-1", { doctorNotes: "x", diagnosis: "", followUpDate: "" }))));
  assert(slowNote.calls.length === 1, "10. Double-clicking Save visit note sends one request");
}

const noop = () => {};
const handlers: DoctorVisitHandlers = { onNoteChange: noop, onSaveNote: noop, onRxInstructionsChange: noop, onRowChange: noop, onAddRow: noop, onRemoveRow: noop, onSaveRx: noop, onRetry: noop };
function render(over: Partial<DoctorVisitViewState>) {
  const base: DoctorVisitViewState = { phase: "loaded", loadError: null, appointmentStatus: "CONFIRMED", note: null, noteForm: emptyNoteForm(), noteErrors: {}, savingNote: false, rxForm: emptyRxForm(), rxValidation: null, savingRx: false, notice: null };
  return renderToStaticMarkup(<DoctorVisitView state={{ ...base, ...over }} handlers={handlers} />);
}

function testRendering() {
  console.log("\n🧪 D. RENDERED STATES");
  assert(render({ phase: "loading" }).includes("Loading visit details"), "1. Loading state");
  const e = render({ phase: "error", loadError: "Could not load the visit note." });
  assert(e.includes("alert-error") && /<button[^>]*>Try again<\/button>/.test(e), "2. Error state with retry");
  const form = render({});
  assert(form.includes("Clinical Notes") && form.includes('id="vn-followup"') && form.includes('type="date"') && form.includes("Follow-up date (optional)"), "3. The note form includes a follow-up date field");
  assert(form.includes("completes the appointment") && !form.includes('data-testid="rx-form"'), "4. Before a note exists there is no prescription form");
  assert(/<button[^>]*disabled=""[^>]*>Saving…<\/button>/.test(render({ savingNote: true })), "5. Save visit note is disabled while saving");
  const errs = render({ noteErrors: { doctorNotes: "Assessment / notes are required.", followUpDate: "Enter a valid follow-up date." } });
  assert(errs.includes("notes are required") && errs.includes("valid follow-up date"), "6. Note errors are shown");
  const cancelled = render({ appointmentStatus: "CANCELLED" });
  assert(cancelled.includes("was cancelled") && !cancelled.includes("Clinical Notes"), "7. A cancelled appointment shows no note form");

  const noRx = parseNote(serverNote())!;
  const saved = render({ note: noRx });
  assert(saved.includes("Visit Note") && saved.includes("Examined.") && saved.includes("Follow-up:</strong> 2026-12-28"), "8. The saved note shows notes, diagnosis and follow-up date");
  assert(saved.includes("No prescriptions saved for this visit") && saved.includes('data-testid="rx-form"'), "9. A visit with no prescription shows an empty history and the prescription form");

  const withRx: SavedNote = parseNote(serverNote({ prescriptions: [serverRx("rx-1", [{}, { name: "Ibuprofen", dosage: "200mg", frequency: "THREE_TIMES_DAILY", instructions: "After meals" }])] }))!;
  const hist = render({ note: withRx });
  assert(hist.includes('data-prescription="rx-1"') && hist.includes("Prescription 1") && hist.includes("Finish the course"), "10. Saved prescriptions are displayed with their instructions");
  assert(hist.includes("Amoxicillin") && hist.includes("Ibuprofen") && hist.includes("Three times daily") && hist.includes("2026-12-14 to 2026-12-20") && hist.includes("After meals"), "11. Each saved medication shows dosage, frequency, dates and instructions");

  const one = render({ note: noRx });
  assert((one.match(/data-medication-row=/g) ?? []).length === 1 && /<button[^>]*disabled=""[^>]*aria-label="Remove medication 1"/.test(one), "12. With one row, Remove is disabled");
  const three: RxForm = addRow(addRow(emptyRxForm()));
  const many = render({ note: noRx, rxForm: three });
  assert((many.match(/data-medication-row=/g) ?? []).length === 3 && many.includes("Save prescription (3 medications)"), "13. Multiple rows render, and the save button shows the count");
  assert(!/<button[^>]*disabled=""[^>]*aria-label="Remove medication 2"/.test(many), "14. With several rows, Remove is enabled");
  for (const field of ["Name", "Dosage", "Frequency", "Duration", "Start date", "End date", "Instructions (optional)"]) {
    assert(many.includes(`>${field}</label>`), `15. Each row has a ${field} field`);
  }
  const invalidForm: RxForm = { instructions: "", rows: [emptyRow()] };
  const showErrs = render({ note: noRx, rxForm: invalidForm, rxValidation: validateRx(invalidForm) });
  assert(showErrs.includes("Medication name is required") && showErrs.includes("Start date is required"), "16. Row errors appear after a save attempt");
  assert(!render({ note: noRx, rxForm: invalidForm }).includes("Medication name is required"), "17. No errors are shown before the doctor tries to save");
  const saving = render({ note: noRx, savingRx: true });
  assert(/<button[^>]*disabled=""[^>]*>Saving…<\/button>/.test(saving) && /<button[^>]*disabled=""[^>]*>.*Add medication<\/button>/.test(saving), "18. While saving, Save and Add medication are disabled");
  assert(render({ note: noRx, notice: { type: "success", text: "Prescription saved with 2 medications." } }).includes("alert-success"), "19. A success message is shown");
  assert(render({ note: noRx, notice: { type: "error", text: "Save the visit note before adding a prescription." } }).includes("alert-error"), "20. An error message is shown");
}

function testIntegration() {
  console.log("\n🧪 E. DOCTOR DASHBOARD INTEGRATION");
  const web = join(dirname(fileURLToPath(import.meta.url)), "..");
  const doctor = readFileSync(join(web, "src", "pages", "doctor", "Dashboard.tsx"), "utf8");
  const panel = readFileSync(join(web, "src", "components", "DoctorVisitPanel.tsx"), "utf8");
  assert(doctor.includes("<DoctorVisitPanel key={selected.id} appointment={selected} onCompleted={onVisitCompleted}/>"), "1. The appointment detail uses the visit panel");
  assert(!doctor.includes("medications[0]") && !doctor.includes("submitRx") && !doctor.includes("submitNote"), "2. The old single-medication form is gone");
  assert(/onVisitCompleted=\(\)=>\{ setSelected\(\(s:any\)=>s\?\{\.\.\.s,status:"COMPLETED"\}:s\); load\(\); \}/.test(doctor), "3. After the note is saved, the appointment shows COMPLETED and the list reloads");
  assert(panel.includes("noteGuard.current.run") && panel.includes("rxGuard.current.run"), "4. Both saves are guarded against repeated clicks");
  assert(/rxForm: emptyRxForm\(\)/.test(panel) && panel.includes("appendPrescription"), "5. After saving, the form is cleared and the history updated");
  assert(doctor.includes("<NotificationsPanel/>") && doctor.includes("<CalendarConnection />"), "6. Existing doctor features are kept");
}

async function run() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Doctor Visit Workflow Tests");
  console.log("═══════════════════════════════════════════════════════════");
  try {
    await testNote();
    testRows();
    await testPrescriptionSave();
    testRendering();
    testIntegration();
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
