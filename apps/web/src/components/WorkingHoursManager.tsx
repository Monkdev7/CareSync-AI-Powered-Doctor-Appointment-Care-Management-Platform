import { useEffect, useRef, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { api } from "../api";
import WorkingHoursEditor from "./WorkingHoursEditor";
import {
  emptySchedule,
  loadWorkingHours,
  saveWorkingHours,
  schedulesDiffer,
  validateSchedule,
  type DayId,
  type DaySchedule,
} from "./workingHours.logic";

interface DoctorRow {
  id: string;
  consultationDurationMin: number;
  user: { firstName: string; lastName: string };
}

interface Props {
  doctors: DoctorRow[];
  /** Doctor to open first (for example the one just created). */
  initialDoctorId?: string;
  /** Called after anything was saved, so the doctor list can refresh. */
  onSaved?: () => void;
}

type Notice = { type: "success" | "error"; text: string };

/** Admin: pick a doctor, review and edit the weekly schedule and consultation length, save. */
export default function WorkingHoursManager({ doctors, initialDoctorId, onSaved }: Props) {
  const { token } = useAuth();
  const [doctorId, setDoctorId] = useState(initialDoctorId ?? "");
  const [phase, setPhase] = useState<"idle" | "loading" | "loaded" | "error">("idle");
  const [days, setDays] = useState<DaySchedule[]>(emptySchedule());
  const [baseline, setBaseline] = useState<DaySchedule[]>(emptySchedule());
  const [duration, setDuration] = useState<number | "">(30);
  const [baselineDuration, setBaselineDuration] = useState(30);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const requestId = useRef(0);

  const doctor = doctors.find((d) => d.id === doctorId);

  const load = async (id: string) => {
    const mine = ++requestId.current;
    setPhase("loading");
    setNotice(null);
    const result = await loadWorkingHours(api, token, id);
    if (mine !== requestId.current) return; // a newer selection superseded this one
    const length = doctors.find((d) => d.id === id)?.consultationDurationMin ?? 30;
    setDuration(length);
    setBaselineDuration(length);
    if (!result.ok) {
      setPhase("error");
      setNotice({ type: "error", text: result.message });
      return;
    }
    setDays(result.days);
    // A doctor with no saved schedule starts from the suggested weekdays, shown as unsaved
    setBaseline(result.isNew ? emptySchedule() : result.days);
    setPhase("loaded");
    if (result.isNew) setNotice({ type: "error", text: "This doctor has no working hours yet, so no slots can be booked. Review the suggested weekdays and save." });
  };

  useEffect(() => {
    if (doctorId) void load(doctorId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doctorId]);

  const hoursChanged = schedulesDiffer(days, baseline);
  const durationChanged = duration !== baselineDuration;
  const dirty = phase === "loaded" && (hoursChanged || durationChanged);
  const check = validateSchedule(days, duration);

  const selectDoctor = (id: string) => {
    if (dirty && !window.confirm("Discard your unsaved working-hours changes?")) return;
    setDoctorId(id);
    if (!id) { requestId.current++; setPhase("idle"); setNotice(null); }
  };

  const onDayChange = (day: DayId, patch: Partial<Pick<DaySchedule, "enabled" | "start" | "end">>) => {
    setNotice(null);
    setDays((prev) => prev.map((d) => (d.day === day ? { ...d, ...patch } : d)));
  };

  const save = async () => {
    if (!doctorId || !check.valid || typeof duration !== "number") return;
    setSaving(true);
    setNotice(null);
    const result = await saveWorkingHours(api, token, doctorId, days, duration, { hours: hoursChanged, duration: durationChanged });
    setSaving(false);
    if (result.ok) {
      if (result.hoursSaved) setBaseline(days);
      if (result.durationSaved) setBaselineDuration(duration);
      setNotice({ type: "success", text: "Working hours saved." });
      onSaved?.();
      return;
    }
    if (result.hoursSaved) {
      setBaseline(days);
      onSaved?.();
    }
    setNotice({
      type: "error",
      text: result.stage === "duration" ? `Working hours were saved, but the consultation length was not: ${result.message}` : result.message,
    });
  };

  return (
    <div className="card" style={{ maxWidth: 640 }}>
      <h2 className="card-title">Working Hours</h2>
      <div className="card-subtitle">Set the weekly schedule and consultation length. Patients can book only inside these hours; existing appointments are not moved.</div>

      <div className="form-group">
        <label className="form-label" htmlFor="wh-doctor">Doctor</label>
        <select id="wh-doctor" value={doctorId} onChange={(e) => selectDoctor(e.target.value)}>
          <option value="">Select doctor...</option>
          {doctors.map((d) => <option key={d.id} value={d.id}>Dr. {d.user.firstName} {d.user.lastName}</option>)}
        </select>
      </div>

      {notice && <div className={`alert ${notice.type === "success" ? "alert-success" : "alert-error"}`} role="status">{notice.text}</div>}

      {phase === "loading" && <p className="loading-inline" role="status"><span className="spinner" aria-hidden="true" />Loading working hours…</p>}

      {phase === "error" && doctorId && <button className="btn btn-outline btn-sm" onClick={() => void load(doctorId)}>Try again</button>}

      {phase === "loaded" && doctor && (
        <>
          <WorkingHoursEditor
            days={days}
            dayErrors={check.dayErrors}
            warnings={check.warnings}
            durationMin={duration}
            durationError={check.durationError}
            dirty={dirty}
            disabled={saving}
            onDayChange={onDayChange}
            onDurationChange={(v) => { setNotice(null); setDuration(v); }}
          />
          <div className="form-actions">
            <button className="btn btn-primary" onClick={() => void save()} disabled={!dirty || !check.valid || saving}>{saving ? "Saving…" : "Save working hours"}</button>
          </div>
        </>
      )}
    </div>
  );
}
