import React from "react";
import { Calendar } from "lucide-react";
import { dateOf } from "./appointmentActions.logic";
import {
  APPOINTMENT_FILTERS,
  FILTER_EMPTY,
  filterAppointments,
  filterCounts,
  nextFilter,
  type AppointmentFilter,
} from "./appointmentFilters.logic";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

interface Props {
  appointments: any[];
  filter: AppointmentFilter;
  onFilterChange: (f: AppointmentFilter) => void;
  onOpen: (id: string) => void;
  onFindDoctor: () => void;
  /** Injected for tests; defaults to the current time. */
  now?: Date;
}

/** Patient appointments with All / Upcoming / Completed tabs (WAI-ARIA tabs pattern). */
export default function AppointmentsList({ appointments, filter, onFilterChange, onOpen, onFindDoctor, now }: Props) {
  const at = now ?? new Date();
  const shown = filterAppointments(appointments, filter, at);
  const counts = filterCounts(appointments, at);
  const empty = FILTER_EMPTY[filter];

  const onKeyDown = (e: React.KeyboardEvent) => {
    const next = nextFilter(filter, e.key);
    if (!next) return;
    e.preventDefault();
    onFilterChange(next);
    // Move focus with the selection (roving tabindex).
    const tab = (e.currentTarget as HTMLElement).parentElement?.querySelector<HTMLElement>(`[data-filter="${next}"]`);
    tab?.focus();
  };

  return (
    <>
      <div className="tabs" role="tablist" aria-label="Filter appointments">
        {APPOINTMENT_FILTERS.map((f) => {
          const selected = f.id === filter;
          return (
            <button
              key={f.id}
              type="button"
              role="tab"
              id={`appt-tab-${f.id}`}
              aria-selected={selected}
              aria-controls="appt-tabpanel"
              tabIndex={selected ? 0 : -1}
              className={`tab ${selected ? "active" : ""}`}
              data-filter={f.id}
              onClick={() => onFilterChange(f.id)}
              onKeyDown={onKeyDown}
            >
              {f.label} <span className="text-muted">({counts[f.id]})</span>
            </button>
          );
        })}
      </div>
      <div role="tabpanel" id="appt-tabpanel" aria-labelledby={`appt-tab-${filter}`} data-testid="appt-tabpanel">
        {shown.length === 0 ? (
          <div className="card">
            <div className="empty" data-testid={`appt-empty-${filter}`}>
              <Calendar size={24} />
              <h3>{empty.title}</h3>
              <p>{empty.text}</p>
              {filter !== "completed" && (
                <button type="button" className="btn btn-accent btn-sm" onClick={onFindDoctor}>Find a doctor</button>
              )}
            </div>
          </div>
        ) : (
          shown.map((a) => {
            const day = dateOf(a);
            const month = MONTHS[Number(day.slice(5, 7)) - 1] ?? "";
            const doctor = `Dr. ${a.doctorProfile?.user?.firstName ?? ""} ${a.doctorProfile?.user?.lastName ?? ""}`.trim();
            return (
              <button
                key={a.id}
                type="button"
                className="appt-row appt-row-button"
                data-appt-id={a.id}
                aria-label={`${doctor}, ${day} at ${a.slotStartTime}, ${a.status}`}
                onClick={() => onOpen(a.id)}
              >
                <span className="appt-date" aria-hidden="true"><span className="d">{Number(day.slice(8, 10))}</span><span className="m">{month}</span></span>
                <span className="appt-info">
                  <span className="appt-title">{doctor}</span>
                  <span className="appt-meta">{a.doctorProfile?.specialisation?.name ? `${a.doctorProfile.specialisation.name} · ` : ""}{day} · {a.slotStartTime}</span>
                </span>
                <span className={`badge badge-${String(a.status).toLowerCase()}`}>{a.status}</span>
              </button>
            );
          })
        )}
      </div>
    </>
  );
}
