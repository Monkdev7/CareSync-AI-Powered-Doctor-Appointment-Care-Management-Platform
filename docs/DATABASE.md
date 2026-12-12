# CareSync Database Schema

PostgreSQL, managed with Prisma. Schema: `apps/api/prisma/schema.prisma`. Migrations: `apps/api/prisma/migrations/`.

All primary keys are UUID strings. Slot and reminder times are `"HH:mm"` strings in the clinic's wall-clock time (`CLINIC_TIME_ZONE`); slot and leave dates are PostgreSQL `date` columns. Every foreign key uses Prisma's default `RESTRICT` behaviour; there are no cascading deletes. Several id columns (for example `SlotHold.patientId`, `DoctorLeave.createdBy`, `CalendarEvent.userId`) are plain columns without a foreign key; this is noted per model.

## Enums

| Enum | Values |
|---|---|
| `Role` | PATIENT, DOCTOR, ADMIN |
| `AppointmentStatus` | CONFIRMED, CANCELLED, COMPLETED, NO_SHOW, RESCHEDULED |
| `NotificationType` | BOOKING_CONFIRMATION, APPOINTMENT_REMINDER, CANCELLATION, APPOINTMENT_RESCHEDULED, DOCTOR_LEAVE, MEDICATION_REMINDER |
| `NotificationStatus` | PENDING, SENT, FAILED |
| `UrgencyLevel` | LOW, MEDIUM, HIGH |
| `DayOfWeek` | MONDAY ... SUNDAY |
| `MedicationFrequency` | ONCE_DAILY, TWICE_DAILY, THREE_TIMES_DAILY, EVERY_8_HOURS, EVERY_12_HOURS |
| `CalendarSyncStatus` | PENDING, SYNCED, FAILED, PENDING_DELETE, DELETED, PENDING_UPDATE |

The code writes CONFIRMED, CANCELLED and COMPLETED. `NO_SHOW` and `RESCHEDULED` exist in the enum but no endpoint sets them; a rescheduled appointment stays CONFIRMED and its history goes to `AppointmentReschedule`.

## Models

### Users and doctors

**User**: every account.
- Fields: `email` (unique), `passwordHash` (bcrypt), `firstName`, `lastName`, `phone?`, `role`, `isActive` (default true), timestamps.
- Relations: `doctorProfile?`, patient appointments, symptom submissions, notifications, `calendarConnection?`, calendar OAuth states.
- Indexes: `email`, `role`.

**Specialisation**: `name` (unique), `description?`. Has many doctor profiles. Deleting one that doctors use fails (409).

**DoctorProfile**: one per DOCTOR user.
- Fields: `userId` (unique, FK User), `specialisationId` (FK), `qualifications` (text array), `bio?`, `consultationDurationMin` (default 30).
- Relations: working hours, leaves, appointments.
- Index: `specialisationId`.

**DoctorWorkingHour**: weekly schedule.
- Fields: `doctorProfileId` (FK), `dayOfWeek`, `startTime`, `endTime`, `isActive`.
- Unique: `(doctorProfileId, dayOfWeek)`, so one window per weekday.

**DoctorLeave**: leave records.
- Fields: `doctorProfileId` (FK), `startDate`, `endDate` (inclusive dates), `reason?`, `createdBy` (admin user id, no FK), `createdAt`.
- Index: `(doctorProfileId, startDate, endDate)`.
- Overlapping leave for the same doctor is rejected by the service under the doctor lock, not by a constraint.

### Booking

**SlotHold**: a temporary reservation.
- Fields: `doctorProfileId`, `patientId` (both without FK), `slotDate`, `slotStartTime`, `slotEndTime`, `expiresAt`, `createdAt`.
- Unique: `(doctorProfileId, slotDate, slotStartTime)`. Indexes: `expiresAt`, `patientId`.

