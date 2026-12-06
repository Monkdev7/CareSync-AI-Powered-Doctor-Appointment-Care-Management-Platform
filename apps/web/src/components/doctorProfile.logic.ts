/**
 * Doctor profile content for the patient "Profile" view.
 *
 * Name, specialisation, qualifications, consultation length and bio come only
 * from the doctor's database record. Nothing here adds qualifications,
 * certifications or other credentials.
 *
 * The two seeded demonstration doctors (fixed ids from the dev seed) also get a
 * small set of synthetic, clearly labelled demo details (areas of interest,
 * languages, experience) so the profile page can be shown end to end. Every
 * other doctor gets plain "Not provided" fallbacks.
 */

export const DEMO_PROFILE_LABEL = "Demo profile information";
export const DEMO_PROFILE_NOTE =
  "Synthetic details for a demonstration account. Not real professional information.";
export const NOT_PROVIDED = "Not provided";

export interface DemoProfileDetails {
  areasOfInterest: string[];
  languages: string[];
  experience: string;
  /** Synthetic introduction, used only when the doctor's record has no bio. */
  introduction?: string;
}

/** Exact doctor profile id of the local demo account "Dr. Test Clinician". Matched by id only, never by name. */
export const TEST_CLINICIAN_PROFILE_ID = "f6ec97b7-2b3c-4219-bf11-1a56fa8cfc98";

/** Keyed by demo DoctorProfile ids. No credentials, only descriptive demo text. */
export const DEMO_DOCTOR_DETAILS: Readonly<Record<string, DemoProfileDetails>> = {
  [TEST_CLINICIAN_PROFILE_ID]: {
    introduction: "Demo introduction: a sample cardiology clinician used to show how a doctor profile looks, with a focus on clear explanations and follow-up planning.",
    areasOfInterest: ["Heart health check-ups", "Follow-up reviews", "Patient education"],
    languages: ["English"],
    experience: "Demo account: sample consultations for adult patients",
  },
  "dp000000-0000-0000-0000-000000000001": {
    areasOfInterest: ["Heart health check-ups", "Blood pressure follow-up", "Lifestyle and prevention advice"],
    languages: ["English"],
    experience: "Demo account: consultations for adult patients",
  },
  "dp000000-0000-0000-0000-000000000002": {
    areasOfInterest: ["Skin check-ups", "Rashes and irritation", "Acne follow-up"],
    languages: ["English"],
    experience: "Demo account: consultations for adults and teenagers",
  },
};

export interface DoctorLike {
  id: string;
  user?: { firstName?: string; lastName?: string; isActive?: boolean } | null;
  specialisation?: { name?: string } | null;
  qualifications?: string[] | null;
  bio?: string | null;
  consultationDurationMin?: number | null;
}

export interface DoctorProfileContent {
  name: string;
  initials: string;
  specialisation: string;
  duration: string;
  /** Only the qualifications stored on the doctor's record. */
  qualifications: string[];
  introduction: string;
  /** True when the introduction is the synthetic demo text rather than the doctor's own bio. */
  introductionIsDemo: boolean;
  areasOfInterest: string[];
  languages: string[];
  experience: string;
  /** True when areas of interest, languages and experience are synthetic demo data. */
  isDemo: boolean;
}

export function doctorProfileContent(d: DoctorLike): DoctorProfileContent {
  const first = d.user?.firstName?.trim() ?? "";
  const last = d.user?.lastName?.trim() ?? "";
  const demo = DEMO_DOCTOR_DETAILS[d.id];
  const quals = Array.isArray(d.qualifications) ? d.qualifications.filter((q) => typeof q === "string" && q.trim() !== "") : [];
  const minutes = d.consultationDurationMin;
  const bio = d.bio?.trim() || "";
  return {
    name: `Dr. ${first} ${last}`.trim(),
    initials: `${first[0] ?? ""}${last[0] ?? ""}`.toUpperCase(),
    specialisation: d.specialisation?.name?.trim() || NOT_PROVIDED,
    duration: typeof minutes === "number" && minutes > 0 ? `${minutes} min consultation` : NOT_PROVIDED,
    qualifications: quals,
    introduction: bio || demo?.introduction || "This doctor has not added a profile introduction yet.",
    introductionIsDemo: !bio && Boolean(demo?.introduction),
    areasOfInterest: demo ? [...demo.areasOfInterest] : [],
    languages: demo ? [...demo.languages] : [],
    experience: demo ? demo.experience : NOT_PROVIDED,
    isDemo: Boolean(demo),
  };
}
