import { Calendar } from "lucide-react";
import type { ConnectionStatus, Notice } from "./calendarConnection.logic";

export interface CalendarConnectionViewState {
  phase: "loading" | "loaded" | "error";
  status: ConnectionStatus | null;
  busy: "connecting" | "disconnecting" | null;
  notice: Notice | null;
}

interface Props {
  state: CalendarConnectionViewState;
  onConnect: () => void;
  onDisconnect: () => void;
  onRetry: () => void;
}

/** Presentational card: renders every state, holds no data and calls no API. */
export default function CalendarConnectionView({ state, onConnect, onDisconnect, onRetry }: Props) {
  const { phase, status, busy, notice } = state;
  const working = busy !== null;

  return (
    <div className="card" style={{ marginBottom: 16 }} data-testid="calendar-connection">
      <div className="flex-between">
        <div className="card-title" style={{ marginBottom: 0, display: "flex", alignItems: "center", gap: 6 }}>
          <Calendar size={14} />Google Calendar
        </div>
        {phase === "loaded" && status?.connected && <span className="badge badge-confirmed">Connected</span>}
        {phase === "loaded" && status && !status.connected && status.needsReconnect && <span className="badge badge-pending">Reconnect needed</span>}
        {phase === "loaded" && status && !status.connected && !status.needsReconnect && <span className="badge badge-cancelled">Not connected</span>}
      </div>

      {notice && <div className={`alert ${notice.type === "success" ? "alert-success" : "alert-error"}`} role="status" style={{ marginTop: 12, marginBottom: 0 }}>{notice.text}</div>}

      {phase === "loading" && <p className="text-muted text-sm" style={{ marginTop: 12 }}>Checking Google Calendar connection…</p>}

      {phase === "error" && (
        <div style={{ marginTop: 12 }}>
          <p className="text-muted text-sm" style={{ marginBottom: 8 }}>Google Calendar status is unavailable right now.</p>
          <button className="btn btn-outline btn-sm" onClick={onRetry}>Try again</button>
        </div>
      )}

      {phase === "loaded" && status?.connected && (
        <div style={{ marginTop: 12 }}>
          <p className="text-muted text-sm" style={{ marginBottom: 10 }}>Your appointments are added to your Google Calendar automatically.</p>
          <button className="btn btn-outline btn-sm" onClick={onDisconnect} disabled={working}>{busy === "disconnecting" ? "Disconnecting…" : "Disconnect"}</button>
        </div>
      )}

      {phase === "loaded" && status && !status.connected && (
        <div style={{ marginTop: 12 }}>
          <p className="text-muted text-sm" style={{ marginBottom: 10 }}>
            {status.needsReconnect
              ? "Google access was revoked or expired. Connect again to resume calendar updates."
              : "Connect Google Calendar to add your appointments to your calendar automatically."}
          </p>
          <button className="btn btn-primary btn-sm" onClick={onConnect} disabled={working}>{busy === "connecting" ? "Redirecting…" : "Connect Google Calendar"}</button>
        </div>
      )}
    </div>
  );
}