**Appointment**
- Fields: `patientId` (FK User), `doctorProfileId` (FK), `slotDate`, `slotStartTime`, `slotEndTime`, `status` (default CONFIRMED), `cancellationReason?`, timestamps.
- Relations: `symptomSubmission?`, `preVisitSummary?`, `visitNote?`, `calendarEvents`, `reschedules`, `reminders`.
- Indexes: `patientId`, `(doctorProfileId, slotDate)`, `status`.
- Partial unique index `unique_confirmed_appointment` (migration `20260824081231_add_partial_unique_index`):

  ```sql
  CREATE UNIQUE INDEX "unique_confirmed_appointment"
    ON "Appointment" ("doctorProfileId", "slotDate", "slotStartTime")
    WHERE "status" = 'CONFIRMED';
  ```

**SymptomSubmission**: what the patient entered at booking.
- Fields: `appointmentId` (unique, FK), `patientId` (FK User), `symptoms` (text as submitted), `duration?`, `severity?`, `additionalNotes?`.

**AppointmentReschedule**: one row per successful reschedule.
- Fields: `appointmentId` (FK), `actorId` (no FK), `oldSlotDate`, `oldSlotStartTime`, `oldSlotEndTime`, `newSlotDate`, `newSlotStartTime`, `newSlotEndTime`, `createdAt`.
- Index: `appointmentId`.

### Clinical records and AI summaries

**PreVisitSummary**: AI triage summary for the doctor, one per appointment.
- Fields: `appointmentId` (unique, FK), `urgencyLevel?`, `chiefComplaint?`, `suggestedQuestions` (text array), `rawLlmResponse?`, `llmProvider?`, `isFailure` (default false), `errorMessage?`, `generatedAt`.

**VisitNote**: one per appointment.
- Fields: `appointmentId` (unique, FK), `doctorNotes`, `diagnosis?`, `followUpDate?`, timestamps.
- Relations: prescriptions, `postVisitSummary?`.

**Prescription**: `visitNoteId` (FK), `instructions?`, `createdAt`. A visit note can have several prescriptions.

**Medication**
- Fields: `prescriptionId` (FK), `name`, `dosage`, `frequency`, `duration`, `instructions?`, `startDate`, `endDate`, `isActive`.
- Index: `(isActive, endDate)`.

**MedicationReminder**: one row per generated dose reminder.
- Fields: `medicationId` (FK), `patientId` (no FK), `scheduledDate`, `scheduledTime`, `notificationId?` (no FK).
- Unique: `(medicationId, scheduledDate, scheduledTime)`. Index: `(scheduledDate, scheduledTime)`.

**PostVisitSummary**: patient-friendly AI summary, one per visit note.
- Fields: `visitNoteId` (unique, FK), `patientExplanation?`, `medicationSchedule?`, `followUpSteps?`, `rawLlmResponse?`, `llmProvider?`, `isFailure`, `errorMessage?`, `generatedAt`.

### Notifications and reminders

**Notification**: in-app record and email outbox row.
- Fields: `userId` (FK), `type`, `subject`, `body`, `status` (default PENDING), `attempts` (default 0), `maxAttempts` (default 3), `lastAttemptAt?`, `sentAt?`, `readAt?`, `errorMessage?`, `referenceId?`, `referenceType?`, `createdAt`.
- Indexes: `(status, lastAttemptAt)`, `userId`, `(userId, readAt)`, `(userId, createdAt)`, `(referenceId, referenceType)`.

**AppointmentReminder**: tracks generated appointment reminders.
- Fields: `appointmentId` (FK), `userId` (the recipient, patient or doctor; no FK), `slotDate`, `slotStartTime`, `notificationId?` (no FK).
- Unique: `(appointmentId, userId, slotDate, slotStartTime)`. Index: `appointmentId`.

### Google Calendar

**CalendarOAuthState**: one-time state for the connect flow.
- Fields: `stateHash` (unique, SHA-256 of the state), `userId` (FK), `encryptedCodeVerifier` (PKCE verifier, encrypted), `expiresAt` (10 minutes), `consumedAt?`.
- Indexes: `userId`, `expiresAt`.

**CalendarConnection**: one per user.
- Fields: `userId` (unique, FK), `encryptedAccessToken`, `encryptedRefreshToken`, `tokenExpiry`, `calendarId?`, `isConnected`, `disconnectedReason?`, timestamps.

