import React from "react";
import { Clock, Stethoscope, AlertCircle, Calendar, User } from "lucide-react";
import type { LoadPhase } from "./patientOverview.logic";
import { NOT_PROVIDED, doctorProfileContent, type DoctorLike } from "./doctorProfile.logic";

const MAX_QUALS = 3;

interface Props {
  doctors: DoctorLike[];
  phase: LoadPhase;
  onBook: (d: any) => void;
  onProfile: (d: any) => void;
  onRetry: () => void;
}

/** Find Doctors directory: loading, error, empty and populated states. Hook-free. */
export default function DoctorDirectory({ doctors, phase, onBook, onProfile, onRetry }: Props) {
  if (phase === "loading") {
    return (
      <div aria-busy="true" data-testid="directory-loading">
        <p className="sr-only" role="status">Loading doctors</p>
        <ul className="doc-grid" aria-hidden="true">
          {[1, 2, 3].map((i) => (
            <li key={i} className="doc-card doc-card-skel">
              <div style={{ display: "flex", gap: 10, marginBottom: 16 }}>
                <div className="skel" style={{ width: 40, height: 40, borderRadius: "50%" }} />
                <div><div className="skel" style={{ width: 120, height: 12, marginBottom: 8 }} /><div className="skel" style={{ width: 70, height: 10 }} /></div>
              </div>
              <div className="skel" style={{ width: "60%", height: 10, marginBottom: 10 }} />
              <div className="skel" style={{ width: "80%", height: 10 }} />
            </li>
          ))}
        </ul>
      </div>
    );
  }
  if (phase === "error" && doctors.length === 0) {
    return (
      <div className="empty" role="alert" data-testid="directory-error">
        <AlertCircle size={24} aria-hidden="true" />
        <h3>We couldn't load the doctors</h3>
        <p>Check your connection and try again.</p>
        <button type="button" className="btn btn-outline btn-sm" onClick={onRetry}>Try again</button>
      </div>
    );
  }
  if (doctors.length === 0) {
    return (
      <div className="empty" data-testid="directory-empty">
        <Stethoscope size={24} aria-hidden="true" />
        <h3>No doctors available</h3>
        <p>There are no doctors accepting appointments right now. Please check back later.</p>
      </div>
    );
  }
  return (
    <ul className="doc-grid" aria-label="Doctors" data-testid="directory-list">
      {doctors.map((d) => {
        const p = doctorProfileContent(d);
        const shown = p.qualifications.slice(0, MAX_QUALS);
        const more = p.qualifications.length - shown.length;
        return (
          <li key={d.id} className="doc-card" data-testid="doctor-card">
            <div className="doc-card-top">
              <div className="doc-av" aria-hidden="true">{p.initials}</div>
              <div className="doc-id">
                <h3>{p.name}</h3>
                <p className="doc-spec">{p.specialisation}</p>
              </div>
            </div>
            <dl className="doc-facts">
              <div>
                <dt>Consultation</dt>
                <dd><Clock size={12} aria-hidden="true" />{p.duration}</dd>
              </div>
              <div>
                <dt>Qualifications</dt>
                <dd className="doc-quals">
                  {shown.length === 0 && <span className="text-muted">{NOT_PROVIDED}</span>}
                  {shown.map((q, i) => <span key={i} className="chip">{q}</span>)}
                  {more > 0 && <span className="chip" aria-label={`${more} more qualifications`}>+{more}</span>}
                </dd>
              </div>
            </dl>
            <div className="doc-actions">
              <button type="button" className="btn btn-accent btn-sm" onClick={() => onBook(d)} aria-label={`Book an appointment with ${p.name}`}><Calendar size={13} aria-hidden="true" />Book</button>
              <button type="button" className="btn btn-outline btn-sm" onClick={() => onProfile(d)} aria-label={`View profile of ${p.name}`}><User size={13} aria-hidden="true" />View profile</button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
