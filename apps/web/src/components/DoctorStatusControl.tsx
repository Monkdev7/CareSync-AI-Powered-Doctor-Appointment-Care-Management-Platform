import React from "react";
import { ACTION_LABEL, PENDING_LABEL, confirmText, doctorName, statusAction, type StatusDoctor } from "./doctorStatus.logic";

interface Props {
  doctor: StatusDoctor;
  /** This doctor's deactivation is waiting for confirmation. */
  confirming: boolean;
  /** This doctor's status request is running. */
  pending: boolean;
  /** Another doctor's request is running: controls are disabled. */
  locked: boolean;
  /** Activate: run immediately. Deactivate: open the confirmation. */
  onAction: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Activate / Deactivate control for one row of Admin → Doctors. Hook-free. */
export default function DoctorStatusControl({ doctor, confirming, pending, locked, onAction, onConfirm, onCancel }: Props) {
  const action = statusAction(doctor);
  const name = doctorName(doctor);
  const disabled = pending || locked;

  if (confirming && !pending) {
    return (
      <div role="group" aria-label={`Confirm deactivating ${name}`} data-testid={`status-confirm-${doctor.id}`} style={{ display: "grid", gap: 6, maxWidth: 260 }}>
        <span style={{ fontSize: 11, color: "var(--text-2)" }} id={`status-confirm-text-${doctor.id}`}>{confirmText(doctor)}</span>
        <span className="flex gap-sm">
          <button type="button" className="btn btn-danger btn-sm" onClick={onConfirm} disabled={locked} aria-describedby={`status-confirm-text-${doctor.id}`}>Confirm deactivation</button>
          <button type="button" className="btn btn-outline btn-sm" onClick={onCancel}>Cancel</button>
        </span>
      </div>
    );
  }

  return (
    <button
      type="button"
      className={`btn btn-sm ${action === "deactivate" ? "btn-outline" : "btn-primary"}`}
      onClick={onAction}
      disabled={disabled}
      aria-busy={pending || undefined}
      aria-label={pending ? `${PENDING_LABEL[action]} ${name}` : `${ACTION_LABEL[action]} ${name}`}
      data-testid={`status-action-${doctor.id}`}
      data-action={action}
    >
      {pending ? <><span className="spinner" aria-hidden="true" /> {PENDING_LABEL[action]}</> : ACTION_LABEL[action]}
    </button>
  );
}
