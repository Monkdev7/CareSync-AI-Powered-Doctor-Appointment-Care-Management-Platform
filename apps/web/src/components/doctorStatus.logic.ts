/**
 * Admin → Doctors: activate / deactivate a doctor account.
 *
 * Uses the existing admin-only endpoint PATCH /api/doctors/:id (updateDoctorSchema
 * accepts isActive and the service writes it to the doctor's User.isActive). The
 * request body is exactly { isActive }, so no other doctor or user field is sent.
 * Appointments, working hours and profile details are not touched.
 */

export interface StatusApiResult {
  data: any;
  error: { code?: string; message?: string } | null;
}
export interface StatusApi {
  patch(url: string, body: any, token?: string | null): Promise<StatusApiResult>;
}

export interface StatusDoctor {
  id: string;
  user: { firstName?: string; lastName?: string; isActive?: boolean };
}

export type StatusAction = "activate" | "deactivate";

export const doctorName = (d: StatusDoctor) => `Dr. ${d.user.firstName ?? ""} ${d.user.lastName ?? ""}`.trim();

/** Active doctors can be deactivated; inactive ones activated. */
export function statusAction(d: StatusDoctor): StatusAction {
  return d.user.isActive ? "deactivate" : "activate";
}

export const ACTION_LABEL: Record<StatusAction, string> = { activate: "Activate", deactivate: "Deactivate" };
export const PENDING_LABEL: Record<StatusAction, string> = { activate: "Activating…", deactivate: "Deactivating…" };

export function confirmText(d: StatusDoctor): string {
  return `Deactivate ${doctorName(d)}? Patients will no longer see this doctor or be able to book new appointments. Existing appointments are not cancelled.`;
}

export function successText(d: StatusDoctor, action: StatusAction): string {
  return action === "activate"
    ? `${doctorName(d)} is active again. Patients can find and book this doctor during saved working hours.`
    : `${doctorName(d)} has been deactivated. Existing appointments were not changed.`;
}

export type StatusResult = { ok: true; isActive: boolean } | { ok: false; message: string };

/** Send the status change. Never throws. */
export async function setDoctorActive(api: StatusApi, token: string | null, doctorId: string, isActive: boolean): Promise<StatusResult> {
  try {
    const res = await api.patch(`/api/doctors/${encodeURIComponent(doctorId)}`, { isActive }, token);
    if (res.error) {
      const code = res.error.code;
      const message =
        code === "NOT_FOUND" ? "This doctor no longer exists. The list has been refreshed."
        : code === "FORBIDDEN" ? "Only administrators can change a doctor's status."
        : res.error.message || "Could not update the doctor's status.";
      return { ok: false, message };
    }
    const updated = res.data?.user?.isActive;
    return typeof updated === "boolean" ? { ok: true, isActive: updated } : { ok: true, isActive };
  } catch {
    return { ok: false, message: "Could not reach the server. Check your connection and try again." };
  }
}

/**
 * Full status-change flow: one request at a time (guard), then reload the list on
 * success (and after NOT_FOUND, so a stale row disappears). Returns the banner.
 */
export async function changeDoctorStatus(opts: {
  api: StatusApi;
  token: string | null;
  doctor: StatusDoctor;
  isBusy: () => boolean;
  setBusy: (busy: boolean) => void;
  reload: () => Promise<unknown> | unknown;
}): Promise<{ type: "success" | "error"; text: string } | null> {
  if (opts.isBusy()) return null; // duplicate click while a request is running
  const action = statusAction(opts.doctor);
  opts.setBusy(true);
  try {
    const r = await setDoctorActive(opts.api, opts.token, opts.doctor.id, action === "activate");
    const reload = async () => { try { await opts.reload(); } catch { /* list keeps its last state */ } };
    if (r.ok) {
      await reload();
      return { type: "success", text: successText(opts.doctor, action) };
    }
    if (/no longer exists/.test(r.message)) await reload();
    return { type: "error", text: r.message };
  } finally {
    opts.setBusy(false);
  }
}
