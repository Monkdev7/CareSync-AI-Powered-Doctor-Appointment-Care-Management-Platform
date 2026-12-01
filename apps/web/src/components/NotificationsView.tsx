import { Bell } from "lucide-react";
import { badgeLabel, deliveryNote, formatDate, isUnread, typeLabel, type AppNotification } from "./notifications.logic";

export interface NotificationsViewState {
  phase: "loading" | "loaded" | "error";
  items: AppNotification[];
  hasMore: boolean;
  loadingMore: boolean;
  /** Ids with a mark-as-read request in flight. */
  pending: string[];
  /** Load error (initial load) or the latest action error / success. */
  notice: { type: "success" | "error"; text: string } | null;
}

interface Props {
  state: NotificationsViewState;
  onMarkRead: (id: string) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  /** Time zone for dates (tests pass one; the browser's is used otherwise). */
  timeZone?: string;
}

function Item({ n, pending, onMarkRead, timeZone }: { n: AppNotification; pending: boolean; onMarkRead: (id: string) => void; timeZone?: string }) {
  const unread = isUnread(n);
  const note = deliveryNote(n);
  const activate = () => { if (unread && !pending) onMarkRead(n.id); };
  return (
    <div
      className="card"
      data-notification={n.id}
      data-unread={unread ? "true" : "false"}
      role={unread ? "button" : undefined}
      tabIndex={unread ? 0 : undefined}
      aria-label={unread ? `Unread: ${n.subject}. Mark as read` : undefined}
      onClick={activate}
      onKeyDown={(e) => { if (unread && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); activate(); } }}
      style={{
        marginBottom: 10,
        padding: 14,
        cursor: unread && !pending ? "pointer" : "default",
        borderLeft: unread ? "3px solid var(--accent)" : "3px solid transparent",
        background: unread ? "var(--accent-light)" : "var(--surface)",
      }}
    >
      <div className="flex-between" style={{ alignItems: "flex-start", gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <div className="flex gap-sm" style={{ alignItems: "center", flexWrap: "wrap", marginBottom: 2 }}>
            {unread && <span className="badge badge-confirmed" aria-hidden="true">New</span>}
            <span className="text-sm text-muted">{typeLabel(n.type)}</span>
            <span className="text-sm text-muted">· {formatDate(n.createdAt, timeZone)}</span>
          </div>
          <h4 style={{ fontSize: 13, fontWeight: unread ? 600 : 500, color: unread ? "var(--text)" : "var(--text-2)", overflowWrap: "anywhere" }}>{n.subject}</h4>
        </div>
        {unread && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={pending}
            style={pending ? { opacity: 0.5, cursor: "not-allowed", flexShrink: 0 } : { flexShrink: 0 }}
            onClick={(e) => { e.stopPropagation(); activate(); }}
          >
            {pending ? "Marking…" : "Mark as read"}
          </button>
        )}
      </div>
      <p style={{ fontSize: 12, color: "var(--text-2)", marginTop: 6, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{n.body}</p>
      {note && <p className="text-muted text-sm" style={{ marginTop: 6 }}>{note}</p>}
    </div>
  );
}

/** Presentational notifications list: every state, no data fetching. */
export default function NotificationsView({ state, onMarkRead, onLoadMore, onRetry, timeZone }: Props) {
  const { phase, items, hasMore, loadingMore, pending, notice } = state;

  if (phase === "loading") return <div className="card" data-testid="notifications-loading"><p className="text-muted text-sm">Loading notifications…</p></div>;

  if (phase === "error") {
    return (
      <div className="card" data-testid="notifications-error">
        <div className="alert alert-error" role="status">{notice?.text || "Could not load notifications."}</div>
        <button className="btn btn-outline btn-sm" onClick={onRetry}>Try again</button>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="card" data-testid="notifications-empty">
        <div className="empty"><Bell size={24} /><h3>No notifications</h3><p>Updates about your appointments and reminders will appear here.</p></div>
      </div>
    );
  }

  const unreadCount = items.filter(isUnread).length;
  return (
    <div data-testid="notifications-list">
      {notice && <div className={`alert ${notice.type === "success" ? "alert-success" : "alert-error"}`} role="status">{notice.text}</div>}
      <p className="text-muted text-sm mb-md">{unreadCount === 0 ? "All shown notifications are read." : `${unreadCount} unread shown. Select a notification to mark it as read.`}</p>
      {items.map((n) => <Item key={n.id} n={n} pending={pending.includes(n.id)} onMarkRead={onMarkRead} timeZone={timeZone} />)}
      {hasMore && (
        <div style={{ textAlign: "center", marginTop: 6 }}>
          <button className="btn btn-outline btn-sm" onClick={onLoadMore} disabled={loadingMore} style={loadingMore ? { opacity: 0.5, cursor: "not-allowed" } : undefined}>
            {loadingMore ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </div>
  );
}

/** The header count pill. Renders nothing at 0. */
export function UnreadBadgeView({ count }: { count: number }) {
  const label = badgeLabel(count);
  if (!label) return null;
  return (
    <span
      data-testid="unread-badge"
      aria-label={`${label} unread notifications`}
      style={{
        position: "absolute", top: -4, right: -6, minWidth: 16, height: 16, padding: "0 4px",
        borderRadius: 999, background: "var(--danger)", color: "#fff", fontSize: 9, fontWeight: 700,
        lineHeight: "16px", textAlign: "center", pointerEvents: "none",
      }}
    >
      {label}
    </span>
  );
}