**CalendarEvent**: one per appointment and participant.
- Fields: `appointmentId` (FK), `userId` (no FK), `googleEventId?` (null until created), `syncStatus` (default PENDING), `lastSyncAt?`, `errorMessage?`, `retryCount`, timestamps.
- Unique: `(appointmentId, userId)`. Index: `syncStatus`.

## How the schema supports the workflows

### Double-booking protection
The partial unique index allows only one CONFIRMED appointment per doctor, date and start time. Cancelled rows leave the index, so the slot can be booked again. The index cannot detect overlapping ranges with different start times, for example 09:00-09:30 and 09:20-09:40, and there is no exclusion constraint. Overlaps are prevented in the service layer. Hold creation, confirmation, rescheduling and leave creation all take a per-doctor `pg_advisory_xact_lock` and check range overlap inside the same transaction. See [SYSTEM_DESIGN.md](../SYSTEM_DESIGN.md).

### SlotHold expiry
`expiresAt` is set to now plus `SLOT_HOLD_DURATION_MINUTES` (default 5).
- Every availability and conflict query ignores holds with `expiresAt <= NOW()`.
- Confirmation consumes a hold only with `DELETE ... WHERE "expiresAt" > NOW() RETURNING`.
- New hold creation deletes an expired hold with the same start time before inserting, so the unique key is not tripped.
- The `slot-hold-expiry` job deletes old rows. Correctness does not depend on it.

### Rescheduling
The appointment row is updated in place (same id, same doctor). The symptom submission, pre-visit summary and calendar events stay attached to it.
- An `AppointmentReschedule` row records the old and new slot.
- Unsent `AppointmentReminder` rows and their notifications for the old slot are deleted.
- Calendar events with a Google id move to `PENDING_UPDATE`.

### Leave records
Each leave stores the creating admin (`createdBy`). Creating leave sets affected CONFIRMED appointments to CANCELLED with `cancellationReason = "Doctor leave: <leaveId>"`, which links them back to the leave. Leave rows are never edited or deleted by the API.

### Pre-visit and post-visit summary storage
- Each summary table has one row per parent, enforced by a unique key on `appointmentId` or `visitNoteId`.
- A successful generation stores the validated fields, the raw model output (`rawLlmResponse`) and `llmProvider` (`mock`, `openai` or `gemini`).
- A failure stores `isFailure = true` and an `errorMessage`, and the clinical fields stay empty.
- No row yet means generation is still pending; the API then returns `{ status: "pending" }`.
- A successful pre-visit summary is never replaced.
- A post-visit summary is regenerated when a prescription is added. If that regeneration fails, the previous successful summary is kept.

### Notification delivery tracking
`Notification` is both the in-app inbox and the email outbox.
- `status`, `attempts`, `maxAttempts`, `lastAttemptAt`, `sentAt` and `errorMessage` track email delivery.
- `readAt` tracks in-app read state separately.
- `referenceId` and `referenceType` link a row to its source. Appointment notifications use `appointment` with the appointment id. Appointment reminders use `appointment_reminder` with the `AppointmentReminder` id.

### Calendar token encryption
Access and refresh tokens and the PKCE verifier are encrypted with AES-256-GCM before storage.
- The key is `CALENDAR_TOKEN_ENCRYPTION_KEY`: base64 that decodes to 32 bytes.
- The stored format is `v1:<iv>:<tag>:<ciphertext>`, with each part base64.
- The OAuth `state` is never stored in plain text, only its SHA-256 hash.
- If Google rejects a refresh with `invalid_grant`, the connection gets `isConnected = false` and a `disconnectedReason`.

### Reminder tracking
- **Appointment reminders.** Unique `(appointmentId, userId, slotDate, slotStartTime)`. At most one reminder per recipient per slot; a rescheduled slot gets a new pair. Each row and its notification are created together. The sender skips and deletes a reminder whose appointment is no longer CONFIRMED in that slot.
- **Medication reminders.** Unique `(medicationId, scheduledDate, scheduledTime)`. At most one reminder per dose time. `notificationId` links the row to the queued notification.
