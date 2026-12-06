import React, { useCallback, useEffect, useRef, useState } from "react";
import BookingView, { type BookingStep, type SlotsPhase } from "./BookingView";
import { createSubmitGuard, loadAvailableSlots, todayString, type ActionsApi, type Slot } from "./appointmentActions.logic";
import { DOCTOR_UNAVAILABLE_MESSAGE, confirmFlow, createLatestGate, holdFlow, remainingSeconds, tomorrowString } from "./bookingFlow.logic";
import type { DoctorLike } from "./doctorProfile.logic";

interface Props {
  doctor: DoctorLike;
  token: string | null;
  api: ActionsApi;
  onBack: () => void;
  /** Called once when an appointment has been confirmed (refresh the appointment list). */
  onBooked: () => void;
  onViewAppointments: () => void;
}

/**
 * Owns the booking state: date, slots, the 5-minute hold, its countdown and the confirm call.
 * API calls go through holdFlow / confirmFlow (same endpoints and bodies as before). Each
 * action is wrapped in a submit guard so double clicks send a single request.
 */
export default function BookingFlow({ doctor, token, api, onBack, onBooked, onViewAppointments }: Props) {
  const [date, setDate] = useState(() => tomorrowString());
  const [slots, setSlots] = useState<Slot[]>([]);
  const [slotsPhase, setSlotsPhase] = useState<SlotsPhase>("loading");
  const [slotsError, setSlotsError] = useState("");
  const [selectedSlot, setSelectedSlot] = useState<Slot | null>(null);
  const [step, setStep] = useState<BookingStep>("select");
  const [holdId, setHoldId] = useState<string | null>(null);
  const [expiresAtMs, setExpiresAtMs] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [symptoms, setSymptoms] = useState("");
  // The doctor list reports user.isActive; the availability endpoint does not check it but the hold endpoint does.
  const [doctorUnavailable, setDoctorUnavailable] = useState(() => doctor.user?.isActive === false);
  const [error, setError] = useState(() => (doctor.user?.isActive === false ? DOCTOR_UNAVAILABLE_MESSAGE : ""));
  const holdGuard = useRef(createSubmitGuard());
  const confirmGuard = useRef(createSubmitGuard());
  const slotsRequest = useRef(createLatestGate());
  const mounted = useRef(true);
  // Set true on every mount: React.StrictMode runs mount, cleanup, mount in development, so a
  // cleanup-only effect would leave the flag false and discard every response.
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadSlots = useCallback(async (d: string) => {
    const req = slotsRequest.current.next();
    setSlotsPhase("loading");
    setSlotsError("");
    const r = await loadAvailableSlots(api, token, doctor.id, d, todayString());
    if (!mounted.current || !slotsRequest.current.isLatest(req)) return; // a newer date was chosen
    if (r.ok) { setSlots(r.slots); setSlotsPhase("loaded"); }
    else { setSlots([]); setSlotsError(r.message); setSlotsPhase("error"); }
  }, [api, token, doctor.id]);

  useEffect(() => { if (!doctorUnavailable) void loadSlots(date); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Countdown: tick once a second while a time is reserved.
  const reserved = step === "held" || step === "confirming";
  useEffect(() => {
    if (!reserved) return;
    setNowMs(Date.now());
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [reserved]);

  const secondsLeft = reserved ? remainingSeconds(expiresAtMs, nowMs) : 0;

  // When the countdown ends before the patient confirms, drop the hold and offer fresh times.
  useEffect(() => {
    if (step === "held" && secondsLeft <= 0) {
      setHoldId(null);
      setSelectedSlot(null);
      setStep("select");
      setError("Your reservation expired. Please choose a time again.");
      void loadSlots(date);
    }
  }, [step, secondsLeft]); // eslint-disable-line react-hooks/exhaustive-deps

  const changeDate = (d: string) => {
    if (step !== "select") return;
    setDate(d);
    setSelectedSlot(null);
    setError("");
    void loadSlots(d);
  };

  const selectSlot = async (slot: Slot) => {
    if (step !== "select") return;
    await holdGuard.current.run(async () => {
      setError("");
      setSelectedSlot(slot);
      setStep("holding");
      const r = await holdFlow(api, token, doctor.id, date, slot);
      if (!mounted.current) return;
      if (r.ok) {
        setHoldId(r.holdId);
        setExpiresAtMs(r.expiresAtMs);
        setNowMs(Date.now());
        setStep("held");
      } else {
        setSelectedSlot(null);
        setStep("select");
        setError(r.message);
        if (r.doctorUnavailable) { slotsRequest.current.next(); setSlots([]); setDoctorUnavailable(true); }
        else if (r.reloadSlots) void loadSlots(date);
      }
    });
  };

  const confirm = async () => {
    if (step !== "held" || !holdId) return;
    await confirmGuard.current.run(async () => {
      setError("");
      setStep("confirming");
      const r = await confirmFlow(api, token, holdId, symptoms);
      if (!mounted.current) return;
      if (r.ok) {
        setHoldId(null);
        setStep("success");
        onBooked();
      } else if (r.holdLost) {
        setHoldId(null);
        setSelectedSlot(null);
        setStep("select");
        setError(r.message);
        void loadSlots(date);
      } else {
        // The hold may still be valid: keep the typed details so the patient can try again.
        setStep("held");
        setError(r.message);
      }
    });
  };

  return (
    <BookingView
      doctor={doctor}
      step={step}
      date={date}
      minDate={todayString()}
      slotsPhase={slotsPhase}
      slots={slots}
      slotsError={slotsError}
      selectedSlot={selectedSlot}
      secondsLeft={secondsLeft}
      symptoms={symptoms}
      error={error}
      doctorUnavailable={doctorUnavailable}
      onBack={onBack}
      onDateChange={changeDate}
      onSelectSlot={(s) => void selectSlot(s)}
      onRetrySlots={() => void loadSlots(date)}
      onSymptomsChange={setSymptoms}
      onConfirm={() => void confirm()}
      onViewAppointments={onViewAppointments}
    />
  );
}
