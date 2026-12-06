import React from "react";
import { ClipboardList, FileText, Users } from "lucide-react";
import { dateOf } from "./appointmentActions.logic";
import { frequencyLabel } from "./visitWorkflow.logic";
import {
  notePreview,
  patientName,
  patientsFromAppointments,
  prescriptionEntries,
  type DoctorAppointment,
  type VisitRecord,
} from "./doctorRecords.logic";

export type SectionPhase = "loading" | "loaded" | "error";

function Loading({ text }: { text: string }) {
  return <div className="card" data-testid="records-loading"><p className="loading-inline" role="status"><span className="spinner" aria-hidden="true" />{text}</p></div>;
}
function Failed({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div className="card state-error" data-testid="records-error">
      <div className="alert alert-error" role="status">{text}</div>
      <button type="button" className="btn btn-outline btn-sm" onClick={onRetry}>Try again</button>
    </div>
  );
}
function Empty({ icon: Icon, title, text }: { icon: typeof Users; title: string; text: string }) {
  return <div className="card" data-testid="records-empty"><div className="empty"><Icon size={24} /><h3>{title}</h3><p>{text}</p></div></div>;
}
const PartialNotice = ({ failed }: { failed: number }) =>
  failed > 0 ? <div className="alert alert-warning" role="status">{failed} visit note{failed === 1 ? "" : "s"} could not be loaded. Try again to refresh the list.</div> : null;

