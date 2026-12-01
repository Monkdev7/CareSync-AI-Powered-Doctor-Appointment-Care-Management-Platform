import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { api } from "../api";
import NotificationsView, { type NotificationsViewState } from "./NotificationsView";
import { createKeyedGuard, loadPage, markRead, mergePage, replaceItem, unreadEvents } from "./notifications.logic";

/**
 * Notifications list for the signed-in user (patient or doctor). Loads the
 * latest page whenever it is mounted (that is, whenever Notifications is
 * opened), pages with "Load more", and marks items read one at a time.
 * The header badge is told to refresh after every successful change.
 */
export default function NotificationsPanel() {
  const { token } = useAuth();
  const [state, setState] = useState<NotificationsViewState>({ phase: "loading", items: [], hasMore: false, loadingMore: false, pending: [], notice: null });
  const offset = useRef(0);
  const requestId = useRef(0);
  const markGuard = useRef(createKeyedGuard());
  const moreGuard = useRef(createKeyedGuard());

  const loadFirst = useCallback(async () => {
    const mine = ++requestId.current;
    setState((s) => ({ ...s, phase: "loading", notice: null }));
    const page = await loadPage(api, token, 0);
    if (mine !== requestId.current) return;
    if (!page.ok) {
      setState((s) => ({ ...s, phase: "error", items: [], hasMore: false, notice: { type: "error", text: page.message } }));
      return;
    }
    offset.current = page.received;
    setState({ phase: "loaded", items: mergePage([], page.items), hasMore: page.hasMore, loadingMore: false, pending: [], notice: null });
  }, [token]);

  useEffect(() => {
    void loadFirst();
    unreadEvents.emit(); // opening Notifications refreshes the header count too
  }, [loadFirst]);

  const loadMore = () =>
    void moreGuard.current.run("more", async () => {
      const mine = requestId.current;
      setState((s) => ({ ...s, loadingMore: true, notice: null }));
      const page = await loadPage(api, token, offset.current);
      if (mine !== requestId.current) return; // a reload happened meanwhile
      if (!page.ok) {
        setState((s) => ({ ...s, loadingMore: false, notice: { type: "error", text: page.message } }));
        return;
      }
      offset.current += page.received;
      setState((s) => ({ ...s, loadingMore: false, hasMore: page.hasMore, items: mergePage(s.items, page.items) }));
    });

  const onMarkRead = (id: string) =>
    void markGuard.current.run(id, async () => {
      setState((s) => ({ ...s, pending: [...s.pending, id], notice: null }));
      const result = await markRead(api, token, id);
      setState((s) => ({
        ...s,
        pending: s.pending.filter((p) => p !== id),
        items: result.ok ? replaceItem(s.items, result.notification) : s.items,
        notice: result.ok ? null : { type: "error", text: result.message },
      }));
      if (result.ok) unreadEvents.emit();
    });

  return <NotificationsView state={state} onMarkRead={onMarkRead} onLoadMore={loadMore} onRetry={() => void loadFirst()} />;
}
