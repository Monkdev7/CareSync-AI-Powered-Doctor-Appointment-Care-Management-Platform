import { Calendar, X } from "lucide-react";
import { MAX_REASON_LENGTH, formatWhen, type ActionAvailability, type Slot } from "./appointmentActions.logic";

/** The stylesheet has no :disabled style, so disabled controls are dimmed here to look unavailable. */
const DIM = { opacity: 0.5, cursor: "not-allowed" } as const;
const dim = (off: boolean) => (off ? DIM : undefined);

export interface ActionsViewState {
  mode: "idle" | "cancel" | "reschedule";
  availability: ActionAvailability;
  /** The appointment's current date (YYYY-MM-DD) and times, and the doctor's display name. */
  current: { date: string; start: string; end: string; doctor: string };
  today: string;
  busy: boolean;
  notice: { type: "success" | "error"; text: string } | null;
  cancelReason: string;
  date: string;
  slots: { phase: "idle" | "loading" | "loaded" | "error"; items: Slot[] };
  selected: Slot | null;
  /** "pick" shows dates and times; "confirm" shows the original and proposed times. */
  step: "pick" | "confirm";
}

export interface ActionsViewHandlers {
  onOpenCancel: () => void;
  onOpenReschedule: () => void;
  onClose: () => void;
  onReasonChange: (value: string) => void;
  onConfirmCancel: () => void;
  onDateChange: (date: string) => void;
  onRetrySlots: () => void;
  onSelectSlot: (slot: Slot) => void;
  onReview: () => void;
  onBack: () => void;
  onConfirmReschedule: () => void;
}

/** Presentational card for cancelling or rescheduling one appointment. Holds no data and calls no API. */
export default function AppointmentActionsView({ state, handlers }: { state: ActionsViewState; handlers: ActionsViewHandlers }) {
  const { mode, availability, current, today, busy, notice, cancelReason, date, slots, selected, step } = state;
  const open = mode !== "idle";
  const rescheduleOff = !!availability.reschedule || open || busy;
  const cancelOff = !!availability.cancel || open || busy;

  return (
    <div className="card mb-md" data-testid="appointment-actions">
      <div className="card-title">Manage appointment</div>

      {notice && <div className={`alert ${notice.type === "success" ? "alert-success" : "alert-error"}`} role="status">{notice.text}</div>}

      <div className="flex gap-sm" style={{ flexWrap: "wrap" }}>
        <button className="btn btn-primary btn-sm" onClick={handlers.onOpenReschedule} disabled={rescheduleOff} style={dim(rescheduleOff)}>Reschedule Appointment</button>
        <button className="btn btn-outline btn-sm" onClick={handlers.onOpenCancel} disabled={cancelOff} style={dim(cancelOff)}>Cancel Appointment</button>
      </div>
      {(availability.cancel || availability.reschedule) && (
        <p className="text-muted text-sm" style={{ marginTop: 8 }}>{availability.cancel ?? availability.reschedule}</p>
      )}

      {mode === "cancel" && (
        <div role="alertdialog" aria-labelledby="cancel-title" aria-describedby="cancel-desc" style={{ marginTop: 14, padding: 14, border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg)" }}>
          <div id="cancel-title" className="card-title" style={{ marginBottom: 6 }}>Cancel this appointment?</div>
          <p id="cancel-desc" className="text-sm" style={{ marginBottom: 10 }}>
            {current.doctor} on {formatWhen(current.date, current.start, current.end)}. The time will be released and you and your doctor will be notified.
          </p>
          <div className="form-group">
            <label className="form-label" htmlFor="cancel-reason">Reason (optional)</label>
            <textarea id="cancel-reason" rows={2} maxLength={MAX_REASON_LENGTH} value={cancelReason} disabled={busy} onChange={(e) => handlers.onReasonChange(e.target.value)} placeholder="Let your doctor know why (optional)" />
          </div>
          <div className="flex gap-sm">
            <button className="btn btn-outline btn-sm" onClick={handlers.onClose} disabled={busy} style={dim(busy)}>Keep appointment</button>
            <button className="btn btn-danger btn-sm" onClick={handlers.onConfirmCancel} disabled={busy} style={dim(busy)}>{busy ? "Cancelling…" : "Yes, cancel appointment"}</button>
          </div>
        </div>
      )}

      {mode === "reschedule" && (
        <div style={{ marginTop: 14, padding: 14, border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg)" }}>
          <div className="flex-between" style={{ marginBottom: 6 }}>
            <div className="card-title" style={{ marginBottom: 0 }}>Reschedule appointment</div>
            <button className="btn btn-ghost btn-sm" onClick={handlers.onClose} disabled={busy} style={dim(busy)} aria-label="Close reschedule"><X size={12} /></button>
          </div>
          <p className="text-muted text-sm" style={{ marginBottom: 10 }}>Current time: {formatWhen(current.date, current.start, current.end)} with {current.doctor}. Times are clinic local time.</p>

          {step === "pick" && (
            <>
              <div className="form-group" style={{ maxWidth: 220 }}>
                <label className="form-label" htmlFor="reschedule-date">New date</label>
                <input id="reschedule-date" type="date" min={today} value={date} disabled={busy} onChange={(e) => handlers.onDateChange(e.target.value)} />
              </div>

              {slots.phase === "loading" && <p className="text-muted text-sm">Loading available times…</p>}
              {slots.phase === "error" && (
                <div>
                  <p className="text-muted text-sm" style={{ marginBottom: 8 }}>Available times could not be loaded.</p>
                  <button className="btn btn-outline btn-sm" onClick={handlers.onRetrySlots}>Try again</button>
                </div>
              )}
              {slots.phase === "loaded" && slots.items.length === 0 && <p className="text-muted text-sm">No available times on this date. Try another date.</p>}
              {slots.phase === "loaded" && slots.items.length > 0 && (
                <div className="slot-grid" role="group" aria-label="Available times">
                  {slots.items.map((s) => (
                    <button
                      key={s.startTime}
                      type="button"
                      className={`slot-btn ${selected?.startTime === s.startTime ? "selected" : ""}`}
                      aria-pressed={selected?.startTime === s.startTime}
                      onClick={() => handlers.onSelectSlot(s)}
                      disabled={busy}
                      style={{ fontFamily: "inherit", ...(busy ? DIM : {}) }}
                    >
                      {s.startTime} – {s.endTime}
                    </button>
                  ))}
                </div>
              )}

              <div style={{ marginTop: 14 }}>
                <button className="btn btn-primary btn-sm" onClick={handlers.onReview} disabled={!selected || busy} style={dim(!selected || busy)}>Review change</button>
              </div>
            </>
          )}

          {step === "confirm" && selected && (
            <div role="alertdialog" aria-labelledby="reschedule-title">
              <div id="reschedule-title" className="form-label">Confirm new time</div>
              <div className="form-row" style={{ marginBottom: 12 }}>
                <div><div className="form-label">Current</div><span style={{ fontSize: 12 }}>{formatWhen(current.date, current.start, current.end)}</span></div>
                <div><div className="form-label">New</div><span style={{ fontSize: 12, fontWeight: 600 }}><Calendar size={11} /> {formatWhen(date, selected.startTime, selected.endTime)}</span></div>
              </div>
              <div className="flex gap-sm">
                <button className="btn btn-outline btn-sm" onClick={handlers.onBack} disabled={busy} style={dim(busy)}>Back</button>
                <button className="btn btn-primary btn-sm" onClick={handlers.onConfirmReschedule} disabled={busy} style={dim(busy)}>{busy ? "Rescheduling…" : "Confirm reschedule"}</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
