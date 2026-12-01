import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { api } from "../api";
import { UnreadBadgeView } from "./NotificationsView";
import { loadUnreadCount, unreadEvents } from "./notifications.logic";

/**
 * Unread notification count for the header bell (place it inside a
 * position: relative element). It re-fetches on mount, whenever
 * unreadEvents.emit() is called (after mark-as-read, opening Notifications,
 * patient actions that create notifications), and when the tab becomes visible
 * again. There is no timer polling. A failed fetch keeps the last known count.
 */
export default function UnreadBadge() {
  const { token } = useAuth();
  const [count, setCount] = useState(0);
  const requestId = useRef(0);

  const refresh = useCallback(async () => {
    if (!token) return;
    const mine = ++requestId.current;
    const result = await loadUnreadCount(api, token);
    if (mine === requestId.current && result.ok) setCount(result.count);
  }, [token]);

  useEffect(() => {
    void refresh();
    const unsubscribe = unreadEvents.subscribe(() => void refresh());
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  return <UnreadBadgeView count={count} />;
}
