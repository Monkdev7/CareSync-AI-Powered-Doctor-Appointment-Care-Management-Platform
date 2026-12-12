# CareSync API Reference

Base URL: `http://localhost:3000` locally, `https://<api-host>` when deployed. Route handlers live in `apps/api/src/*/**.routes.ts`; request bodies are validated with the Zod schemas next to them.

## Conventions

**Authentication.** Every route except register, login, the Calendar OAuth callback and `/health` needs `Authorization: Bearer <JWT>`. The token comes from register or login and expires after `JWT_EXPIRES_IN` (default `24h`). Each request re-reads the user, so a deactivated account is rejected immediately.

**Response envelope.** Success: `{ "data": ... }`. Error: `{ "error": { "code", "message", "details?" } }`. Validation errors use `details: [{ field, message }]`.

**Common errors** (not repeated per route):

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Body or query fails the Zod schema |
| 401 | `UNAUTHORIZED` | Missing, invalid or expired token, or `Account is deactivated` |
| 403 | `FORBIDDEN` | Role not allowed (`Insufficient permissions`) |
| 500 | `INTERNAL_ERROR` | Unexpected failure |

**Formats.** Dates are `YYYY-MM-DD`; times are `HH:mm` (24-hour) in the clinic's time zone (`CLINIC_TIME_ZONE`). IDs are UUIDs. "Not found" is also returned when a resource exists but belongs to someone else.

**Responses** return the stored Prisma records (see [DATABASE.md](DATABASE.md)) with the relations each service includes. Only shapes built specially by the API are spelled out below.

---

## Health

| Method | Route | Auth | Response |
|---|---|---|---|
| GET | `/health` | Public | 200 `{ "status": "ok", "timestamp": "<ISO>" }` (no envelope) |

## Auth and users

### POST `/api/auth/register`
Public. Creates a **PATIENT** account (doctors are created by admins; the first admin by the bootstrap command).

Body: `email` (valid email), `password` (8-128 chars, at least one uppercase, one lowercase, one digit), `firstName` (1-100), `lastName` (1-100), `phone?` (max 20).

- 201 `{ token, user }`; `user` = `{ id, email, firstName, lastName, phone, role, isActive, createdAt }`
- 409 `EMAIL_EXISTS`

### POST `/api/auth/login`
Public. Body: `email`, `password`.

- 200 `{ token, user }` (same shape as register)
- 401 `INVALID_CREDENTIALS` for an unknown email, wrong password or deactivated account

### GET `/api/users/me`
Any role. 200 the current user (same fields as `user` above). 404 `NOT_FOUND`.

### PATCH `/api/users/:id/status`
ADMIN. Body: `{ "isActive": boolean }`. 200 updated user. 404 `NOT_FOUND`. API only; the admin UI uses `PATCH /api/doctors/:id` for doctor status.

## Specialisations

| Method | Route | Role | Body | Success | Errors |
|---|---|---|---|---|---|
| GET | `/api/specialisations` | Any | | 200 array | |
| POST | `/api/specialisations` | ADMIN | `name` (1-100), `description?` (max 500) | 201 record | 409 `DUPLICATE` (name taken) |
| PATCH | `/api/specialisations/:id` | ADMIN | `name?`, `description?` | 200 record | 404 `NOT_FOUND`, 409 `DUPLICATE` |
| DELETE | `/api/specialisations/:id` | ADMIN | | 204 no body | 404 `NOT_FOUND`, 409 `CONFLICT` (doctors still use it) |

These endpoints have no admin UI; specialisations come from the seed or the API.

## Doctors

### POST `/api/doctors`
ADMIN. Creates the DOCTOR user and its profile in one transaction.

Body: `email`, `password` (8-128), `firstName`, `lastName`, `phone?`, `specialisationId` (UUID), `qualifications` (string array, at least 1), `bio?` (max 1000), `consultationDurationMin` (5-120, default 30).

- 201 the doctor profile with its user
- 409 `DUPLICATE` (email exists); 400 `INVALID_REFERENCE` (unknown specialisation)

### GET `/api/doctors`
Any role. Query: `specialisationId?`, `isActive?` (`true`/`false`, honoured for ADMIN only). Non-admins always receive active doctors only. 200 array.

