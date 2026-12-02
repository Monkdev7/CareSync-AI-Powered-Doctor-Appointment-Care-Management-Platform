import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { api } from "../api";
import LeaveHistoryView, { type LeaveHistoryViewState } from "./LeaveHistoryView";
import { createLatestOnly, loadLeaves } from "./leaveHistory.logic";
import { todayString } from "./appointmentActions.logic";

interface Props {
  /** Selected doctor profile id ("" when none). */
  doctorId: string;
  doctorName: string | null;
  /** Bump to reload (for example after leave was created). */
  refreshKey: number;
}

/** Leave history for the selected doctor. Reloads when the doctor or refreshKey changes. */
export default function LeaveHistory({ doctorId, doctorName, refreshKey }: Props) {
  const { token } = useAuth();
  const [state, setState] = useState<Omit<LeaveHistoryViewState, "doctorName" | "today">>({ phase: "idle", leaves: [], error: null });
  const latest = useRef(createLatestOnly());

  const load = useCallback(() => {
    if (!doctorId) {
      latest.current.cancel();
      setState({ phase: "idle", leaves: [], error: null });
      return;
    }
    setState({ phase: "loading", leaves: [], error: null });
    void latest.current.run(
      () => loadLeaves(api, token, doctorId),
      (r) => setState(r.ok ? { phase: "loaded", leaves: r.leaves, error: null } : { phase: "error", leaves: [], error: r.message })
    );
  }, [doctorId, token]);

  useEffect(() => { load(); }, [load, refreshKey]);

  return <LeaveHistoryView state={{ ...state, doctorName: doctorId ? doctorName : null, today: todayString() }} onRetry={load} />;
}
