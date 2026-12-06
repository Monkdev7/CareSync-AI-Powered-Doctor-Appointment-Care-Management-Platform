/**
 * Doctor / admin / patient workspace polish: page headings, accessible rows,
 * field error semantics and responsive layout classes.
 *
 * Run: pnpm --filter @healthcare/web test:workspace-polish
 * (the web package has no test runner; this reuses the API package's tsx, like the other UI tests)
 *
 * Synthetic data only; presentational components are rendered to static markup.
 */
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import DoctorVisitView, { type DoctorVisitViewState, type DoctorVisitHandlers } from "../src/components/DoctorVisitView";
import WorkingHoursEditor from "../src/components/WorkingHoursEditor";
import { emptyNoteForm, emptyRow, emptyRxForm, parseNote, validateRx, type RxForm } from "../src/components/visitWorkflow.logic";
import { defaultSchedule } from "../src/components/workingHours.logic";

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✅ ${message}`); passed++; } else { console.error(`  ❌ ${message}`); failed++; failures.push(message); }
}

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (p: string) => readFileSync(join(web, "src", p), "utf8");
const noop = () => {};
const handlers: DoctorVisitHandlers = { onNoteChange: noop, onSaveNote: noop, onRxInstructionsChange: noop, onRowChange: noop, onAddRow: noop, onRemoveRow: noop, onSaveRx: noop, onRetry: noop };
function visit(over: Partial<DoctorVisitViewState>) {
  const base: DoctorVisitViewState = { phase: "loaded", loadError: null, appointmentStatus: "CONFIRMED", note: null, noteForm: emptyNoteForm(), noteErrors: {}, savingNote: false, rxForm: emptyRxForm(), rxValidation: null, savingRx: false, notice: null };
  return renderToStaticMarkup(<DoctorVisitView state={{ ...base, ...over }} handlers={handlers} />);
}

async function run() {
  try {
    console.log("\nA. Doctor visit panel");
    const loading = visit({ phase: "loading" });
    assert(loading.includes('role="status"') && loading.includes("spinner"), "loading state is announced and shows a spinner");
    const form = visit({});
    assert(/<h2 class="card-title">Clinical Notes<\/h2>/.test(form), "card titles are headings");
    assert(!/aria-invalid/.test(form), "no field is marked invalid before an error");
    const errs = visit({ noteErrors: { doctorNotes: "Assessment / notes are required." } });
    assert(/<textarea[^>]*id="vn-notes"[^>]*aria-invalid="true"/.test(errs), "a note field with an error is marked aria-invalid");
    assert(/class="form-error" role="alert">Assessment \/ notes are required\./.test(errs), "errors use the shared form-error style and are announced");
    const note = parseNote({ id: "n1", appointmentId: "a1", doctorNotes: "Examined.", diagnosis: null, followUpDate: null, createdAt: "2026-12-01T10:00:00.000Z", prescriptions: [] })!;
    const invalidRx: RxForm = { instructions: "", rows: [emptyRow()] };
    const rx = visit({ note, rxForm: invalidRx, rxValidation: validateRx(invalidRx) });
    assert(/<fieldset[^>]*class="subcard"[^>]*><legend class="sr-only">Medication 1<\/legend>/.test(rx), "each medication row is a labelled fieldset");
    assert(/aria-invalid="true"/.test(rx), "invalid medication fields are marked aria-invalid");
    assert(!/style="[^"]*opacity/.test(rx), "disabled styling comes from the shared button styles, not inline opacity");
    assert(rx.includes("card-accent-success") && rx.includes(">Saved<"), "the saved note is visibly marked as saved");

    console.log("\nB. Working hours editor");
    const days = defaultSchedule();
    const bad = renderToStaticMarkup(<WorkingHoursEditor days={days} dayErrors={{ MONDAY: "Start time must be before end time." }} durationMin={3} durationError="Use 5 to 120 minutes." onDayChange={noop} onDurationChange={noop} />);
    assert(/id="wh-duration"[^>]*aria-invalid="true"[^>]*aria-describedby="wh-duration-error"/.test(bad), "duration error is linked to its field");
    assert(/class="form-error" id="wh-duration-error" role="alert"/.test(bad), "duration error uses the shared error style");
    assert(/aria-label="Monday start time"[^>]*aria-invalid="true"/.test(bad), "a day with an error marks its time inputs invalid");
    assert((bad.match(/class="wh-day"/g) ?? []).length === 7, "one responsive row per weekday");

    console.log("\nC. Page structure");
    const doctor = src("pages/doctor/Dashboard.tsx");
    const admin = src("pages/admin/Dashboard.tsx");
    const patient = src("pages/patient/Dashboard.tsx");
    assert(/<h1 className="page-title">Schedule<\/h1>/.test(doctor) && /<h1 className="page-title">Notifications<\/h1>/.test(doctor), "doctor views have page headings");
    assert(doctor.includes('className="appt-row appt-row-button" onClick={()=>selectAppt(a)} aria-label='), "doctor appointment rows are labelled buttons");
    assert(doctor.includes('className="grid-2 grid-2-even"') && !doctor.includes('style={{gridTemplateColumns:"1fr 1fr"}}'), "doctor detail columns stack on small screens");
    assert(doctor.includes('className="stats stats-3"') && admin.includes('className="stats stats-3"'), "stat rows use the responsive three-column class");
    for (const t of ["Admin overview", "Doctors", "Add doctor", "Working hours", "Leave management"]) {
      assert(admin.includes(`<h1 className="page-title">${t}</h1>`), `admin view heading: ${t}`);
    }
    assert(/<label className="form-label" htmlFor="doc-first">First name<\/label><input id="doc-first"/.test(admin), "doctor registration labels are tied to their inputs");
    assert(admin.includes('<th scope="col"><span className="sr-only">Account actions</span></th>'), "table headers declare their scope");
    assert(/<h1 className="page-title">Medications<\/h1>/.test(patient) && /<h1 className="page-title">Notifications<\/h1>/.test(patient), "patient medications and notifications have page headings");
    const css = src("styles.css");
    assert(/\.grid-2-even\{grid-template-columns:1fr\}/.test(css.replace(/\s+/g, "")) || css.includes("@media(max-width:900px){.grid-2-even{grid-template-columns:1fr}}"), "even two-column layout collapses on tablets");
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
