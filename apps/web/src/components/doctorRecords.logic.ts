/**
 * Doctor workspace: Patients, Visit Notes and Prescriptions.
 *
 * Built only on existing endpoints and contracts:
 * - GET /api/appointments returns the signed-in doctor's own appointments
 *   (server-scoped to their doctor profile), each with patient
 *   { id, firstName, lastName, email }. Patients are derived from these, so a
 *   patient who only saw other doctors never appears.
 * - GET /api/appointments/:id/visit-note (doctor must own the appointment)
 *   returns the visit note with its prescriptions and medications; parsed with
 *   the existing visit workflow parser. There is no list endpoint for notes or
 *   prescriptions, so notes are fetched per COMPLETED appointment (the visit
 *   note is what completes an appointment), a few at a time.
 */
import { dateOf, todayString } from "./appointmentActions.logic";
import { loadVisitNote, type SavedNote, type SavedPrescription, type VisitApi } from "./visitWorkflow.logic";

export interface DoctorAppointment {
  id: string;
  status: string;
  slotDate: string;
  slotStartTime: string;
  slotEndTime?: string;
  patient?: { id?: string; firstName?: string; lastName?: string; email?: string } | null;
}

export const patientName = (a: DoctorAppointment) =>
  `${a.patient?.firstName ?? ""} ${a.patient?.lastName ?? ""}`.trim() || "Unnamed patient";

const whenKey = (a: DoctorAppointment) => `${dateOf(a)} ${a.slotStartTime}`;

export interface PatientSummary {
  id: string;
  name: string;
  email: string;
  total: number;
  completed: number;
  cancelled: number;
  /** CONFIRMED appointments today or later. */
  upcoming: number;
  /** Latest COMPLETED visit (YYYY-MM-DD), if any. */
  lastVisit: string | null;
  /** Earliest CONFIRMED appointment today or later. */
  next: DoctorAppointment | null;
  /** Most recent appointment of any status (to open from the list). */
  latest: DoctorAppointment;
}

/** One entry per patient in the doctor's own appointments, sorted by name. */
export function patientsFromAppointments(list: DoctorAppointment[], today: string = todayString()): PatientSummary[] {
  const byPatient = new Map<string, DoctorAppointment[]>();
  for (const a of list) {
    const id = a.patient?.id;
    if (!id) continue;
    const arr = byPatient.get(id) ?? [];
    arr.push(a);
    byPatient.set(id, arr);
  }
  const out: PatientSummary[] = [];
  for (const [id, appts] of byPatient) {
    const sorted = [...appts].sort((x, y) => (whenKey(x) < whenKey(y) ? -1 : whenKey(x) > whenKey(y) ? 1 : x.id < y.id ? -1 : 1));
    const completed = sorted.filter((a) => a.status === "COMPLETED");
    const upcoming = sorted.filter((a) => a.status === "CONFIRMED" && dateOf(a) >= today);
    out.push({
      id,
      name: patientName(sorted[0]),
      email: sorted[0].patient?.email ?? "",
      total: sorted.length,
      completed: completed.length,
      cancelled: sorted.filter((a) => a.status === "CANCELLED").length,
      upcoming: upcoming.length,
      lastVisit: completed.length ? dateOf(completed[completed.length - 1]) : null,
      next: upcoming[0] ?? null,
      latest: sorted[sorted.length - 1],
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
}

export interface VisitRecord {
  appointment: DoctorAppointment;
  note: SavedNote;
}

export type RecordsResult = { ok: true; records: VisitRecord[]; failed: number } | { ok: false; message: string };

/**
 * Loads the visit notes of the doctor's COMPLETED appointments, newest visit
 * first. Appointments without a note are skipped; individual load failures are
 * counted (and reported) rather than hidden. Fails only when every load failed.
 */
export async function loadVisitRecords(api: VisitApi, token: string | null, list: DoctorAppointment[], concurrency = 4): Promise<RecordsResult> {
  const completed = list.filter((a) => a.status === "COMPLETED").sort((x, y) => (whenKey(x) < whenKey(y) ? 1 : whenKey(x) > whenKey(y) ? -1 : 0));
  const results: Array<VisitRecord | null | "failed"> = new Array(completed.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < completed.length) {
      const i = next++;
      const r = await loadVisitNote(api, token, completed[i].id);
      results[i] = r.ok ? (r.note ? { appointment: completed[i], note: r.note } : null) : "failed";
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, completed.length) }, worker));
  const failed = results.filter((r) => r === "failed").length;
  if (completed.length > 0 && failed === completed.length) return { ok: false, message: "Could not load visit notes. Please try again." };
  return { ok: true, records: results.filter((r): r is VisitRecord => !!r && r !== "failed"), failed };
}

export interface PrescriptionEntry {
  prescription: SavedPrescription;
  record: VisitRecord;
  /** 1-based position within its visit. */
  index: number;
}

/** Every saved prescription with its patient and visit, newest visit first. */
export function prescriptionEntries(records: VisitRecord[]): PrescriptionEntry[] {
  return records.flatMap((record) => record.note.prescriptions.map((prescription, i) => ({ prescription, record, index: i + 1 })));
}

/** First line of a note for a list preview. */
export const notePreview = (text: string, max = 160) => {
  const first = text.trim().split(/\r?\n/)[0] ?? "";
  return first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first;
};
