/**
 * Doctor visit workflow: visit-note form, multi-medication prescription form,
 * validation, request building and API flows (no React, no browser globals).
 *
 * Backend contracts (apps/api/src/visits):
 * - GET  /api/appointments/:id/visit-note    -> { data: VisitNote & { prescriptions: [...medications] } }, 404 when none
 * - POST /api/appointments/:id/visit-note    { doctorNotes (1-5000), diagnosis? (<=1000), followUpDate? YYYY-MM-DD }
 *                                            -> 201; also marks the appointment COMPLETED. 409 DUPLICATE / APPOINTMENT_CANCELLED
 * - POST /api/appointments/:id/prescription  { instructions? (<=2000), medications: [1..] of
 *                                              { name (1-200), dosage (1-100), frequency, duration (1-100),
 *                                                instructions? (<=500), startDate, endDate } }
 *                                            -> 201 { data: prescription with medications }. 400 NO_VISIT_NOTE
 */

export const FREQUENCIES = [
  { value: "ONCE_DAILY", label: "Once daily" },
  { value: "TWICE_DAILY", label: "Twice daily" },
  { value: "THREE_TIMES_DAILY", label: "Three times daily" },
  { value: "EVERY_8_HOURS", label: "Every 8 hours" },
  { value: "EVERY_12_HOURS", label: "Every 12 hours" },
] as const;
export type Frequency = (typeof FREQUENCIES)[number]["value"];
const FREQUENCY_VALUES = FREQUENCIES.map((f) => f.value) as string[];
export const frequencyLabel = (v: string) => FREQUENCIES.find((f) => f.value === v)?.label ?? v;

export const LIMITS = { doctorNotes: 5000, diagnosis: 1000, rxInstructions: 2000, name: 200, dosage: 100, duration: 100, medInstructions: 500 } as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (s: string) => DATE_RE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

export interface ApiResult {
  data: any;
  error: { code?: string; message?: string; details?: Array<{ field?: string; message?: string }> } | null;
}
export interface VisitApi {
  get(url: string, token?: string | null): Promise<ApiResult>;
  post(url: string, body: any, token?: string | null): Promise<ApiResult>;
}

const NETWORK_ERROR = "Could not reach the server. Please try again.";
function messageOf(res: ApiResult, fallback: string): string {
  const details = res.error?.details;
  if (Array.isArray(details) && details.length) {
    const joined = details.map((d) => d?.message).filter((m): m is string => typeof m === "string" && m.trim() !== "").join(". ");
    if (joined) return joined;
  }
  const m = res.error?.message;
  return typeof m === "string" && m.trim() ? m : fallback;
}

// ─── Visit note ──────────────────────────────────────────────────────────────

export interface NoteForm {
  doctorNotes: string;
  diagnosis: string;
  followUpDate: string;
}
export const emptyNoteForm = (): NoteForm => ({ doctorNotes: "", diagnosis: "", followUpDate: "" });

export type NoteErrors = Partial<Record<keyof NoteForm, string>>;

export function validateNote(form: NoteForm): NoteErrors {
  const e: NoteErrors = {};
  if (!form.doctorNotes.trim()) e.doctorNotes = "Assessment / notes are required.";
  else if (form.doctorNotes.length > LIMITS.doctorNotes) e.doctorNotes = `Notes must be ${LIMITS.doctorNotes} characters or fewer.`;
  if (form.diagnosis.length > LIMITS.diagnosis) e.diagnosis = `Diagnosis must be ${LIMITS.diagnosis} characters or fewer.`;
  if (form.followUpDate && !isDate(form.followUpDate)) e.followUpDate = "Enter a valid follow-up date.";
  return e;
}

/** The POST body: optional fields are omitted when empty (the API treats them as absent). */
export function notePayload(form: NoteForm): { doctorNotes: string; diagnosis?: string; followUpDate?: string } {
  return {
    doctorNotes: form.doctorNotes.trim(),
    ...(form.diagnosis.trim() ? { diagnosis: form.diagnosis.trim() } : {}),
    ...(form.followUpDate ? { followUpDate: form.followUpDate } : {}),
  };
}

export interface SavedMedication {
  id: string;
  name: string;
  dosage: string;
  frequency: string;
  duration: string;
  instructions: string | null;
  startDate: string;
  endDate: string;
}
export interface SavedPrescription {
  id: string;
  instructions: string | null;
  createdAt: string;
  medications: SavedMedication[];
}
export interface SavedNote {
  id: string;
  doctorNotes: string;
  diagnosis: string | null;
  followUpDate: string | null;
  createdAt: string;
  prescriptions: SavedPrescription[];
}

