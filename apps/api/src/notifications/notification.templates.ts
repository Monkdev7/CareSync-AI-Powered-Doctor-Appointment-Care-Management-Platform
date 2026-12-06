/**
 * Plain-text transactional email templates.
 *
 * Every function is deterministic and makes no external calls: it only turns
 * the data it is given (plus the clinic time zone and application URL settings)
 * into { subject, body }. Called inside business transactions to build outbox
 * rows; nothing here sends email.
 *
 * Dates and times:
 * - Appointment dates are date-only values and times are clinic wall-clock
 *   "HH:mm" strings. They are NEVER converted between time zones; they are
 *   shown as stored, with the clinic time zone named explicitly.
 * - Weekday and month names come from fixed tables (no locale/ICU dependence).
 *
 * Content policy: appointment logistics only. Symptoms, diagnoses,
 * prescriptions and other clinical details are never included.
 */

export const DEFAULT_CLINIC_TIME_ZONE = "Asia/Kolkata";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export interface PersonName {
  firstName?: string | null;
  lastName?: string | null;
}

export interface Slot {
  /** Date-only value: a Date at UTC midnight (as stored) or "YYYY-MM-DD". */
  date: Date | string;
  /** "HH:mm" clinic wall-clock time. */
  startTime: string;
  endTime: string;
}

export interface AppointmentEmailContext {
  appointmentId: string;
  slot: Slot;
  doctor?: PersonName | null;
  patient?: PersonName | null;
}

export interface TemplateOptions {
  /** Application URL (defaults to FRONTEND_URL). null/empty omits the link. */
  appUrl?: string | null;
  /** IANA time zone label (defaults to CLINIC_TIME_ZONE, then Asia/Kolkata). */
  timeZone?: string;
}

export interface EmailContent {
  subject: string;
  body: string;
}

export type Recipient = "PATIENT" | "DOCTOR";

// ─── Settings ────────────────────────────────────────────────────────────────

let warnedInvalidTimeZone = false;

/**
 * The clinic time zone label. An invalid CLINIC_TIME_ZONE never throws: it falls
 * back to the default (with a single warning).
 */
export function resolveClinicTimeZone(
  configured: string | undefined = process.env.CLINIC_TIME_ZONE,
  warn: (message: string) => void = console.warn
): string {
  const value = configured?.trim();
  if (!value) return DEFAULT_CLINIC_TIME_ZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return value;
  } catch {
    if (!warnedInvalidTimeZone) {
      warnedInvalidTimeZone = true;
      warn(`[email] CLINIC_TIME_ZONE is not a valid IANA time zone; using ${DEFAULT_CLINIC_TIME_ZONE}`);
    }
    return DEFAULT_CLINIC_TIME_ZONE;
  }
}

function resolveAppUrl(options?: TemplateOptions): string | null {
  const raw = options && "appUrl" in options ? options.appUrl : process.env.FRONTEND_URL;
  const url = raw?.trim().replace(/\/+$/, "");
  return url ? url : null;
}

// ─── Names ───────────────────────────────────────────────────────────────────

function fullName(p?: PersonName | null): string {
  return [p?.firstName, p?.lastName].map((s) => s?.trim()).filter(Boolean).join(" ");
}

/** "Dr. First Last" (no doubled prefix); fallback when no name is available. */
export function formatDoctorName(p?: PersonName | null, fallback = "your doctor"): string {
  const name = fullName(p).replace(/^dr\.?\s+/i, "");
  return name ? `Dr. ${name}` : fallback;
}

/** "First Last"; fallback when no name is available. */
export function formatPatientName(p?: PersonName | null, fallback = "a patient"): string {
  return fullName(p) || fallback;
}

function greeting(recipient: Recipient, ctx: AppointmentEmailContext): string {
  const name = recipient === "DOCTOR" ? fullName(ctx.doctor) && formatDoctorName(ctx.doctor, "") : fullName(ctx.patient);
  return name ? `Hello ${name},` : "Hello,";
}

// ─── Dates and times ─────────────────────────────────────────────────────────

function dateParts(date: Date | string): { y: number; m: number; d: number } | null {
  const iso = date instanceof Date ? (isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10)) : String(date);
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!match) return null;
  const y = Number(match[1]), m = Number(match[2]), d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return { y, m, d };
}

