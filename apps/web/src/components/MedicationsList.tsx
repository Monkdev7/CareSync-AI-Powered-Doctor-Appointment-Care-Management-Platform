import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { api } from "../api";
import MedicationsView, { type MedicationsViewState } from "./MedicationsView";
import { loadMedications } from "./medications.logic";

/** Patient medications page: loads GET /api/medications on mount, with retry. Read-only. */
export default function MedicationsList() {
  const { token } = useAuth();
  const [state, setState] = useState<MedicationsViewState>({ phase: "loading", list: null, error: null });
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const mine = ++requestId.current;
    setState((s) => ({ ...s, phase: "loading", error: null }));
    const result = await loadMedications(api, token);
    if (mine !== requestId.current) return; // a newer load superseded this one
    setState(result.ok ? { phase: "loaded", list: result.list, error: null } : { phase: "error", list: null, error: result.message });
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  return <MedicationsView state={state} onRetry={() => void load()} />;
}
