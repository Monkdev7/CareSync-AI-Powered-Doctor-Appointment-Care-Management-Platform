import React from "react";
import { ArrowLeft, Clock, Calendar, Info } from "lucide-react";
import { DEMO_PROFILE_LABEL, DEMO_PROFILE_NOTE, NOT_PROVIDED, doctorProfileContent, type DoctorLike } from "./doctorProfile.logic";

interface Props {
  doctor: DoctorLike;
  onBack: () => void;
  /** Starts the existing booking flow for this doctor. */
  onBook: () => void;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="profile-section">
      <h3>{label}</h3>
      <div style={{ fontSize: 13, color: "var(--text)" }}>{children}</div>
    </div>
  );
}

const notProvided = <span className="text-muted">{NOT_PROVIDED}</span>;
const chips = (items: string[]) =>
  items.length ? <span style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>{items.map((q, i) => <span key={i} className="chip">{q}</span>)}</span> : notProvided;

/** Read-only doctor profile for patients. Booking stays in the existing Book view. */
export default function DoctorProfileView({ doctor, onBack, onBook }: Props) {
  const p = doctorProfileContent(doctor);
  return (
    <>
      <button type="button" className="btn btn-ghost btn-sm mb-md" onClick={onBack}><ArrowLeft size={12} aria-hidden="true" />Back to doctors</button>
      <div className="profile-layout">
        <div className="card" data-testid="doctor-profile">
          <div className="profile-head">
            <div className="doc-av" aria-hidden="true">{p.initials}</div>
            <div>
              <h2 className="section-title" style={{ margin: 0 }}>{p.name}</h2>
              <p style={{ fontSize: 13, color: "var(--accent-600)", fontWeight: 500 }}>{p.specialisation}</p>
              <p className="text-muted text-sm"><Clock size={12} aria-hidden="true" style={{ verticalAlign: "-1px" }} /> {p.duration}</p>
            </div>
          </div>

          <div className="profile-section" style={{ paddingTop: 0 }}>
            <h3>About {p.introductionIsDemo && <span className="badge badge-pending" data-testid="demo-intro-label" style={{ marginLeft: 6 }}>{DEMO_PROFILE_LABEL}</span>}</h3>
            <p style={{ fontSize: 13, color: "var(--text-2)", lineHeight: 1.6 }} data-testid="doctor-intro">{p.introduction}</p>
          </div>

          <Row label="Specialisation">{p.specialisation}</Row>
          <Row label="Consultation">{p.duration}</Row>
          <Row label="Qualifications">{chips(p.qualifications)}</Row>

          <section aria-labelledby="doctor-demo-heading" style={{ marginTop: 16 }} data-testid="doctor-extra">
            <div className="flex gap-sm" style={{ alignItems: "center", marginBottom: 8 }}>
              <div className="card-title" id="doctor-demo-heading" style={{ margin: 0 }}>Practice details</div>
              {p.isDemo && <span className="badge badge-pending" data-testid="demo-label">{DEMO_PROFILE_LABEL}</span>}
            </div>
            {p.isDemo && <p className="demo-note"><Info size={14} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} /><span>{DEMO_PROFILE_NOTE} Experience shown here is not verified.</span></p>}
            <Row label="Areas of interest">{chips(p.areasOfInterest)}</Row>
            <Row label="Languages">{chips(p.languages)}</Row>
            <Row label="Experience">{p.experience === NOT_PROVIDED ? notProvided : p.experience}</Row>
          </section>
        </div>

        <div className="profile-aside">
          <div className="card">
            <div className="card-title">Book a consultation</div>
            <p className="text-muted text-sm" style={{ marginBottom: 12 }}>Choose a date and an available time with {p.name}.</p>
            <button type="button" className="btn btn-accent btn-lg btn-block" onClick={onBook} data-testid="profile-book"><Calendar size={14} aria-hidden="true" />Book appointment</button>
          </div>
        </div>
      </div>
    </>
  );
}