/** "Monday, 7 September 2026" (no time zone conversion). */
export function formatDateLong(date: Date | string): string {
  const p = dateParts(date);
  if (!p) return String(date);
  const weekday = WEEKDAYS[new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay()];
  return `${weekday}, ${p.d} ${MONTHS[p.m - 1]} ${p.y}`;
}

/** "Mon 7 Sep 2026", for subject lines. */
export function formatDateShort(date: Date | string): string {
  const p = dateParts(date);
  if (!p) return String(date);
  const weekday = WEEKDAYS[new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay()];
  return `${weekday.slice(0, 3)} ${p.d} ${MONTHS[p.m - 1].slice(0, 3)} ${p.y}`;
}

function timeZoneLabel(options?: TemplateOptions): string {
  return `${options?.timeZone ?? resolveClinicTimeZone()}, clinic local time`;
}

/** Date and time lines for a slot, e.g. "Date: ..." / "Time: 09:00 to 09:30 (Asia/Kolkata, clinic local time)". */
function slotLines(slot: Slot, options?: TemplateOptions, labels: { date: string; time: string } = { date: "Date", time: "Time" }): string[] {
  return [
    `${labels.date}: ${formatDateLong(slot.date)}`,
    `${labels.time}: ${slot.startTime} to ${slot.endTime} (${timeZoneLabel(options)})`,
  ];
}

// ─── Shared building blocks ──────────────────────────────────────────────────

function footer(options?: TemplateOptions, linkLabel = "Open CareSync"): string[] {
  const url = resolveAppUrl(options);
  return [
    ...(url ? ["", `${linkLabel}: ${url}`] : []),
    "",
    "--",
    "This is an automated message from CareSync. Please do not reply to this email.",
  ];
}

function counterpart(recipient: Recipient, ctx: AppointmentEmailContext): string[] {
  return recipient === "PATIENT"
    ? [`Doctor: ${formatDoctorName(ctx.doctor)}`]
    : [`Patient: ${formatPatientName(ctx.patient)}`];
}

function subjectWhen(slot: Slot): string {
  return `${formatDateShort(slot.date)}, ${slot.startTime}`;
}

// ─── Templates ───────────────────────────────────────────────────────────────

/**
 * Medication reminder. Deliberately neutral: it never includes the medication
 * name, dosage, instructions or any other clinical detail, because ordinary
 * email is not a secure channel for health information.
 */
export function medicationReminderEmail(): EmailContent {
  return {
    subject: "CareSync — Medication Reminder",
    body: "You have a medication reminder due now. Please sign in to CareSync to view your medication schedule.",
  };
}

/**
 * Appointment reminder, for the patient (default) or the doctor. Appointment
 * logistics only: no symptoms, diagnosis, prescriptions or other clinical
 * details. The doctor's copy identifies the patient by name only.
 */
export function appointmentReminderEmail(
  ctx: AppointmentEmailContext,
  options?: TemplateOptions,
  recipient: Recipient = "PATIENT"
): EmailContent {
  const intro =
    recipient === "PATIENT"
      ? `This is a reminder of your upcoming appointment with ${formatDoctorName(ctx.doctor)}.`
      : `This is a reminder of your upcoming appointment with ${formatPatientName(ctx.patient)}.`;
  return {
    subject: `Appointment reminder: ${subjectWhen(ctx.slot)}`,
    body: [
      greeting(recipient, ctx),
      "",
      intro,
      "",
      ...slotLines(ctx.slot, options),
      ...counterpart(recipient, ctx),
      `Reference: ${ctx.appointmentId}`,
      ...footer(options, recipient === "PATIENT" ? "View your appointments in CareSync" : "View your schedule in CareSync"),
    ].join("\n"),
  };
}

/** Booking confirmation, for the patient or the doctor. */
export function bookingConfirmationEmail(
  recipient: Recipient,
  ctx: AppointmentEmailContext,
  options?: TemplateOptions
): EmailContent {
  const intro =
    recipient === "PATIENT"
      ? `Your appointment with ${formatDoctorName(ctx.doctor)} has been confirmed.`
      : `A new appointment has been booked with ${formatPatientName(ctx.patient)}.`;
  return {
    subject: `${recipient === "PATIENT" ? "Appointment confirmed" : "New appointment"}: ${subjectWhen(ctx.slot)}`,
    body: [
      greeting(recipient, ctx),
      "",
      intro,
      "",
      ...slotLines(ctx.slot, options),
      ...counterpart(recipient, ctx),
      `Reference: ${ctx.appointmentId}`,
      ...footer(options, recipient === "PATIENT" ? "View your appointments in CareSync" : "View your schedule in CareSync"),
    ].join("\n"),
  };
}

