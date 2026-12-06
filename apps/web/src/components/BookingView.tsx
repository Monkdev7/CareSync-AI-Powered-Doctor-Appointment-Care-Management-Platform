import React from "react";
import { ArrowLeft, CalendarCheck, CheckCircle2, Clock, AlertCircle } from "lucide-react";
import type { Slot } from "./appointmentActions.logic";
import { doctorProfileContent, type DoctorLike } from "./doctorProfile.logic";
import { MAX_SYMPTOMS_LENGTH, confirmBlocker, formatCountdown, formatLongDate, holdTone, slotLabel } from "./bookingFlow.logic";

export type BookingStep = "select" | "holding" | "held" | "confirming" | "success";
export type SlotsPhase = "loading" | "loaded" | "error";

export interface BookingViewProps {
  doctor: DoctorLike;
  step: BookingStep;
  date: string;
  minDate: string;
  slotsPhase: SlotsPhase;
  slots: Slot[];
  slotsError: string;
  selectedSlot: Slot | null;
  /** Seconds left on the hold (only meaningful while held or confirming). */
  secondsLeft: number;
  symptoms: string;
  /** Latest booking error or notice (hold expired, slot taken, server error). */
  error: string;
  /** The doctor is missing or inactive: the date and time picker is not offered. */
  doctorUnavailable?: boolean;
  onBack: () => void;
  onDateChange: (date: string) => void;
  onSelectSlot: (slot: Slot) => void;
  onRetrySlots: () => void;
  onSymptomsChange: (value: string) => void;
  onConfirm: () => void;
  onViewAppointments: () => void;
}

const STEPS = ["Choose a time", "Add details", "Confirmed"];
const stepIndex = (s: BookingStep) => (s === "select" || s === "holding" ? 0 : s === "success" ? 2 : 1);