const day = (v: unknown) => (typeof v === "string" && v.length >= 10 && isDate(v.slice(0, 10)) ? v.slice(0, 10) : "");
const s = (v: unknown) => (typeof v === "string" ? v : "");
const ns = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);

export function parsePrescription(v: unknown): SavedPrescription | null {
  if (!v || typeof v !== "object") return null;
  const p = v as Record<string, any>;
  if (typeof p.id !== "string") return null;
  const meds = Array.isArray(p.medications) ? p.medications : [];
  return {
    id: p.id,
    instructions: ns(p.instructions),
    createdAt: s(p.createdAt),
    medications: meds
      .filter((m: any) => m && typeof m.id === "string")
      .map((m: any) => ({ id: m.id, name: s(m.name), dosage: s(m.dosage), frequency: s(m.frequency), duration: s(m.duration), instructions: ns(m.instructions), startDate: day(m.startDate), endDate: day(m.endDate) })),
  };
}

export function parseNote(v: unknown): SavedNote | null {
  if (!v || typeof v !== "object") return null;
  const n = v as Record<string, any>;
  if (typeof n.id !== "string" || typeof n.doctorNotes !== "string") return null;
  const prescriptions = (Array.isArray(n.prescriptions) ? n.prescriptions : []).map(parsePrescription).filter((p: SavedPrescription | null): p is SavedPrescription => p !== null);
  prescriptions.sort((a: SavedPrescription, b: SavedPrescription) => a.createdAt.localeCompare(b.createdAt));
  return { id: n.id, doctorNotes: n.doctorNotes, diagnosis: ns(n.diagnosis), followUpDate: day(n.followUpDate) || null, createdAt: s(n.createdAt), prescriptions };
}

export type LoadNoteResult = { ok: true; note: SavedNote | null } | { ok: false; message: string };

/** Existing note with its prescriptions. A 404 simply means no note yet. */
export async function loadVisitNote(api: VisitApi, token: string | null, appointmentId: string): Promise<LoadNoteResult> {
  try {
    const res = await api.get(`/api/appointments/${appointmentId}/visit-note`, token);
    if (res.error) {
      if (res.error.code === "NOT_FOUND") return { ok: true, note: null };
      return { ok: false, message: messageOf(res, "Could not load the visit note.") };
    }
    const note = parseNote(res.data);
    return note ? { ok: true, note } : { ok: false, message: "Could not load the visit note." };
  } catch {
    return { ok: false, message: NETWORK_ERROR };
  }
}

export type SaveNoteResult = { ok: true; note: SavedNote } | { ok: false; code: string | null; message: string; errors?: NoteErrors };

export async function saveVisitNote(api: VisitApi, token: string | null, appointmentId: string, form: NoteForm): Promise<SaveNoteResult> {
  const errors = validateNote(form);
  if (Object.keys(errors).length) return { ok: false, code: "VALIDATION", message: "Fix the highlighted fields.", errors };
  try {
    const res = await api.post(`/api/appointments/${appointmentId}/visit-note`, notePayload(form), token);
    if (res.error) {
      const code = res.error.code ?? null;
      if (code === "DUPLICATE") return { ok: false, code, message: "A visit note already exists for this appointment. It has been reloaded." };
      if (code === "APPOINTMENT_CANCELLED") return { ok: false, code, message: "This appointment was cancelled, so a visit note cannot be added." };
      return { ok: false, code, message: messageOf(res, "Could not save the visit note.") };
    }
    const note = parseNote(res.data);
    return note ? { ok: true, note } : { ok: false, code: null, message: "Could not save the visit note." };
  } catch {
    return { ok: false, code: null, message: NETWORK_ERROR };
  }
}

// ─── Prescription ────────────────────────────────────────────────────────────

export interface MedicationRow {
  /** Local key for React lists; never sent. */
  key: string;
  name: string;
  dosage: string;
  frequency: Frequency;
  duration: string;
  startDate: string;
  endDate: string;
  instructions: string;
}
export interface RxForm {
  instructions: string;
  rows: MedicationRow[];
}

let rowSeq = 0;
export const emptyRow = (): MedicationRow => ({ key: `row-${++rowSeq}`, name: "", dosage: "", frequency: "ONCE_DAILY", duration: "", startDate: "", endDate: "", instructions: "" });
export const emptyRxForm = (): RxForm => ({ instructions: "", rows: [emptyRow()] });

