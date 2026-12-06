import { CalendarOff } from "lucide-react";
import { STATUS_BADGES, formatCreated, formatDay, leaveDays, leaveStatus, type LeaveRecord } from "./leaveHistory.logic";

export interface LeaveHistoryViewState {
  /** null until a doctor is selected. */
  doctorName: string | null;
  phase: "idle" | "loading" | "loaded" | "error";
  leaves: LeaveRecord[];
  error: string | null;
  /** Calendar date used for Past / On leave now / Upcoming (YYYY-MM-DD). */
  today: string;
}

interface Props {
  state: LeaveHistoryViewState;
  onRetry: () => void;
  /** Time zone for creation dates (tests pass one; the browser's is used otherwise). */
  timeZone?: string;
}

/** Presentational leave history for one doctor: every state, no data fetching. */
export default function LeaveHistoryView({ state, onRetry, timeZone }: Props) {
  const { doctorName, phase, leaves, error, today } = state;

  return (
    <div className="card" data-testid="leave-history">
      <h2 className="card-title">{doctorName ? `Leave history: ${doctorName}` : "Leave history"}</h2>

      {!doctorName && <p className="text-muted text-sm">Select a doctor to see their leave periods.</p>}

      {doctorName && phase === "loading" && <p className="loading-inline" role="status"><span className="spinner" aria-hidden="true" />Loading leave records…</p>}

      {doctorName && phase === "error" && (
        <div className="state-error">
          <div className="alert alert-error" role="status">{error || "Could not load leave records."}</div>
          <button className="btn btn-outline btn-sm" onClick={onRetry}>Retry</button>
        </div>
      )}

      {doctorName && phase === "loaded" && leaves.length === 0 && (
        <div className="empty" data-testid="leave-history-empty">
          <CalendarOff size={24} />
          <h3>No leave recorded</h3>
          <p>{doctorName} has no leave periods. New leave you create appears here.</p>
        </div>
      )}

      {doctorName && phase === "loaded" && leaves.length > 0 && (
        <>
          <p className="list-meta">Newest first. Dates are inclusive calendar days; status is based on {formatDay(today)}.</p>
          {leaves.map((l) => {
            const status = leaveStatus(l, today);
            const badge = STATUS_BADGES[status];
            const days = leaveDays(l);
            const range = l.startDate === l.endDate ? formatDay(l.startDate) : `${formatDay(l.startDate)} – ${formatDay(l.endDate)}`;
            return (
              <div key={l.id} className="leave-item" data-leave={l.id} data-status={status} style={{ opacity: status === "PAST" ? 0.75 : 1 }}>
                <div className="flex-between" style={{ gap: 8, alignItems: "flex-start" }}>
                  <div style={{ minWidth: 0 }}>
                    <div className="cell-strong" style={{ fontSize: "var(--fs-base)" }}>{range}</div>
                    <div className="text-muted text-sm">{days} day{days === 1 ? "" : "s"}{l.createdAt ? ` · created ${formatCreated(l.createdAt, timeZone)}` : ""}</div>
                  </div>
                  <span className={`badge ${badge.className}`}>{badge.label}</span>
                </div>
                <p className="text-sm" style={{ color: "var(--text-2)", marginTop: 4, overflowWrap: "anywhere" }}>{l.reason ? l.reason : <span className="text-muted">No reason given</span>}</p>
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}