/** Booking screen. Presentational and hook-free; BookingFlow owns state, timers and API calls. */
export default function BookingView(p: BookingViewProps) {
  const d = doctorProfileContent(p.doctor);
  const idx = stepIndex(p.step);
  const holding = p.step === "holding";
  const reserved = p.step === "held" || p.step === "confirming";
  const confirming = p.step === "confirming";
  const tone = holdTone(p.secondsLeft);
  const blocker = confirmBlocker(p.symptoms);
  const canConfirm = p.step === "held" && !blocker && p.secondsLeft > 0;
  const announce = p.step === "held" ? (tone === "warning" ? "Less than one minute left to confirm." : tone === "expired" ? "Your reservation has expired." : "") : "";

  const summary = (
    <dl className="summary" data-testid="booking-summary">
      <div><dt>Doctor</dt><dd>{d.name}</dd></div>
      <div><dt>Speciality</dt><dd>{d.specialisation}</dd></div>
      <div><dt>Date</dt><dd>{formatLongDate(p.date)}</dd></div>
      {p.selectedSlot && <div><dt>Time</dt><dd>{slotLabel(p.selectedSlot)}</dd></div>}
    </dl>
  );

  if (p.step === "success") {
    return (
      <div className="card success-panel" data-testid="booking-success" role="status">
        <div className="success-icon" aria-hidden="true"><CheckCircle2 size={26} /></div>
        <h2 className="section-title">Appointment confirmed</h2>
        <p className="text-muted text-sm">Your appointment with {d.name} is booked.</p>
        {summary}
        <button type="button" className="btn btn-accent btn-lg" onClick={p.onViewAppointments} data-testid="view-appointments">View my appointments</button>
      </div>
    );
  }

  return (
    <>
      <button type="button" className="btn btn-ghost btn-sm mb-md" onClick={p.onBack} disabled={confirming}><ArrowLeft size={12} aria-hidden="true" />Back to doctors</button>

      <ol className="book-steps" aria-label="Booking progress" data-testid="booking-steps">
        {STEPS.map((s, i) => (
          <li key={s} className={i < idx ? "done" : ""} aria-current={i === idx ? "step" : undefined}><span className="n" aria-hidden="true">{i + 1}</span>{s}</li>
        ))}
      </ol>

      <div className="book-layout">
        <div>
          <div className="card mb-md" data-testid="booking-doctor">
            <div className="doc-card-top" style={{ marginBottom: 0 }}>
              <div className="doc-av" aria-hidden="true">{d.initials}</div>
              <div className="doc-id">
                <h3>{d.name}</h3>
                <p className="doc-spec">{d.specialisation}</p>
                <p className="text-muted text-sm"><Clock size={11} aria-hidden="true" style={{ verticalAlign: "-1px" }} /> {d.duration}</p>
              </div>
            </div>
            {d.qualifications.length > 0 && <div className="mt-sm" style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>{d.qualifications.map((q, i) => <span key={i} className="chip">{q}</span>)}</div>}
          </div>
          {reserved && <div className="card"><div className="card-title">Your appointment</div>{summary}</div>}
        </div>

        <div>
          {p.error && <div className="alert alert-error" role="alert" data-testid="booking-error"><AlertCircle size={14} aria-hidden="true" style={{ verticalAlign: "-2px", marginRight: 6 }} />{p.error}</div>}

          {p.doctorUnavailable && !reserved && <p className="text-muted text-sm" data-testid="doctor-unavailable-hint">This doctor cannot be booked right now. Please go back and choose another doctor.</p>}

          {!reserved && !p.doctorUnavailable && (
            <div className="card" data-testid="booking-select">
              <div className="card-title">Select date &amp; time</div>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="booking-date">Date</label>
                <input id="booking-date" type="date" value={p.date} min={p.minDate} disabled={holding} onChange={(e) => p.onDateChange(e.target.value)} />
                <span className="date-selected" data-testid="selected-date"><CalendarCheck size={13} aria-hidden="true" />{formatLongDate(p.date)}</span>
              </div>

              <div className="card-title" id="slots-heading" style={{ marginTop: 20 }}>Available times</div>
              <div aria-live="polite">
                {p.slotsPhase === "loading" && (
                  <div className="slot-grid" aria-busy="true" data-testid="slots-loading">{[1, 2, 3, 4, 5, 6].map((i) => <div key={i} className="skel" style={{ height: 36 }} />)}</div>
                )}
                {p.slotsPhase === "error" && (
                  <div className="alert alert-error" role="alert" data-testid="slots-error">{p.slotsError || "Could not load available times."} <button type="button" className="btn btn-outline btn-sm" onClick={p.onRetrySlots} style={{ marginLeft: 8 }}>Try again</button></div>
                )}
                {p.slotsPhase === "loaded" && p.slots.length === 0 && (
                  <p className="text-muted text-sm" data-testid="slots-empty">No available times on this date. Try another date.</p>
                )}
              </div>
              {p.slotsPhase === "loaded" && p.slots.length > 0 && (
                <div className="slot-grid" role="group" aria-labelledby="slots-heading" data-testid="slot-grid">
                  {p.slots.map((s) => {
                    const sel = p.selectedSlot?.startTime === s.startTime;
                    return (
                      <button key={s.startTime} type="button" className={`slot-btn${sel ? " selected" : ""}`} aria-pressed={sel} disabled={holding} onClick={() => p.onSelectSlot(s)}>
                        {s.startTime}<span className="slot-end">{sel && holding ? "Reserving…" : `to ${s.endTime}`}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              <p className="text-muted text-sm" style={{ marginTop: 12 }}>Selecting a time reserves it for 5 minutes while you add your details.</p>
            </div>
          )}

          {reserved && (
            <>
              <div className={`hold-banner ${tone === "normal" ? "" : tone}`} data-testid="hold-banner">
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{tone === "expired" ? "Reservation expired" : "Time reserved for you"}</div>
                  <div style={{ fontSize: 12 }}>{p.selectedSlot ? `${formatLongDate(p.date)}, ${slotLabel(p.selectedSlot)}` : ""}</div>
                </div>
                <div className="hold-time" role="timer" aria-label="Time left to confirm" data-testid="hold-countdown">{formatCountdown(p.secondsLeft)}</div>
              </div>
              <p className="sr-only" role="status" data-testid="hold-announcement">{announce}</p>
              <form className="card" noValidate data-testid="symptoms-form" onSubmit={(e) => { e.preventDefault(); p.onConfirm(); }}>
                <div className="card-title">Tell us why you're visiting</div>
                <div className="form-group">
                  <label className="form-label" htmlFor="booking-symptoms">Symptoms or reason for visit</label>
                  <textarea id="booking-symptoms" rows={5} value={p.symptoms} maxLength={MAX_SYMPTOMS_LENGTH} disabled={confirming} required aria-required="true" aria-describedby="booking-symptoms-hint" placeholder="Describe your symptoms, concerns or reason for the visit" onChange={(e) => p.onSymptomsChange(e.target.value)} />
                  <div className="form-hint" id="booking-symptoms-hint"><span>Your doctor sees this before the visit.</span><span>{p.symptoms.length}/{MAX_SYMPTOMS_LENGTH}</span></div>
                </div>
                <button type="submit" className="btn btn-accent btn-lg btn-block" disabled={!canConfirm || confirming} aria-busy={confirming}>
                  {confirming ? (<><span className="spinner" aria-hidden="true" /> Confirming…</>) : "Confirm appointment"}
                </button>
                <p className="text-muted text-sm" style={{ marginTop: 10 }}>If you are not ready, the reservation is released automatically when the timer ends.</p>
              </form>
            </>
          )}
        </div>
      </div>
    </>
  );
}