export const addRow = (form: RxForm): RxForm => ({ ...form, rows: [...form.rows, emptyRow()] });
/** Remove a row; the last remaining row is never removed. */
export const removeRow = (form: RxForm, key: string): RxForm => (form.rows.length <= 1 ? form : { ...form, rows: form.rows.filter((r) => r.key !== key) });
export const updateRow = (form: RxForm, key: string, patch: Partial<Omit<MedicationRow, "key">>): RxForm => ({
  ...form,
  rows: form.rows.map((r) => (r.key === key ? { ...r, ...patch } : r)),
});

export type RowErrors = Partial<Record<keyof Omit<MedicationRow, "key">, string>>;
export interface RxValidation {
  valid: boolean;
  rowErrors: Record<string, RowErrors>;
  instructionsError: string | null;
}

export function validateRx(form: RxForm): RxValidation {
  const rowErrors: Record<string, RowErrors> = {};
  for (const r of form.rows) {
    const e: RowErrors = {};
    if (!r.name.trim()) e.name = "Medication name is required.";
    else if (r.name.trim().length > LIMITS.name) e.name = `At most ${LIMITS.name} characters.`;
    if (!r.dosage.trim()) e.dosage = "Dosage is required.";
    else if (r.dosage.trim().length > LIMITS.dosage) e.dosage = `At most ${LIMITS.dosage} characters.`;
    if (!FREQUENCY_VALUES.includes(r.frequency)) e.frequency = "Choose a frequency.";
    if (!r.duration.trim()) e.duration = "Duration is required.";
    else if (r.duration.trim().length > LIMITS.duration) e.duration = `At most ${LIMITS.duration} characters.`;
    if (!isDate(r.startDate)) e.startDate = "Start date is required.";
    if (!isDate(r.endDate)) e.endDate = "End date is required.";
    else if (isDate(r.startDate) && r.endDate < r.startDate) e.endDate = "End date must be on or after the start date.";
    if (r.instructions.length > LIMITS.medInstructions) e.instructions = `At most ${LIMITS.medInstructions} characters.`;
    if (Object.keys(e).length) rowErrors[r.key] = e;
  }
  const instructionsError = form.instructions.length > LIMITS.rxInstructions ? `At most ${LIMITS.rxInstructions} characters.` : null;
  return { valid: form.rows.length > 0 && Object.keys(rowErrors).length === 0 && !instructionsError, rowErrors, instructionsError };
}

/** The POST body. Row keys are dropped; optional instructions are omitted when empty. */
export function rxPayload(form: RxForm) {
  return {
    ...(form.instructions.trim() ? { instructions: form.instructions.trim() } : {}),
    medications: form.rows.map((r) => ({
      name: r.name.trim(),
      dosage: r.dosage.trim(),
      frequency: r.frequency,
      duration: r.duration.trim(),
      startDate: r.startDate,
      endDate: r.endDate,
      ...(r.instructions.trim() ? { instructions: r.instructions.trim() } : {}),
    })),
  };
}

export type SaveRxResult = { ok: true; prescription: SavedPrescription } | { ok: false; code: string | null; message: string; validation?: RxValidation };

export async function savePrescription(api: VisitApi, token: string | null, appointmentId: string, form: RxForm): Promise<SaveRxResult> {
  const validation = validateRx(form);
  if (!validation.valid) return { ok: false, code: "VALIDATION", message: "Fix the highlighted medication fields.", validation };
  try {
    const res = await api.post(`/api/appointments/${appointmentId}/prescription`, rxPayload(form), token);
    if (res.error) {
      const code = res.error.code ?? null;
      if (code === "NO_VISIT_NOTE") return { ok: false, code, message: "Save the visit note before adding a prescription." };
      return { ok: false, code, message: messageOf(res, "Could not save the prescription.") };
    }
    const prescription = parsePrescription(res.data);
    return prescription ? { ok: true, prescription } : { ok: false, code: null, message: "Could not save the prescription." };
  } catch {
    return { ok: false, code: null, message: NETWORK_ERROR };
  }
}

/** Add a newly saved prescription to the note's history (no duplicates). */
export const appendPrescription = (note: SavedNote, p: SavedPrescription): SavedNote =>
  note.prescriptions.some((x) => x.id === p.id) ? note : { ...note, prescriptions: [...note.prescriptions, p] };