// ─── Patients ────────────────────────────────────────────────────────────
export function DoctorPatientsView({ phase, appointments, today, onOpen, onRetry }: {
  phase: SectionPhase; appointments: DoctorAppointment[]; today?: string;
  onOpen: (a: DoctorAppointment) => void; onRetry: () => void;
}) {
  if (phase === "loading") return <Loading text="Loading your patients…" />;
  if (phase === "error") return <Failed text="Could not load your appointments." onRetry={onRetry} />;
  const patients = patientsFromAppointments(appointments, today);
  if (patients.length === 0) return <Empty icon={Users} title="No patients yet" text="Patients appear here once they book an appointment with you." />;
  return (
    <section className="card" aria-labelledby="doc-patients-title" data-testid="doctor-patients">
      <div className="card-header"><h2 className="card-title" id="doc-patients-title">Your patients</h2><span className="text-muted text-sm">{patients.length} patient{patients.length === 1 ? "" : "s"}</span></div>
      <div className="table-wrap">
        <table>
          <thead><tr><th scope="col">Patient</th><th scope="col">Appointments</th><th scope="col">Last visit</th><th scope="col">Next appointment</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {patients.map((p) => (
              <tr key={p.id} data-patient={p.id}>
                <td><div className="cell-strong">{p.name}</div>{p.email && <div className="cell-muted">{p.email}</div>}</td>
                <td className="cell-nowrap">
                  {p.total} total
                  <div className="cell-muted">{p.completed} completed · {p.upcoming} upcoming{p.cancelled ? ` · ${p.cancelled} cancelled` : ""}</div>
                </td>
                <td className="cell-nowrap">{p.lastVisit ?? <span className="cell-muted">None yet</span>}</td>
                <td className="cell-nowrap">{p.next ? `${dateOf(p.next)} · ${p.next.slotStartTime}` : <span className="cell-muted">None booked</span>}</td>
                <td className="cell-actions">
                  <button type="button" className="btn btn-outline btn-sm" onClick={() => onOpen(p.next ?? p.latest)} aria-label={`Open ${p.next ? "next" : "latest"} appointment for ${p.name}`}>
                    {p.next ? "Open next" : "Open latest"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ─── Visit notes ─────────────────────────────────────────────────────────
export function DoctorNotesView({ phase, records, failed, message, onOpen, onRetry }: {
  phase: SectionPhase; records: VisitRecord[]; failed: number; message?: string | null;
  onOpen: (a: DoctorAppointment) => void; onRetry: () => void;
}) {
  if (phase === "loading") return <Loading text="Loading visit notes…" />;
  if (phase === "error") return <Failed text={message || "Could not load visit notes."} onRetry={onRetry} />;
  if (records.length === 0) {
    return <>{<PartialNotice failed={failed} />}<Empty icon={FileText} title="No visit notes yet" text="Notes you save from an appointment appear here. Saving a note completes the appointment." /></>;
  }
  return (
    <div data-testid="doctor-notes">
      <PartialNotice failed={failed} />
      <ul className="records-list" aria-label="Visit notes">
        {records.map(({ appointment: a, note }) => (
          <li key={note.id} className="card records-item" data-note={note.id}>
            <div className="card-header">
              <div><h3 className="card-title">{patientName(a)}</h3><p className="cell-muted">Visit {dateOf(a)} · {a.slotStartTime}</p></div>
              <span className="badge badge-completed">{note.prescriptions.length} prescription{note.prescriptions.length === 1 ? "" : "s"}</span>
            </div>
            {note.diagnosis && <p className="text-sm" style={{ color: "var(--text-2)", marginBottom: 4 }}><strong>Dx:</strong> {note.diagnosis}</p>}
            <p className="records-preview">{notePreview(note.doctorNotes)}</p>
            {note.followUpDate && <p className="cell-muted" style={{ marginTop: 4 }}>Follow-up: {note.followUpDate}</p>}
            <div className="form-actions" style={{ marginTop: "var(--space-3)" }}>
              <button type="button" className="btn btn-outline btn-sm" onClick={() => onOpen(a)} aria-label={`Open visit note for ${patientName(a)} on ${dateOf(a)}`}>Open visit</button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ─── Prescriptions ───────────────────────────────────────────────────────
export function DoctorPrescriptionsView({ phase, records, failed, message, onOpen, onRetry }: {
  phase: SectionPhase; records: VisitRecord[]; failed: number; message?: string | null;
  onOpen: (a: DoctorAppointment) => void; onRetry: () => void;
}) {
  if (phase === "loading") return <Loading text="Loading prescriptions…" />;
  if (phase === "error") return <Failed text={message || "Could not load prescriptions."} onRetry={onRetry} />;
  const entries = prescriptionEntries(records);
  if (entries.length === 0) {
    return <>{<PartialNotice failed={failed} />}<Empty icon={ClipboardList} title="No prescriptions yet" text="Prescriptions you add after saving a visit note appear here." /></>;
  }
  return (
    <div data-testid="doctor-prescriptions">
      <PartialNotice failed={failed} />
      <ul className="records-list" aria-label="Prescriptions">
        {entries.map(({ prescription: p, record, index }) => {
          const a = record.appointment;
          return (
            <li key={p.id} className="card records-item" data-prescription={p.id}>
              <div className="card-header">
                <div><h3 className="card-title">{patientName(a)}</h3><p className="cell-muted">Visit {dateOf(a)} · Prescription {index}{p.createdAt ? ` · saved ${p.createdAt.slice(0, 10)}` : ""}</p></div>
                <button type="button" className="btn btn-outline btn-sm" onClick={() => onOpen(a)} aria-label={`Open visit for ${patientName(a)} on ${dateOf(a)}`}>Open visit</button>
              </div>
              {p.instructions && <p className="text-sm" style={{ color: "var(--text-2)", marginBottom: 8 }}><strong>Instructions:</strong> {p.instructions}</p>}
              {p.medications.length === 0 ? <p className="cell-muted">No medications recorded.</p> : (
                <div className="table-wrap">
                  <table>
                    <thead><tr><th scope="col">Medication</th><th scope="col">Dosage</th><th scope="col">Frequency</th><th scope="col">Duration</th><th scope="col">Dates</th></tr></thead>
                    <tbody>
                      {p.medications.map((m) => (
                        <tr key={m.id}>
                          <td><div className="cell-strong">{m.name || "—"}</div>{m.instructions && <div className="cell-muted">{m.instructions}</div>}</td>
                          <td className="cell-nowrap">{m.dosage || "—"}</td>
                          <td className="cell-nowrap">{m.frequency ? frequencyLabel(m.frequency) : "—"}</td>
                          <td className="cell-nowrap">{m.duration || "—"}</td>
                          <td className="cell-nowrap">{m.startDate && m.endDate ? `${m.startDate} to ${m.endDate}` : <span className="cell-muted">—</span>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
