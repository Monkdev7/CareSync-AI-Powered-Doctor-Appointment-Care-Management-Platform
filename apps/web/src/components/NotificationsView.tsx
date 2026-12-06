import React, { useState } from "react";
import { Bell, BellRing, CalendarCheck, CalendarClock, CalendarOff, CalendarX, ChevronDown, Pill, type LucideIcon } from "lucide-react";
import { badgeLabel, deliveryNote, displayTitle, formatDate, isUnread, notificationContent, typeLabel, typeTone, type AppNotification, type BodyBlock } from "./notifications.logic";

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

const TYPE_ICONS: Record<string, LucideIcon> = {
  BOOKING_CONFIRMATION: CalendarCheck,
  APPOINTMENT_REMINDER: BellRing,
  CANCELLATION: CalendarX,
  APPOINTMENT_RESCHEDULED: CalendarClock,
  DOCTOR_LEAVE: CalendarOff,
  MEDICATION_REMINDER: Pill,
};

function Details({ blocks }: { blocks: BodyBlock[] }) {
  const out: React.ReactNode[] = [];
  let fields: { label: string; value: string }[] = [];
  const flush = () => {
    if (fields.length) out.push(<dl key={`f${out.length}`} className="notif-fields">{fields.map((f, i) => <div key={i}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl>);
    fields = [];
  };
  for (const b of blocks) {
    if (b.kind === "field") { fields.push(b); continue; }
    flush();
    out.push(b.kind === "heading"
      ? <h4 key={`h${out.length}`} className="notif-group">{b.text}</h4>
      : <p key={`t${out.length}`} className="notif-text">{b.text}</p>);
  }
  flush();
  return <>{out}</>;
}

function Item({ n, pending, onMarkRead, timeZone }: { n: AppNotification; pending: boolean; onMarkRead: (id: string) => void; timeZone?: string }) {
  const [open, setOpen] = useState(false);
  const unread = isUnread(n);
  const note = deliveryNote(n);
  const content = notificationContent(n.body);
  const Icon = TYPE_ICONS[n.type] ?? Bell;
  const title = displayTitle(n.subject);
  const detailsId = `notif-details-${n.id}`;
  const markRead = () => { if (unread && !pending) onMarkRead(n.id); };
  // Opening an unread notification marks it read, as selecting it did before.
  const toggle = () => { setOpen((o) => !o); if (!open) markRead(); };
  return (
    <li
      className={`notif-item notif-${typeTone(n.type)}${unread ? " is-unread" : ""}`}
      data-notification={n.id}
      data-unread={unread ? "true" : "false"}
      style={{ borderLeft: unread ? "3px solid var(--accent)" : "3px solid transparent" }}
    >
      <div className="notif-main">
        <span className="notif-icon" aria-hidden="true"><Icon size={16} /></span>
        <div className="notif-body">
          <div className="notif-meta">
            <span className="notif-type">{typeLabel(n.type)}</span>
            <span aria-hidden="true">·</span>
            <time dateTime={n.createdAt}>{formatDate(n.createdAt, timeZone)}</time>
            {unread && <span className="badge badge-confirmed notif-new" aria-hidden="true">New</span>}
          </div>
          <h3 className="notif-title" style={{ fontWeight: unread ? 600 : 500 }}>
            {unread && <span className="sr-only">Unread: </span>}{title}
          </h3>
          {content.summary && <p className="notif-preview">{content.summary}</p>}
          <div className="notif-details" id={detailsId} hidden={!open}>
            <Details blocks={content.blocks} />
          </div>
          {note && <p className="notif-delivery">{note}</p>}
          <div className="notif-actions">
            <button type="button" className="btn btn-ghost btn-sm notif-toggle" aria-expanded={open} aria-controls={detailsId} onClick={toggle}>
              <ChevronDown size={14} aria-hidden="true" className="notif-chevron" />{open ? "Hide details" : "Show details"}
            </button>
            {unread && (
              <button type="button" className="btn btn-outline btn-sm" disabled={pending} onClick={markRead}>
                {pending ? "Marking…" : "Mark as read"}
              </button>
            )}
          </div>
        </div>
      </div>
    </li>
  );
}
/** Presentational notifications list: every state, no data fetching. */
export default function NotificationsView({ state, onMarkRead, onLoadMore, onRetry, timeZone }: Props) {
  const { phase, items, hasMore, loadingMore, pending, notice } = state;

  if (phase === "loading") {
    return (
      <div className="notif-center" data-testid="notifications-loading" aria-busy="true">
        <p className="loading-inline" role="status"><span className="spinner" aria-hidden="true" />Loading notifications…</p>
        <ul className="notif-list" aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <li key={i} className="notif-item notif-skeleton">
              <div className="notif-main"><span className="notif-icon skel" /><div className="notif-body"><div className="skel" style={{ width: "38%", height: 10, marginBottom: 8 }} /><div className="skel" style={{ width: "70%", height: 13, marginBottom: 8 }} /><div className="skel" style={{ width: "90%", height: 10 }} /></div></div>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  if (phase === "error") {
    return (
      <div className="card notif-state" data-testid="notifications-error">
        <span className="notif-state-icon is-error" aria-hidden="true"><Bell size={20} /></span>
        <h3>Notifications could not be loaded</h3>
        <div className="alert alert-error" role="status">{notice?.text || "Could not load notifications."}</div>
        <button className="btn btn-outline btn-sm" onClick={onRetry}>Try again</button>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="card notif-state" data-testid="notifications-empty">
        <span className="notif-state-icon" aria-hidden="true"><Bell size={20} /></span>
        <h3>No notifications</h3>
        <p>Updates about your appointments and reminders will appear here.</p>
      </div>
    );
  }

  const unreadCount = items.filter(isUnread).length;
  return (
    <div className="notif-center" data-testid="notifications-list">
      {notice && <div className={`alert ${notice.type === "success" ? "alert-success" : "alert-error"}`} role="status">{notice.text}</div>}
      <div className="notif-toolbar">
        <p className="list-meta" aria-live="polite">{unreadCount === 0 ? "All shown notifications are read." : `${unreadCount} unread shown. Open a notification or use Mark as read.`}</p>
        {unreadCount > 0 && <span className="badge badge-info">{unreadCount} new</span>}
      </div>
      <ul className="notif-list" aria-label="Notifications">
        {items.map((n) => <Item key={n.id} n={n} pending={pending.includes(n.id)} onMarkRead={onMarkRead} timeZone={timeZone} />)}
      </ul>
      {hasMore && (
        <div className="notif-more">
          <button className="btn btn-outline btn-sm" onClick={onLoadMore} disabled={loadingMore} aria-busy={loadingMore || undefined}>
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
