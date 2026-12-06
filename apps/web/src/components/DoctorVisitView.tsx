import { Minus, Plus } from "lucide-react";
import {
  FREQUENCIES,
  LIMITS,
  frequencyLabel,
  type MedicationRow,
  type NoteErrors,
  type NoteForm,
  type RxForm,
  type RxValidation,
  type SavedNote,
} from "./visitWorkflow.logic";

export interface DoctorVisitViewState {
  phase: "loading" | "loaded" | "error";
  loadError: string | null;
  appointmentStatus: string;
  note: SavedNote | null;
  noteForm: NoteForm;
  noteErrors: NoteErrors;
  savingNote: boolean;
  rxForm: RxForm;
  /** Shown only after the doctor tried to save, so an empty form is not shown in red. */
  rxValidation: RxValidation | null;
  savingRx: boolean;
  notice: { type: "success" | "error"; text: string } | null;
}

export interface DoctorVisitHandlers {
  onNoteChange: (patch: Partial<NoteForm>) => void;
  onSaveNote: () => void;
  onRxInstructionsChange: (value: string) => void;
  onRowChange: (key: string, patch: Partial<Omit<MedicationRow, "key">>) => void;
  onAddRow: () => void;
  onRemoveRow: (key: string) => void;
  onSaveRx: () => void;
  onRetry: () => void;
}

const err = (text?: string | null) => (text ? <div className="form-error" role="alert">{text}</div> : null);
/** Marks a field invalid for assistive technology when it has an error. */
const invalid = (text?: string | null) => (text ? true : undefined);

