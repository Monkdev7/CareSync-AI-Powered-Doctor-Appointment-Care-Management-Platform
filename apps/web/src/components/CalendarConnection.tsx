import { useCallback, useEffect, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { api } from "../api";
import CalendarConnectionView, { type CalendarConnectionViewState } from "./CalendarConnectionView";
import { connectFlow, disconnectFlow, fetchStatus, noticeFromSearch } from "./calendarConnection.logic";

/**
 * Google Calendar connection card for the patient and doctor dashboards.
 * Loads the status on mount, starts the OAuth redirect, and disconnects after
 * confirmation. Errors are shown inside the card and never throw into the page.
 */
export default function CalendarConnection() {
  const { token } = useAuth();
  const [state, setState] = useState<CalendarConnectionViewState>({ phase: "loading", status: null, busy: null, notice: null });

  const load = useCallback(async () => {
    setState((s) => ({ ...s, phase: "loading" }));
    const result = await fetchStatus(api, token);
    setState((s) =>
      result.ok
        ? { ...s, phase: "loaded", status: result.status }
        : { ...s, phase: "error", status: null, notice: { type: "error", text: result.message } }
    );
  }, [token]);

  useEffect(() => {
    // Result of an OAuth round trip (?calendar=connected|denied|error), then drop it from the URL
    const notice = noticeFromSearch(window.location.search);
    if (notice) {
      setState((s) => ({ ...s, notice }));
      const url = new URL(window.location.href);
      url.searchParams.delete("calendar");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    void load();
  }, [load]);

  const connect = async () => {
    setState((s) => ({ ...s, busy: "connecting", notice: null }));
    const result = await connectFlow(api, token, (url) => window.location.assign(url));
    if (!result.ok) setState((s) => ({ ...s, busy: null, notice: { type: "error", text: result.message } }));
    // On success the browser is navigating to Google; leave the button disabled.
  };

  const disconnect = async () => {
    setState((s) => ({ ...s, busy: "disconnecting", notice: null }));
    const result = await disconnectFlow(api, token, (message) => window.confirm(message));
    if (result.ok) {
      setState((s) => ({ ...s, busy: null, status: result.status ?? s.status, notice: { type: "success", text: "Google Calendar disconnected." } }));
      if (!result.status) void load();
    } else {
      setState((s) => ({ ...s, busy: null, notice: result.cancelled ? null : { type: "error", text: result.message } }));
    }
  };

  return <CalendarConnectionView state={state} onConnect={connect} onDisconnect={disconnect} onRetry={load} />;
}
