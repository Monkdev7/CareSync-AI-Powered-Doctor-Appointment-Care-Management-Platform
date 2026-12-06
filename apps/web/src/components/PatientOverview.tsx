import type { ReactNode } from "react";
import { Bell, Calendar, CalendarCheck, ChevronRight, Clock, Pill, Search, Stethoscope, Users, CheckCircle2, ClipboardList } from "lucide-react";
import {
  dateTile,
  doctorName,
  greeting,
  initialsOf,
  longDate,
  overviewStats,
  statDisplay,
  timeRange,
  upcomingAppointments,
  welcomeSubtitle,
  type LoadPhase,
  type OverviewAppointment,
  type OverviewDoctor,
} from "./patientOverview.logic";

export type OverviewDestination = "doctors" | "appointments" | "medications" | "notifications";

interface Props {
  firstName: string;
  appointments: OverviewAppointment[];
  appointmentsPhase: LoadPhase;
  doctors: OverviewDoctor[];
  doctorsPhase: LoadPhase;
  /** The Google Calendar connection card (passed in so this view stays presentational). */
  calendar: ReactNode;
  onNavigate: (to: OverviewDestination) => void;
  onViewAppointment: (id: string) => void;
  onBookDoctor: (doctor: OverviewDoctor) => void;
  onRetryAppointments: () => void;
  onRetryDoctors: () => void;
  /** Injected for tests; the browser's current time otherwise. */
  now?: Date;
}

const QUICK_ACTIONS: Array<{ to: OverviewDestination; label: string; hint: string; icon: typeof Search }> = [
  { to: "doctors", label: "Find Doctors", hint: "Browse and book", icon: Search },
  { to: "appointments", label: "Appointments", hint: "View and manage", icon: Calendar },
  { to: "medications", label: "Medications", hint: "Schedule and reminders", icon: Pill },
  { to: "notifications", label: "Notifications", hint: "Updates and alerts", icon: Bell },
];