/**
 * Cancellation, for the patient or the doctor, worded by who cancelled.
 *
 * Privacy: the free-text cancellation reason is deliberately NOT included. It
 * may contain sensitive health information and ordinary email is not a secure
 * channel. The reason stays stored on the appointment; recipients are pointed
 * to CareSync for further information.
 */
export function cancellationEmail(
  recipient: Recipient,
  ctx: AppointmentEmailContext,
  details: { cancelledBy: Recipient },
  options?: TemplateOptions
): EmailContent {
  const doctor = formatDoctorName(ctx.doctor);
  const patient = formatPatientName(ctx.patient);
  let intro: string;
  if (recipient === "PATIENT") {
    intro = details.cancelledBy === "PATIENT"
      ? `You cancelled your appointment with ${doctor}.`
      : `${doctor} has cancelled your appointment.`;
  } else {
    intro = details.cancelledBy === "DOCTOR"
      ? `You cancelled the appointment with ${patient}.`
      : `${patient} has cancelled their appointment with you.`;
  }
  const moreInfo = resolveAppUrl(options)
    ? "For further information about this appointment, please open CareSync."
    : "For further information about this appointment, please sign in to CareSync.";
  return {
    subject: `Appointment cancelled: ${subjectWhen(ctx.slot)}`,
    body: [
      greeting(recipient, ctx),
      "",
      intro,
      "",
      ...slotLines(ctx.slot, options, { date: "Original date", time: "Original time" }),
      ...counterpart(recipient, ctx),
      `Reference: ${ctx.appointmentId}`,
      "",
      moreInfo,
      ...footer(options),
    ].join("\n"),
  };
}

/** Reschedule, for the patient or the doctor: previous and new slot. */
export function rescheduleEmail(
  recipient: Recipient,
  ctx: AppointmentEmailContext,
  previousSlot: Slot,
  options?: TemplateOptions
): EmailContent {
  const intro =
    recipient === "PATIENT"
      ? `Your appointment with ${formatDoctorName(ctx.doctor)} has moved to a new time.`
      : `${formatPatientName(ctx.patient)} has rescheduled their appointment with you.`;
  return {
    subject: `Appointment rescheduled: ${subjectWhen(ctx.slot)}`,
    body: [
      greeting(recipient, ctx),
      "",
      intro,
      "",
      "Previous appointment:",
      ...slotLines(previousSlot, options).map((l) => `  ${l}`),
      "",
      "New appointment:",
      ...slotLines(ctx.slot, options).map((l) => `  ${l}`),
      "",
      ...counterpart(recipient, ctx),
      `Reference: ${ctx.appointmentId}`,
      ...footer(options, recipient === "PATIENT" ? "View your appointments in CareSync" : "View your schedule in CareSync"),
    ].join("\n"),
  };
}

/** Doctor-leave cancellation. Sent to the affected patient only. */
export function doctorLeaveCancellationEmail(
  ctx: AppointmentEmailContext,
  options?: TemplateOptions
): EmailContent {
  const url = resolveAppUrl(options);
  return {
    subject: `Appointment cancelled (doctor on leave): ${subjectWhen(ctx.slot)}`,
    body: [
      greeting("PATIENT", ctx),
      "",
      `Your appointment with ${formatDoctorName(ctx.doctor)} has been cancelled because the doctor is on leave.`,
      "",
      ...slotLines(ctx.slot, options, { date: "Original date", time: "Original time" }),
      `Doctor: ${formatDoctorName(ctx.doctor)}`,
      `Reference: ${ctx.appointmentId}`,
      "",
      url
        ? "We are sorry for the inconvenience. Please visit CareSync to book another appointment."
        : "We are sorry for the inconvenience. Please sign in to CareSync to book another appointment.",
      ...footer(options, "Book another appointment in CareSync"),
    ].join("\n"),
  };
}
