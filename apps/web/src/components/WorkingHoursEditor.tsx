import { DAYS, MIN_DURATION, MAX_DURATION, type DayId, type DaySchedule } from "./workingHours.logic";

interface Props {
  days: DaySchedule[];
  dayErrors: Partial<Record<DayId, string>>;
  warnings?: string[];
  /** Show the consultation length field (existing doctors; the create form has its own). */
  durationMin?: number | "";
  durationError?: string | null;
  /** Unsaved-changes indicator; omit to hide it (create form). */
  dirty?: boolean;
  disabled?: boolean;
  onDayChange: (day: DayId, patch: Partial<Pick<DaySchedule, "enabled" | "start" | "end">>) => void;
  onDurationChange?: (value: number | "") => void;
}

/** Presentational weekly schedule editor: one row per day, no data fetching. */
export default function WorkingHoursEditor({ days, dayErrors, warnings = [], durationMin, durationError, dirty, disabled, onDayChange, onDurationChange }: Props) {
  return (
    <div data-testid="working-hours-editor">
      <div className="flex-between" style={{ marginBottom: 8 }}>
        <div className="form-label" style={{ marginBottom: 0 }}>Weekly working hours <span className="text-muted text-sm">(clinic local time)</span></div>
        {dirty === true && <span className="badge badge-pending">Unsaved changes</span>}
        {dirty === false && <span className="badge badge-confirmed">Saved</span>}
      </div>

      {durationMin !== undefined && onDurationChange && (
        <div className="form-group" style={{ maxWidth: 220 }}>
          <label className="form-label" htmlFor="wh-duration">Consultation length (min)</label>
          <input
            id="wh-duration"
            type="number"
            min={MIN_DURATION}
            max={MAX_DURATION}
            value={durationMin}
            disabled={disabled}
            aria-invalid={durationError ? true : undefined}
            aria-describedby={durationError ? "wh-duration-error" : undefined}
            onChange={(e) => onDurationChange(e.target.value === "" ? "" : Number(e.target.value))}
          />
          {durationError && <div className="form-error" id="wh-duration-error" role="alert">{durationError}</div>}
        </div>
      )}

      {DAYS.map(({ id, label }) => {
        const d = days.find((x) => x.day === id)!;
        const error = dayErrors[id];
        return (
          <div key={id} className="wh-day" data-day={id}>
              <label className="wh-day-label">
                <input type="checkbox" checked={d.enabled} disabled={disabled} onChange={(e) => onDayChange(id, { enabled: e.target.checked })} />
                {label}
              </label>
              {d.enabled ? (
                <>
                  <input type="time" aria-label={`${label} start time`} value={d.start} disabled={disabled} aria-invalid={error ? true : undefined} onChange={(e) => onDayChange(id, { start: e.target.value })} />
                  <span className="text-muted text-sm">to</span>
                  <input type="time" aria-label={`${label} end time`} value={d.end} disabled={disabled} aria-invalid={error ? true : undefined} onChange={(e) => onDayChange(id, { end: e.target.value })} />
                </>
              ) : (
                <span className="text-muted text-sm">Unavailable</span>
              )}
            {error && <div className="form-error wh-day-error" role="alert">{error}</div>}
          </div>
        );
      })}

      {warnings.map((w) => <div key={w} className="alert alert-error" style={{ marginTop: 10, marginBottom: 0 }} role="status">{w}</div>)}
    </div>
  );
}