function PrescriptionHistory({ note }: { note: SavedNote }) {
  if (note.prescriptions.length === 0) return <p className="text-muted text-sm" data-testid="rx-history-empty">No prescriptions saved for this visit.</p>;
  return (
    <div data-testid="rx-history">
      {note.prescriptions.map((p, i) => (
        <div key={p.id} data-prescription={p.id} className="info-panel">
          <div className="form-label">Prescription {i + 1}{p.createdAt ? ` · ${p.createdAt.slice(0, 10)}` : ""}</div>
          {p.instructions && <p style={{ marginBottom: 6 }}><strong>Instructions:</strong> {p.instructions}</p>}
          <ul style={{ paddingLeft: 16, margin: 0 }}>
            {p.medications.map((m) => (
              <li key={m.id} className="text-sm" style={{ color: "var(--text-2)", marginBottom: 4, overflowWrap: "anywhere" }}>
                <strong>{m.name}</strong> {m.dosage} · {frequencyLabel(m.frequency)} · {m.duration} · {m.startDate} to {m.endDate}
                {m.instructions ? <span> · {m.instructions}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function MedicationRowFields({ row, index, errors, canRemove, disabled, onChange, onRemove }: {
  row: MedicationRow; index: number; errors: Record<string, string | undefined>; canRemove: boolean; disabled: boolean;
  onChange: (patch: Partial<Omit<MedicationRow, "key">>) => void; onRemove: () => void;
}) {
  const id = (f: string) => `${row.key}-${f}`;
  return (
    <fieldset data-medication-row={row.key} className="subcard">
      <legend className="sr-only">Medication {index + 1}</legend>
      <div className="flex-between" style={{ marginBottom: 8 }}>
        <div className="form-section-title" aria-hidden="true">Medication {index + 1}</div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onRemove} disabled={!canRemove || disabled} aria-label={`Remove medication ${index + 1}`}><Minus size={12} />Remove</button>
      </div>
      <div className="form-row">
        <div className="form-group"><label className="form-label" htmlFor={id("name")}>Name</label><input id={id("name")} value={row.name} maxLength={LIMITS.name} disabled={disabled} aria-invalid={invalid(errors.name)} onChange={(e) => onChange({ name: e.target.value })} placeholder="Drug name" />{err(errors.name)}</div>
        <div className="form-group"><label className="form-label" htmlFor={id("dosage")}>Dosage</label><input id={id("dosage")} value={row.dosage} maxLength={LIMITS.dosage} disabled={disabled} aria-invalid={invalid(errors.dosage)} onChange={(e) => onChange({ dosage: e.target.value })} placeholder="500mg" />{err(errors.dosage)}</div>
      </div>
      <div className="form-row">
        <div className="form-group"><label className="form-label" htmlFor={id("frequency")}>Frequency</label>
          <select id={id("frequency")} value={row.frequency} disabled={disabled} aria-invalid={invalid(errors.frequency)} onChange={(e) => onChange({ frequency: e.target.value as MedicationRow["frequency"] })}>
            {FREQUENCIES.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
          </select>{err(errors.frequency)}</div>
        <div className="form-group"><label className="form-label" htmlFor={id("duration")}>Duration</label><input id={id("duration")} value={row.duration} maxLength={LIMITS.duration} disabled={disabled} aria-invalid={invalid(errors.duration)} onChange={(e) => onChange({ duration: e.target.value })} placeholder="7 days" />{err(errors.duration)}</div>
      </div>
      <div className="form-row">
        <div className="form-group"><label className="form-label" htmlFor={id("start")}>Start date</label><input id={id("start")} type="date" value={row.startDate} disabled={disabled} aria-invalid={invalid(errors.startDate)} onChange={(e) => onChange({ startDate: e.target.value })} />{err(errors.startDate)}</div>
        <div className="form-group"><label className="form-label" htmlFor={id("end")}>End date</label><input id={id("end")} type="date" value={row.endDate} min={row.startDate || undefined} disabled={disabled} aria-invalid={invalid(errors.endDate)} onChange={(e) => onChange({ endDate: e.target.value })} />{err(errors.endDate)}</div>
      </div>
      <div className="form-group" style={{ marginBottom: 0 }}><label className="form-label" htmlFor={id("instructions")}>Instructions (optional)</label><input id={id("instructions")} value={row.instructions} maxLength={LIMITS.medInstructions} disabled={disabled} aria-invalid={invalid(errors.instructions)} onChange={(e) => onChange({ instructions: e.target.value })} placeholder="Take with food" />{err(errors.instructions)}</div>
    </fieldset>
  );
}

/** Presentational doctor visit panel: visit note, prescription history and form. No data fetching. */
export default function DoctorVisitView({ state, handlers }: { state: DoctorVisitViewState; handlers: DoctorVisitHandlers }) {
  const { phase, loadError, appointmentStatus, note, noteForm, noteErrors, savingNote, rxForm, rxValidation, savingRx, notice } = state;

  if (phase === "loading") return <div className="card mb-md"><p className="loading-inline" role="status"><span className="spinner" aria-hidden="true" />Loading visit details…</p></div>;
  if (phase === "error") {
    return (
      <div className="card mb-md state-error">
        <div className="alert alert-error" role="status">{loadError || "Could not load the visit note."}</div>
        <button className="btn btn-outline btn-sm" onClick={handlers.onRetry}>Try again</button>
      </div>
    );
  }

  const noticeEl = notice && <div className={`alert ${notice.type === "success" ? "alert-success" : "alert-error"} mb-md`} role="status">{notice.text}</div>;

  if (!note) {
    if (appointmentStatus === "CANCELLED") {
      return <div className="card mb-md">{noticeEl}<p className="text-muted text-sm">This appointment was cancelled. Visit notes and prescriptions cannot be added.</p></div>;
    }
    return (
      <div className="card mb-md" data-testid="visit-note-form">
        {noticeEl}
        <h2 className="card-title">Clinical Notes</h2>
        <p className="card-subtitle">Record the assessment for this visit. Diagnosis and follow-up are optional.</p>
        <div className="form-group"><label className="form-label" htmlFor="vn-notes">Assessment / Notes</label><textarea id="vn-notes" value={noteForm.doctorNotes} maxLength={LIMITS.doctorNotes} rows={5} disabled={savingNote} aria-invalid={invalid(noteErrors.doctorNotes)} onChange={(e) => handlers.onNoteChange({ doctorNotes: e.target.value })} placeholder="Document findings..." />{err(noteErrors.doctorNotes)}</div>
        <div className="form-group"><label className="form-label" htmlFor="vn-diagnosis">Diagnosis (optional)</label><input id="vn-diagnosis" value={noteForm.diagnosis} maxLength={LIMITS.diagnosis} disabled={savingNote} aria-invalid={invalid(noteErrors.diagnosis)} onChange={(e) => handlers.onNoteChange({ diagnosis: e.target.value })} />{err(noteErrors.diagnosis)}</div>
        <div className="form-group" style={{ maxWidth: 220 }}><label className="form-label" htmlFor="vn-followup">Follow-up date (optional)</label><input id="vn-followup" type="date" value={noteForm.followUpDate} disabled={savingNote} aria-invalid={invalid(noteErrors.followUpDate)} onChange={(e) => handlers.onNoteChange({ followUpDate: e.target.value })} />{err(noteErrors.followUpDate)}</div>
        <p className="text-muted text-sm mb-md">Saving the visit note completes the appointment and prepares the patient's visit summary.</p>
        <button className="btn btn-primary" onClick={handlers.onSaveNote} disabled={savingNote}>{savingNote ? "Saving…" : "Save visit note"}</button>
      </div>
    );
  }

  const rowErrors = rxValidation?.rowErrors ?? {};
  return (
    <>
      {noticeEl}
      <div className="card mb-md card-accent-success" data-testid="visit-note-saved">
        <div className="card-header"><h2 className="card-title">Visit Note</h2><span className="badge badge-completed">Saved</span></div>
        <p style={{ fontSize: "var(--fs-base)", color: "var(--text-2)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{note.doctorNotes}</p>
        {note.diagnosis && <p className="text-sm" style={{ marginTop: 6, color: "var(--text-2)" }}><strong>Dx:</strong> {note.diagnosis}</p>}
        {note.followUpDate && <p className="text-sm" style={{ marginTop: 4, color: "var(--text-2)" }}><strong>Follow-up:</strong> {note.followUpDate}</p>}
      </div>

      <div className="card mb-md">
        <h2 className="card-title">Saved prescriptions</h2>
        <PrescriptionHistory note={note} />
      </div>

      <div className="card" data-testid="rx-form">
        <h2 className="card-title">New prescription</h2>
        <p className="card-subtitle">Add one or more medications, then save the prescription.</p>
        {rxForm.rows.map((row, i) => (
          <MedicationRowFields
            key={row.key}
            row={row}
            index={i}
            errors={rowErrors[row.key] ?? {}}
            canRemove={rxForm.rows.length > 1}
            disabled={savingRx}
            onChange={(patch) => handlers.onRowChange(row.key, patch)}
            onRemove={() => handlers.onRemoveRow(row.key)}
          />
        ))}
        <button type="button" className="btn btn-outline btn-sm mb-md" onClick={handlers.onAddRow} disabled={savingRx}><Plus size={12} />Add medication</button>
        <div className="form-group"><label className="form-label" htmlFor="rx-instructions">Prescription instructions (optional)</label><input id="rx-instructions" value={rxForm.instructions} maxLength={LIMITS.rxInstructions} disabled={savingRx} aria-invalid={invalid(rxValidation?.instructionsError)} onChange={(e) => handlers.onRxInstructionsChange(e.target.value)} placeholder="Finish the full course" />{err(rxValidation?.instructionsError)}</div>
        <button className="btn btn-primary" onClick={handlers.onSaveRx} disabled={savingRx}>{savingRx ? "Saving…" : `Save prescription (${rxForm.rows.length} medication${rxForm.rows.length === 1 ? "" : "s"})`}</button>
      </div>
    </>
  );
}
