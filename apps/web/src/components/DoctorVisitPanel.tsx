import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { api } from "../api";
import { createSubmitGuard } from "./appointmentActions.logic";
import DoctorVisitView, { type DoctorVisitViewState } from "./DoctorVisitView";
import {
  addRow,
  appendPrescription,
  emptyNoteForm,
  emptyRxForm,
  loadVisitNote,
  removeRow,
  savePrescription,
  saveVisitNote,
  updateRow,
  validateRx,
} from "./visitWorkflow.logic";

interface Props {
  appointment: { id: string; status: string };
  /** Called after the visit note is saved (the appointment is now COMPLETED). */
  onCompleted: () => void;
}

/**
 * Doctor's visit panel for one appointment: loads the existing note with its
 * prescriptions, saves the note (which completes the appointment), and saves
 * multi-medication prescriptions. Each save is guarded against repeated clicks.
 */
export default function DoctorVisitPanel({ appointment, onCompleted }: Props) {
  const { token } = useAuth();
  const [state, setState] = useState<DoctorVisitViewState>({
    phase: "loading", loadError: null, appointmentStatus: appointment.status, note: null,
    noteForm: emptyNoteForm(), noteErrors: {}, savingNote: false,
    rxForm: emptyRxForm(), rxValidation: null, savingRx: false, notice: null,
  });
  const noteGuard = useRef(createSubmitGuard());
  const rxGuard = useRef(createSubmitGuard());
  const requestId = useRef(0);

  const load = useCallback(async (keepNotice = false) => {
    const mine = ++requestId.current;
    setState((s) => ({ ...s, phase: "loading", loadError: null, notice: keepNotice ? s.notice : null }));
    const result = await loadVisitNote(api, token, appointment.id);
    if (mine !== requestId.current) return;
    setState((s) => (result.ok ? { ...s, phase: "loaded", note: result.note } : { ...s, phase: "error", loadError: result.message }));
  }, [token, appointment.id]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setState((s) => ({ ...s, appointmentStatus: appointment.status })); }, [appointment.status]);

  const saveNote = () =>
    void noteGuard.current.run(async () => {
      setState((s) => ({ ...s, savingNote: true, notice: null }));
      const form = state.noteForm;
      const result = await saveVisitNote(api, token, appointment.id, form);
      if (result.ok) {
        setState((s) => ({ ...s, savingNote: false, note: result.note, noteForm: emptyNoteForm(), noteErrors: {}, notice: { type: "success", text: "Visit note saved. The appointment is now completed." } }));
        onCompleted();
        return;
      }
      setState((s) => ({ ...s, savingNote: false, noteErrors: result.errors ?? {}, notice: { type: "error", text: result.message } }));
      if (result.code === "DUPLICATE") await load(true); // another save won: show the stored note
    });

  const saveRx = () =>
    void rxGuard.current.run(async () => {
      const form = state.rxForm;
      const validation = validateRx(form);
      if (!validation.valid) {
        setState((s) => ({ ...s, rxValidation: validation, notice: { type: "error", text: "Fix the highlighted medication fields." } }));
        return;
      }
      setState((s) => ({ ...s, savingRx: true, notice: null }));
      const result = await savePrescription(api, token, appointment.id, form);
      if (result.ok) {
        const count = result.prescription.medications.length;
        setState((s) => ({
          ...s,
          savingRx: false,
          note: s.note ? appendPrescription(s.note, result.prescription) : s.note,
          rxForm: emptyRxForm(),
          rxValidation: null,
          notice: { type: "success", text: `Prescription saved with ${count} medication${count === 1 ? "" : "s"}.` },
        }));
        return;
      }
      setState((s) => ({ ...s, savingRx: false, rxValidation: result.validation ?? s.rxValidation, notice: { type: "error", text: result.message } }));
    });

  return (
    <DoctorVisitView
      state={state}
      handlers={{
        onNoteChange: (patch) => setState((s) => ({ ...s, noteForm: { ...s.noteForm, ...patch } })),
        onSaveNote: saveNote,
        onRxInstructionsChange: (value) => setState((s) => ({ ...s, rxForm: { ...s.rxForm, instructions: value } })),
        onRowChange: (key, patch) => setState((s) => {
          const rxForm = updateRow(s.rxForm, key, patch);
          return { ...s, rxForm, rxValidation: s.rxValidation ? validateRx(rxForm) : null };
        }),
        onAddRow: () => setState((s) => ({ ...s, rxForm: addRow(s.rxForm) })),
        onRemoveRow: (key) => setState((s) => {
          const rxForm = removeRow(s.rxForm, key);
          return { ...s, rxForm, rxValidation: s.rxValidation ? validateRx(rxForm) : null };
        }),
        onSaveRx: saveRx,
        onRetry: () => void load(),
      }}
    />
  );
}
