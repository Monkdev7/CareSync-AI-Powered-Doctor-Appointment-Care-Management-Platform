import { useRef, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { api } from "../api";
import AppointmentActionsView, { type ActionsViewState } from "./AppointmentActionsView";
import {
  actionAvailability,
  cancelFlow,
  createSubmitGuard,
  dateOf,
  doctorIdOf,
  formatWhen,
  guardedCancel,
  loadAvailableSlots,
  rescheduleFlow,
  todayString,
  type Slot,
} from "./appointmentActions.logic";

interface Props {
  /** The appointment as returned by GET /api/appointments/:id. */
  appointment: any;
  /** Reload the appointment list, notifications and this appointment's details. */
  onChanged: (appointmentId: string) => Promise<void> | void;
}

type Notice = ActionsViewState["notice"];

/**
 * Cancel / reschedule card for one patient appointment. All requests go through
 * the existing endpoints (see appointmentActions.logic.ts); the card never claims
 * success unless the server confirmed it.
 */
export default function AppointmentActions({ appointment, onChanged }: Props) {
  const { token } = useAuth();
  const today = todayString();
  const availability = actionAvailability(appointment, today);
  const currentDate = dateOf(appointment);
  const doctorName = `Dr. ${appointment.doctorProfile?.user?.firstName ?? ""} ${appointment.doctorProfile?.user?.lastName ?? ""}`.trim();

  const [mode, setMode] = useState<ActionsViewState["mode"]>("idle");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [date, setDate] = useState(currentDate >= today ? currentDate : today);
  const [slots, setSlots] = useState<ActionsViewState["slots"]>({ phase: "idle", items: [] });
  const [selected, setSelected] = useState<Slot | null>(null);
  const [step, setStep] = useState<"pick" | "confirm">("pick");
  const guard = useRef(createSubmitGuard());
  const slotRequest = useRef(0);

  const fetchSlots = async (forDate: string) => {
    const doctorId = doctorIdOf(appointment);
    if (!doctorId) return;
    const mine = ++slotRequest.current;
    setSlots({ phase: "loading", items: [] });
    const result = await loadAvailableSlots(api, token, doctorId, forDate, today);
    if (mine !== slotRequest.current) return; // a newer date was chosen meanwhile
    setSlots(result.ok ? { phase: "loaded", items: result.slots } : { phase: "error", items: [] });
    if (!result.ok) setNotice({ type: "error", text: result.message });
  };

  const close = () => {
    slotRequest.current++;
    setMode("idle");
    setStep("pick");
    setSelected(null);
    setCancelReason("");
  };

  const refresh = async () => {
    try {
      await onChanged(appointment.id);
    } catch {
      // The list can be reloaded manually; the result of the action is already shown.
    }
  };

  const confirmCancel = () =>
    guard.current.run(async () => {
      setBusy(true);
      setNotice(null);
      const result = await guardedCancel(api, token, appointment, cancelReason, () => onChanged(appointment.id), today);
      setBusy(false);
      if (result.ok) {
        close();
        setNotice({ type: "success", text: "Appointment cancelled." });
      } else {
        setNotice({ type: "error", text: result.message });
      }
    });

  const confirmReschedule = () =>
    guard.current.run(async () => {
      if (!selected) return;
      setBusy(true);
      setNotice(null);
      const result = await rescheduleFlow(api, token, appointment, { date, startTime: selected.startTime, endTime: selected.endTime }, () => onChanged(appointment.id));
      setBusy(false);
      if (result.ok) {
        const when = formatWhen(date, selected.startTime, selected.endTime);
        close();
        setNotice({ type: "success", text: `Appointment rescheduled to ${when}.` });
        return;
      }
      setNotice({ type: "error", text: result.message });
      if (result.refreshAppointment) {
        close();
        await refresh();
      } else if (result.reloadSlots) {
        setSelected(null);
        setStep("pick");
        await fetchSlots(date);
        setNotice({ type: "error", text: result.message });
      }
    });

  const state: ActionsViewState = {
    mode,
    availability,
    current: { date: currentDate, start: appointment.slotStartTime, end: appointment.slotEndTime, doctor: doctorName },
    today,
    busy,
    notice,
    cancelReason,
    date,
    slots,
    selected,
    step,
  };

  return (
    <AppointmentActionsView
      state={state}
      handlers={{
        onOpenCancel: () => { if (availability.cancel) return; setNotice(null); setMode("cancel"); },
        onOpenReschedule: () => {
          if (availability.reschedule) return;
          setNotice(null);
          setMode("reschedule");
          setStep("pick");
          setSelected(null);
          void fetchSlots(date);
        },
        onClose: close,
        onReasonChange: setCancelReason,
        onConfirmCancel: () => void confirmCancel(),
        onDateChange: (d) => { setNotice(null); setDate(d); setSelected(null); void fetchSlots(d); },
        onRetrySlots: () => { setNotice(null); void fetchSlots(date); },
        onSelectSlot: (s) => { setNotice(null); setSelected(s); },
        onReview: () => { if (selected) setStep("confirm"); },
        onBack: () => setStep("pick"),
        onConfirmReschedule: () => void confirmReschedule(),
      }}
    />
  );
}