/** Patient Overview dashboard. Presentational: all data and actions come from the patient dashboard. */
export default function PatientOverview({
  firstName, appointments, appointmentsPhase, doctors, doctorsPhase, calendar,
  onNavigate, onViewAppointment, onBookDoctor, onRetryAppointments, onRetryDoctors, now = new Date(),
}: Props) {
  const stats = overviewStats(appointments, doctors);
  const upcoming = upcomingAppointments(appointments, 4);
  const statCards = [
    { label: "Upcoming", value: statDisplay(stats.upcoming, appointmentsPhase), icon: CalendarCheck, tone: "teal" },
    { label: "Completed", value: statDisplay(stats.completed, appointmentsPhase), icon: CheckCircle2, tone: "blue" },
    { label: "Doctors", value: statDisplay(stats.doctors, doctorsPhase), icon: Stethoscope, tone: "navy" },
    { label: "Total visits", value: statDisplay(stats.totalVisits, appointmentsPhase), icon: ClipboardList, tone: "amber" },
  ];

  return (
    <div className="overview" data-testid="patient-overview">
      <header className="page-header">
        <div>
          <p className="page-eyebrow">{longDate(now)}</p>
          <h1 className="page-title">{greeting(now.getHours())}{firstName ? `, ${firstName}` : ""}</h1>
          <p className="page-subtitle">{welcomeSubtitle(stats, appointmentsPhase)}</p>
        </div>
        <button type="button" className="btn btn-accent" onClick={() => onNavigate("doctors")}><Search size={15} aria-hidden="true" />Book an appointment</button>
      </header>

      <section className="stats" aria-label="Your summary">
        {statCards.map((s) => (
          <div className="stat stat-with-icon" key={s.label}>
            <span className={`stat-icon stat-icon-${s.tone}`} aria-hidden="true"><s.icon size={17} /></span>
            <div>
              <div className="stat-label">{s.label}</div>
              <div className="stat-value" aria-live="polite">{s.value}</div>
            </div>
          </div>
        ))}
      </section>

      <div className="overview-grid">
        <section className="card" aria-labelledby="ov-upcoming-title">
          <div className="section-header">
            <div>
              <h2 className="section-title" id="ov-upcoming-title">Upcoming appointments</h2>
              <p className="section-subtitle">Your next confirmed consultations</p>
            </div>
            {appointmentsPhase === "loaded" && stats.upcoming > 0 && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => onNavigate("appointments")}>View all<ChevronRight size={14} aria-hidden="true" /></button>
            )}
          </div>

          {appointmentsPhase === "loading" && (
            <div aria-busy="true" aria-label="Loading appointments">
              {[1, 2].map((i) => <div key={i} className="skel" style={{ height: 64, borderRadius: 12, marginBottom: 8 }} />)}
            </div>
          )}

          {appointmentsPhase === "error" && (
            <div>
              <div className="alert alert-error" role="status">Your appointments could not be loaded.</div>
              <button type="button" className="btn btn-outline btn-sm" onClick={onRetryAppointments}>Retry</button>
            </div>
          )}

          {appointmentsPhase === "loaded" && upcoming.length === 0 && (
            <div className="empty">
              <Calendar aria-hidden="true" />
              <h3>No upcoming appointments</h3>
              <p>When you book a consultation it will appear here, with its date, time and doctor.</p>
              <button type="button" className="btn btn-accent btn-sm" onClick={() => onNavigate("doctors")}>Find a doctor</button>
            </div>
          )}

          {appointmentsPhase === "loaded" && upcoming.length > 0 && (
            <ul className="appt-list">
              {upcoming.map((a, i) => {
                const tile = dateTile(a.slotDate);
                const name = doctorName(a.doctorProfile?.user);
                return (
                  <li key={a.id}>
                    <button
                      type="button"
                      className={`appt-row appt-row-button${i === 0 ? " appt-row-next" : ""}`}
                      onClick={() => onViewAppointment(a.id)}
                      aria-label={`View appointment with ${name} on ${tile.weekday} ${tile.day} ${tile.month} at ${a.slotStartTime}`}
                    >
                      <span className="appt-date" aria-hidden="true"><span className="d">{tile.day}</span><span className="m">{tile.month}</span></span>
                      <span className="appt-info">
                        <span className="appt-title">{name}</span>
                        <span className="appt-meta">
                          {a.doctorProfile?.specialisation?.name ? `${a.doctorProfile.specialisation.name} · ` : ""}
                          <Clock size={11} aria-hidden="true" style={{ verticalAlign: "-1px" }} /> {tile.weekday}, {timeRange(a.slotStartTime, a.slotEndTime)}
                        </span>
                      </span>
                      {i === 0 && <span className="badge badge-info">Next</span>}
                      <span className="badge badge-confirmed">Confirmed</span>
                      <ChevronRight size={16} className="appt-chevron" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <div className="overview-side">
          <section className="card" aria-labelledby="ov-actions-title">
            <h2 className="section-title" id="ov-actions-title" style={{ marginBottom: 12 }}>Quick actions</h2>
            <div className="quick-actions">
              {QUICK_ACTIONS.map((q) => (
                <button type="button" key={q.to} className="quick-action" onClick={() => onNavigate(q.to)}>
                  <span className="quick-action-icon" aria-hidden="true"><q.icon size={15} /></span>
                  <span className="quick-action-text"><span>{q.label}</span><small>{q.hint}</small></span>
                </button>
              ))}
            </div>
          </section>

          <div className="overview-calendar">{calendar}</div>
        </div>
      </div>

      <section className="card" aria-labelledby="ov-doctors-title">
        <div className="section-header">
          <div>
            <h2 className="section-title" id="ov-doctors-title">Available doctors</h2>
            <p className="section-subtitle">Book a consultation with one of our specialists</p>
          </div>
          {doctorsPhase === "loaded" && doctors.length > 0 && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onNavigate("doctors")}>All doctors<ChevronRight size={14} aria-hidden="true" /></button>
          )}
        </div>

        {doctorsPhase === "loading" && (
          <div className="doc-grid" aria-busy="true" aria-label="Loading doctors">
            {[1, 2, 3].map((i) => <div key={i} className="skel" style={{ height: 118, borderRadius: 12 }} />)}
          </div>
        )}

        {doctorsPhase === "error" && (
          <div>
            <div className="alert alert-error" role="status">Doctors could not be loaded.</div>
            <button type="button" className="btn btn-outline btn-sm" onClick={onRetryDoctors}>Retry</button>
          </div>
        )}

        {doctorsPhase === "loaded" && doctors.length === 0 && (
          <div className="empty">
            <Users aria-hidden="true" />
            <h3>No doctors available yet</h3>
            <p>Doctors will appear here once the clinic adds them.</p>
          </div>
        )}

        {doctorsPhase === "loaded" && doctors.length > 0 && (
          <ul className="doc-grid">
            {doctors.slice(0, 3).map((d) => (
              <li key={d.id} className="doc-card">
                <div className="doc-card-top">
                  <div className="doc-av" aria-hidden="true">{initialsOf(d.user)}</div>
                  <div style={{ minWidth: 0 }}>
                    <h4>{doctorName(d.user)}</h4>
                    <p>{d.specialisation?.name || "General practice"}</p>
                  </div>
                </div>
                <div className="doc-meta">
                  {typeof d.consultationDurationMin === "number" && <span><Clock aria-hidden="true" />{d.consultationDurationMin} min consultation</span>}
                  {d.qualifications && d.qualifications.length > 0 && <span>{d.qualifications.slice(0, 2).join(", ")}</span>}
                </div>
                <button type="button" className="btn btn-outline btn-sm btn-block" onClick={() => onBookDoctor(d)} aria-label={`Book an appointment with ${doctorName(d.user)}`}>Book appointment</button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
