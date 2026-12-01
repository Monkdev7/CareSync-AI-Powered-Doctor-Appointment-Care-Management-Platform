import { Clock, Pill } from "lucide-react";
import {
  ADHERENCE_NOTE,
  STATUS_BADGES,
  counts,
  frequencyLabel,
  reminderSummary,
  type MedicationList,
  type PatientMedication,
} from "./medications.logic";

export interface MedicationsViewState {
  phase: "loading" | "loaded" | "error";
  list: MedicationList | null;
  error: string | null;
}

interface Props {
  state: MedicationsViewState;
  onRetry: () => void;
}

function MedicationCard({ med }: { med: PatientMedication }) {
  const badge = STATUS_BADGES[med.status];
  const reminder = reminderSummary(med.latestReminder);
  return (
    <div className="card" data-medication={med.id} style={{ minWidth: 0 }}>
      <div className="flex-between" style={{ alignItems: "flex-start", gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <div className="card-title" style={{ marginBottom: 2, overflowWrap: "anywhere" }}>{med.name}</div>
          <div className="text-sm" style={{ color: "var(--text-2)" }}>{med.dosage}</div>
        </div>
        <span className={`badge ${badge.className}`}>{badge.label}</span>
      </div>

      <div className="form-row" style={{ marginTop: 12 }}>
        <div><div className="form-label">Frequency</div><span style={{ fontSize: 12 }}>{frequencyLabel(med.frequency)}</span></div>
        <div><div className="form-label">Duration</div><span style={{ fontSize: 12 }}>{med.duration || "—"}</span></div>
      </div>
      <div className="form-row" style={{ marginTop: 8 }}>
        <div><div className="form-label">Start</div><span style={{ fontSize: 12 }}>{med.startDate}</span></div>
        <div><div className="form-label">End</div><span style={{ fontSize: 12 }}>{med.endDate}</span></div>
      </div>

      <div style={{ marginTop: 10 }}>
        <div className="form-label">Daily schedule <span className="text-muted text-sm">(clinic local time)</span></div>
        {med.scheduleTimes.length > 0 ? (
          <div className="flex gap-sm" style={{ flexWrap: "wrap" }} aria-label="Daily schedule times">
            {med.scheduleTimes.map((t) => (
              <span key={t} className="badge" style={{ background: "var(--bg)", color: "var(--text-2)", border: "1px solid var(--border)", display: "inline-flex", alignItems: "center", gap: 4 }}>
                <Clock size={10} />{t}
              </span>
            ))}
          </div>
        ) : (
          <span className="text-muted text-sm">No schedule times</span>
        )}
      </div>

      {(med.instructions || med.prescription.instructions) && (
        <div style={{ marginTop: 10, padding: 10, background: "var(--bg)", borderRadius: 6 }}>
          {med.instructions && <p style={{ fontSize: 12, color: "var(--text-2)", marginBottom: med.prescription.instructions ? 6 : 0 }}><strong>How to take:</strong> {med.instructions}</p>}
          {med.prescription.instructions && <p style={{ fontSize: 12, color: "var(--text-2)" }}><strong>Prescription notes:</strong> {med.prescription.instructions}</p>}
        </div>
      )}

      <div style={{ marginTop: 10, borderTop: "1px solid var(--border)", paddingTop: 8 }}>
        <div className="flex gap-sm" style={{ alignItems: "center", flexWrap: "wrap" }}>
          <span className="form-label" style={{ marginBottom: 0 }}>Latest reminder</span>
          <span className={`badge ${reminder.className}`}>{reminder.label}</span>
        </div>
        <p className="text-muted text-sm" style={{ marginTop: 4 }}>{reminder.detail}</p>
      </div>

      {(med.appointment.doctorName || med.appointment.date) && (
        <p className="text-muted text-sm" style={{ marginTop: 6 }}>
          Prescribed{med.appointment.doctorName ? ` by ${med.appointment.doctorName}` : ""}{med.appointment.date ? ` after your visit on ${med.appointment.date}` : ""}
        </p>
      )}
    </div>
  );
}

/** Presentational medications page: every state, no data fetching. */
export default function MedicationsView({ state, onRetry }: Props) {
  const { phase, list, error } = state;

  if (phase === "loading") {
    return <div className="card" data-testid="medications-loading"><p className="text-muted text-sm">Loading your medications…</p></div>;
  }

  if (phase === "error") {
    return (
      <div className="card" data-testid="medications-error">
        <div className="alert alert-error" role="status">{error || "Could not load your medications."}</div>
        <button className="btn btn-outline btn-sm" onClick={onRetry}>Try again</button>
      </div>
    );
  }

  const meds = list?.medications ?? [];
  if (meds.length === 0) {
    return (
      <div className="card" data-testid="medications-empty">
        <div className="empty">
          <Pill size={24} />
          <h3>No medications yet</h3>
          <p>Medications appear here after a doctor adds a prescription to one of your visits.</p>
        </div>
      </div>
    );
  }

  const c = counts(meds);
  return (
    <div data-testid="medications-list">
      <div className="stats" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(120px,1fr))" }}>
        <div className="stat"><div className="stat-label">Active</div><div className="stat-value">{c.ACTIVE}</div></div>
        <div className="stat"><div className="stat-label">Upcoming</div><div className="stat-value">{c.UPCOMING}</div></div>
        <div className="stat"><div className="stat-label">Completed</div><div className="stat-value">{c.COMPLETED}</div></div>
        {c.INACTIVE > 0 && <div className="stat"><div className="stat-label">Inactive</div><div className="stat-value">{c.INACTIVE}</div></div>}
      </div>
      <p className="text-muted text-sm mb-md" role="note">{ADHERENCE_NOTE}</p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(280px,1fr))", gap: 14 }}>
        {meds.map((m) => <MedicationCard key={m.id} med={m} />)}
      </div>
    </div>
  );
}