### GET `/api/doctors/:id`
Any role. 200 doctor profile. 404 `NOT_FOUND`.

### PATCH `/api/doctors/:id`
ADMIN. Any subset of: `firstName`, `lastName`, `phone`, `specialisationId`, `qualifications`, `bio`, `consultationDurationMin`, `isActive` (activates or deactivates the doctor's user). 200 updated profile. 404 `NOT_FOUND`; 400 `INVALID_REFERENCE`.

### GET `/api/doctors/:doctorId/working-hours`
Any role. 200 array of `DoctorWorkingHour`.

### PUT `/api/doctors/:doctorId/working-hours`
ADMIN. Replaces the weekly schedule.

Body: `{ "hours": [{ "dayOfWeek": "MONDAY".."SUNDAY", "startTime": "HH:mm", "endTime": "HH:mm", "isActive": boolean }] }`, 1 to 7 entries, `startTime` before `endTime`, `isActive` defaults to `true`. 200 the saved hours. 404 `NOT_FOUND`; 400 `VALIDATION_ERROR` also for a day listed twice.

### GET `/api/doctors/:doctorId/availability?date=YYYY-MM-DD`
Any role. Generates slots from working hours and the consultation duration, then removes slots that overlap a CONFIRMED appointment or an unexpired hold. Leave dates return no slots.

- 200 `{ doctorId, date, consultationDurationMin, slots: [{ startTime, endTime }] }`
- 404 `NOT_FOUND` (no such doctor); 404 `DOCTOR_NOT_FOUND` "Doctor not found or inactive"

## Doctor leave

### POST `/api/doctors/:doctorId/leave`
ADMIN. Body: `startDate`, `endDate` (`YYYY-MM-DD`, start on or before end), `reason?` (max 500).

In one transaction: rejects overlapping leave, saves the leave, cancels the doctor's CONFIRMED appointments in the range, queues `DOCTOR_LEAVE` notifications for affected patients, queues calendar deletions and deletes slot holds in the range. See [SYSTEM_DESIGN.md](../SYSTEM_DESIGN.md).

- 201 the `DoctorLeave` record
- 400 `VALIDATION_ERROR` (including a `:doctorId` that is not a UUID); 404 `NOT_FOUND`; 409 `CONFLICT` "Overlapping leave period exists"

### GET `/api/doctors/:doctorId/leave`
Any role. 200 array of leave records, newest start date first.

## Appointments

### POST `/api/appointments/hold`
PATIENT. Body: `doctorProfileId` (non-empty string, the doctor profile id), `slotDate`, `slotStartTime`, `slotEndTime`.

Reserves the slot for `SLOT_HOLD_DURATION_MINUTES` (default 5). The slot must match the doctor's current grid and must not overlap a CONFIRMED appointment or another active hold.

- 201 the `SlotHold` (includes `id` and `expiresAt`)
- 404 `DOCTOR_NOT_FOUND`; 409 `SLOT_UNAVAILABLE`

### POST `/api/appointments/confirm`
PATIENT. Body: `holdId` (UUID), `symptoms` (required text), `duration?` (max 200), `severity?` (max 100), `additionalNotes?` (max 2000).

Consumes the hold and creates the appointment, symptom submission, calendar events and booking notifications in one transaction. Pre-visit summary generation starts afterwards and never affects the response.

- 201 the appointment with `symptomSubmission` and `doctorProfile` (user name/email and specialisation)
- 409 `HOLD_EXPIRED` (expired, used, or not yours), `SLOT_ALREADY_BOOKED`, `SLOT_UNAVAILABLE` (date now on leave)

### POST `/api/appointments/:id/cancel`
PATIENT (owner) or DOCTOR (assigned). Body: `{ "reason?": string }` (max 500).

Cancelling an already CANCELLED appointment returns 200 with no new side effects. Queues `CANCELLATION` notifications for both parties, removes unsent reminders and queues calendar deletion.

- 200 the appointment
- 404 `NOT_FOUND`; 409 `VISIT_NOTE_EXISTS`, `INVALID_STATUS` (not CONFIRMED)

### POST `/api/appointments/:id/reschedule`
PATIENT (owner). First hold the new slot with `POST /api/appointments/hold`, then send:

Body: `holdId` (UUID), `expectedSlotDate`, `expectedSlotStartTime` (the slot the client believes is current).

Moves the appointment in place (same doctor only), records an `AppointmentReschedule` row, queues `APPOINTMENT_RESCHEDULED` notifications for both parties and queues calendar updates.

- 200 the updated appointment
- 404 `NOT_FOUND`, `DOCTOR_NOT_FOUND`
- 409 `APPOINTMENT_CHANGED` (expected slot no longer matches), `HOLD_EXPIRED`, `HOLD_DOCTOR_MISMATCH`, `SAME_SLOT`, `SLOT_UNAVAILABLE`, `SLOT_ALREADY_BOOKED`, `VISIT_NOTE_EXISTS`, `INVALID_STATUS`

### GET `/api/appointments`
Any role. PATIENT: own appointments. DOCTOR: appointments with them. ADMIN: all appointments (with patient and doctor names), newest date first. 200 array.

### GET `/api/appointments/:id`
Owner patient, assigned doctor, or ADMIN. 200 the appointment with relations. 404 `NOT_FOUND`.

### GET `/api/appointments/:id/pre-summary`
Assigned DOCTOR or ADMIN.

- 200 the `PreVisitSummary` row (`urgencyLevel`, `chiefComplaint`, `suggestedQuestions`, `isFailure`, `errorMessage`, `llmProvider`, ...), or `{ "status": "pending", "message": "Summary is being generated" }` when no row exists yet
- 403 `FORBIDDEN` for patients; 404 `NOT_FOUND`

## Visits and prescriptions

### POST `/api/appointments/:id/visit-note`
DOCTOR (assigned). Body: `doctorNotes` (1-5000), `diagnosis?` (max 1000), `followUpDate?`.

Creates the note and marks a CONFIRMED appointment COMPLETED. Post-visit summary generation starts afterwards.

- 201 the `VisitNote`
- 404 `NOT_FOUND`; 409 `DUPLICATE` (note exists), `APPOINTMENT_CANCELLED`

### GET `/api/appointments/:id/visit-note`
Owner patient, assigned doctor, or ADMIN. 200 the note. 404 `NOT_FOUND` (appointment or note).

### POST `/api/appointments/:id/prescription`
DOCTOR (assigned). Requires an existing visit note.

Body: `instructions?` (max 2000), `medications` (at least 1): `{ name, dosage, frequency, duration, instructions?, startDate, endDate }`, where `frequency` is `ONCE_DAILY | TWICE_DAILY | THREE_TIMES_DAILY | EVERY_8_HOURS | EVERY_12_HOURS`.

The post-visit summary is regenerated so its medication schedule includes the prescription.

- 201 the `Prescription` with medications
- 404 `NOT_FOUND`; 400 `NO_VISIT_NOTE`

### GET `/api/appointments/:id/post-summary`
Owner patient, assigned doctor, or ADMIN.

- 200 the `PostVisitSummary` row (`patientExplanation`, `medicationSchedule`, `followUpSteps`, `isFailure`, ...), or `{ "status": "pending", "message": "Summary is being generated" }`
- 404 `NOT_FOUND` (appointment or visit note)

## Medications

### GET `/api/medications`
PATIENT. 200:

```json
{
  "clinicDate": "YYYY-MM-DD",
  "timeZone": "Asia/Kolkata",
  "medications": [{
    "id": "...", "name": "...", "dosage": "...", "frequency": "TWICE_DAILY",
    "duration": "...", "instructions": null,
    "startDate": "YYYY-MM-DD", "endDate": "YYYY-MM-DD", "isActive": true,
    "status": "UPCOMING | ACTIVE | COMPLETED | INACTIVE",
    "scheduleTimes": ["08:00", "20:00"],
    "prescription": { "instructions": null, "createdAt": "<ISO>" },
    "appointment": { "date": "YYYY-MM-DD", "doctorName": "..." },
    "latestReminder": null
  }]
}
```

`latestReminder` is `{ scheduledDate, scheduledTime, deliveryStatus: PENDING|SENT|FAILED, sentAt, readAt }` or `null`. It records reminder delivery, not whether the patient took the dose.

## Notifications

All routes act on the caller's own notifications.

| Method | Route | Query / params | Success | Errors |
|---|---|---|---|---|
| GET | `/api/notifications` | `limit` 1-100 (default 50), `offset` >= 0, `unread=true\|false` | 200 array of `Notification`, newest first | |
| GET | `/api/notifications/unread-count` | | 200 `{ "count": n }` | |
| PATCH | `/api/notifications/:id/read` | | 200 the notification with `readAt` set | 404 `NOT_FOUND` |

## Google Calendar

Setup is in [ARCHITECTURE.md](../ARCHITECTURE.md#9-google-calendar).

### GET `/api/calendar/connect`
PATIENT or DOCTOR. 200 `{ "url": "<Google consent URL>" }`; the browser navigates there. The URL carries a one-time `state` and a PKCE challenge. 503 `CALENDAR_NOT_CONFIGURED` when the `GOOGLE_*` variables are not set.

### GET `/api/calendar/oauth/callback`
Public; Google redirects here (`GOOGLE_REDIRECT_URI`). Validates and consumes the state, exchanges the code, checks the granted scope and stores encrypted tokens. Answers **302** to `<FRONTEND_URL>/patient?calendar=<result>` or `/doctor?calendar=<result>`, where `<result>` is `connected`, `denied` or `error`. When the state is unknown, expired or already used, the role cannot be determined and the redirect goes to `<FRONTEND_URL>/?calendar=error`. If `FRONTEND_URL` is missing or invalid in production, the route answers 500 `INTERNAL_ERROR` instead of redirecting.

### GET `/api/calendar/connection`
PATIENT or DOCTOR. 200 `{ connected, isConnected, disconnectedReason, createdAt, updatedAt }`. `connected: false` means no connection row; `isConnected: false` with a reason means Google revoked access and the user must reconnect.

### DELETE `/api/calendar/connection`
PATIENT or DOCTOR. Tries to revoke the token at Google, then always deletes the stored connection. 200 `{ "disconnected": true }`.

## Route index

| Method | Route | Role |
|---|---|---|
| GET | `/health` | Public |
| POST | `/api/auth/register` | Public |
| POST | `/api/auth/login` | Public |
| GET | `/api/users/me` | Any |
| PATCH | `/api/users/:id/status` | ADMIN |
| GET | `/api/specialisations` | Any |
| POST | `/api/specialisations` | ADMIN |
| PATCH | `/api/specialisations/:id` | ADMIN |
| DELETE | `/api/specialisations/:id` | ADMIN |
| POST | `/api/doctors` | ADMIN |
| GET | `/api/doctors` | Any |
| GET | `/api/doctors/:id` | Any |
| PATCH | `/api/doctors/:id` | ADMIN |
| GET | `/api/doctors/:doctorId/working-hours` | Any |
| PUT | `/api/doctors/:doctorId/working-hours` | ADMIN |
| GET | `/api/doctors/:doctorId/availability` | Any |
| POST | `/api/doctors/:doctorId/leave` | ADMIN |
| GET | `/api/doctors/:doctorId/leave` | Any |
| POST | `/api/appointments/hold` | PATIENT |
| POST | `/api/appointments/confirm` | PATIENT |
| POST | `/api/appointments/:id/cancel` | PATIENT, DOCTOR |
| POST | `/api/appointments/:id/reschedule` | PATIENT |
| GET | `/api/appointments` | Any |
| GET | `/api/appointments/:id` | Owner, ADMIN |
| GET | `/api/appointments/:id/pre-summary` | DOCTOR, ADMIN |
| POST | `/api/appointments/:id/visit-note` | DOCTOR |
| GET | `/api/appointments/:id/visit-note` | Owner, ADMIN |
| POST | `/api/appointments/:id/prescription` | DOCTOR |
| GET | `/api/appointments/:id/post-summary` | Owner, ADMIN |
| GET | `/api/medications` | PATIENT |
| GET | `/api/notifications` | Any |
| GET | `/api/notifications/unread-count` | Any |
| PATCH | `/api/notifications/:id/read` | Any |
| GET | `/api/calendar/connect` | PATIENT, DOCTOR |
| GET | `/api/calendar/oauth/callback` | Public |
| GET | `/api/calendar/connection` | PATIENT, DOCTOR |
| DELETE | `/api/calendar/connection` | PATIENT, DOCTOR |
