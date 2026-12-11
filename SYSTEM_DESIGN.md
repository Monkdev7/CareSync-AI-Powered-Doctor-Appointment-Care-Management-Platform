# CareSync System Design

## 1. Double-booking prevention

Every operation that claims a doctor's time runs in one transaction that first takes a per-doctor advisory lock:

```sql
SELECT pg_advisory_xact_lock(72410001, hashtext(<doctorProfileId>))
```

The lock (`lockDoctorSlots`, `apps/api/src/availability/availability.service.ts`) is held until commit or rollback. Hold creation, confirmation, rescheduling and leave creation all take it, so one doctor's requests run one at a time.

Under the lock, availability is checked by time range, not by start time. A candidate slot conflicts with a CONFIRMED appointment or an unexpired hold when:

```
existingStart < candidateEnd AND existingEnd > candidateStart
```

So after a duration change, a 30-minute booking at 09:00 still blocks a new 20-minute slot at 09:20. The slot must also be on the doctor's current grid (working hours, duration, no leave).

As a second guard, the partial unique index `unique_confirmed_appointment` on `Appointment (doctorProfileId, slotDate, slotStartTime) WHERE status = 'CONFIRMED'` rejects two confirmed appointments with the same start time. It does not cover overlapping ranges with different start times; there is no database exclusion constraint, so overlap safety depends on the advisory lock and the range check. Cancelled appointments leave the index, so their slots can be rebooked.

Lock order is the same everywhere: the doctor lock first, then row locks (`SELECT ... FOR UPDATE` on appointments). Rescheduling therefore locks the doctor before the appointment row, avoiding deadlocks with leave creation.

## 2. Doctor leave conflict handling

`POST /api/doctors/:doctorId/leave` (admin only) runs one transaction:

1. Take the doctor's advisory lock.
2. Reject with 409 if the new date range overlaps an existing leave for that doctor.
3. Insert the `DoctorLeave` row.
4. Lock the doctor's CONFIRMED appointments in the range with `FOR UPDATE`, re-read them, and set them to CANCELLED with reason `Doctor leave: <leaveId>`. Rows cancelled concurrently no longer match and are skipped.
5. Insert one PENDING `DOCTOR_LEAVE` notification per affected patient.
6. Queue calendar removal: events with a Google id become `PENDING_DELETE`, events never created become `DELETED`.
7. Delete every slot hold for the doctor in the leave period.

Because bookings take the same lock, none can slip in during leave creation. Availability returns no slots on leave dates, and confirmation re-checks leave.

## 3. Slot hold mechanism

`POST /api/appointments/hold` creates a `SlotHold` that expires after `SLOT_HOLD_DURATION_MINUTES` (default 5). Under the doctor lock it checks the grid and overlap, deletes any expired hold with the same start time, and inserts the hold. A unique key on `(doctorProfileId, slotDate, slotStartTime)` backs this up.

`POST /api/appointments/confirm` reads the hold's doctor, takes that doctor's lock, and consumes the hold with:

```sql
DELETE FROM "SlotHold" WHERE id = $1 AND "patientId" = $2 AND "expiresAt" > NOW() RETURNING ...
```

Zero rows means the hold expired, was used, or belongs to someone else (409 `HOLD_EXPIRED`). The transaction then re-checks overlap and leave, and inserts the appointment, symptom submission, two calendar events (patient and doctor) and two booking notifications.

Expired holds never block anything because every check filters on `expiresAt > NOW()`. The `slot-hold-expiry` job only removes old rows.

Rescheduling consumes a hold for the new slot the same way, revalidates it, updates the appointment in place and records an `AppointmentReschedule` row.

## 4. Notification failure handling

Notifications use an outbox: each business transaction inserts PENDING `Notification` rows, so a notification exists only if its operation committed. No email is sent inside a transaction.

The `notification-sender` job (`processPendingNotifications`) takes up to 50 rows that are PENDING with no attempts, or FAILED with fewer than 3 attempts whose backoff has passed. The backoff is `2^attempts × 60 s`: a retry 2 minutes after the first failure and 4 minutes after the second.

- Success: status SENT, `sentAt`, `attempts` and `lastAttemptAt` are set. SENT rows are never picked up again.
- Failure: status FAILED, `attempts` incremented, `lastAttemptAt` and `errorMessage` stored. After the third failed attempt the row stays FAILED permanently.

Every attempt uses the key `caresync-notification-<id>`. Resend receives it as an `Idempotency-Key` header; Gmail messages carry it in `Message-ID` and `X-CareSync-Notification-ID`. A queued appointment reminder is discarded unless its appointment is still CONFIRMED in the same slot.

There is no admin screen or API for failed notifications; permanently failed rows can only be inspected in the database.

With `BACKGROUND_JOBS_MODE=in-process` (production default) the API runs the jobs every 30 seconds. With `external` it starts no timers, and the GitHub Actions workflow runs `jobs:run-once` every 10 minutes once enabled. Only one mode may run against a database.

## 5. Gemini privacy

Gemini's free tier may receive synthetic data only. Each request requires `GEMINI_SYNTHETIC_DATA_ONLY=true` and an allowlisted patient UUID; otherwise nothing is sent, the summary fails, and no other provider is tried.
