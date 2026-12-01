# CareSync — AI-Powered Healthcare Appointment & Follow-up Manager

Full-stack healthcare appointment platform with role-based portals (Patient, Doctor, Admin), AI-powered pre/post-visit summaries, double-booking prevention, notification outbox, and Google Calendar integration.

## Quick Start

```bash
# Prerequisites: Node.js 20+, pnpm 9+, Docker
pnpm install
docker compose up -d         # PostgreSQL
cp .env.example apps/api/.env
pnpm db:migrate              # Apply migrations
pnpm db:seed                 # Seed development data
pnpm dev:api                 # http://localhost:3000
cd apps/web && pnpm dev      # http://localhost:5173
```

## Architecture (System Design)

**Stack:** Node.js + Fastify + TypeScript + Prisma + PostgreSQL + React + Vite

**Double-Booking Prevention:** PostgreSQL partial unique index `WHERE status = 'CONFIRMED'` guarantees at most one confirmed appointment per doctor/date/time slot. Application-level availability checks provide early rejection; the database constraint is the authoritative last line of defense. Cancelled appointments do not block rebooking.

**Slot Hold Mechanism:** A 5-minute `SlotHold` (enforced by DB unique constraint `doctorProfileId + slotDate + slotStartTime`) temporarily reserves a slot while the patient fills symptoms. Confirmation atomically DELETEs the hold (`WHERE expiresAt > NOW()`) and INSERTs the appointment in one transaction. Expired holds are cleaned by a background job and ignored by availability queries.

**Doctor Leave Conflict Handling:** When admin creates leave, a transaction: (1) creates the leave record, (2) cancels all CONFIRMED appointments in the range, (3) creates PENDING notification records for affected patients, (4) releases any active slot holds. Availability returns zero slots for leave dates.

**Notification Reliability (Outbox Pattern):** Notification rows are created inside business transactions (same COMMIT as appointments/cancellations). A sender job picks up PENDING notifications, attempts email delivery, marks SENT on success or FAILED with exponential backoff (2^attempts × 60s). After `maxAttempts` (3), stays FAILED for admin review. Already-SENT notifications are never reprocessed.

**LLM Failure Handling:** Pre-visit and post-visit summaries are generated asynchronously after booking/prescription creation. LLM failure never blocks any user operation. Failed summaries store `isFailure: true` with the error. Output is validated with Zod schemas before persistence. A mock provider enables testing without real API keys.

**Calendar Synchronization:** `CalendarEvent` rows (PENDING) are created in the booking transaction. A background sync job processes them using the CalendarProvider abstraction. Success stores `googleEventId` + SYNCED status. Failure stores error + FAILED. Calendar failure never affects appointment state.

**Background Jobs:** Single-instance deployment with idempotent jobs (slot hold expiry, notification sender, calendar sync, medication reminders). All use DB state checks to prevent duplicate processing.

## API Endpoints

| Method | Path | Access | Purpose |
|--------|------|--------|---------|
| POST | /api/auth/register | Public | Patient registration |
| POST | /api/auth/login | Public | Login (all roles) |
| GET | /api/users/me | Auth | Current profile |
| PATCH | /api/users/:id/status | Admin | Activate/deactivate user |
| GET/POST/PATCH/DEL | /api/specialisations | Auth/Admin | Specialisation CRUD |
| POST | /api/doctors | Admin | Create doctor (atomic) |
| GET | /api/doctors | Auth | List/filter doctors |
| GET | /api/doctors/:id | Auth | Doctor detail |
| PUT | /api/doctors/:id/working-hours | Admin | Set working hours |
| GET | /api/doctors/:id/availability?date= | Auth | Dynamic slot availability |
| POST | /api/doctors/:id/leave | Admin | Create leave (cancels conflicts) |
| POST | /api/appointments/hold | Patient | 5-min slot hold |
| POST | /api/appointments/confirm | Patient | Confirm with symptoms |
| GET | /api/appointments | Auth | List own appointments |
| GET | /api/appointments/:id | Owner | Appointment detail |
| GET | /api/appointments/:id/pre-summary | Doctor | AI pre-visit summary |
| POST | /api/appointments/:id/visit-note | Doctor | Create visit note |
| POST | /api/appointments/:id/prescription | Doctor | Create prescription |
| GET | /api/appointments/:id/post-summary | Patient/Doctor | AI post-visit summary |

## Database Schema

17 models: User, Specialisation, DoctorProfile, DoctorWorkingHour, DoctorLeave, SlotHold, Appointment, SymptomSubmission, PreVisitSummary, VisitNote, Prescription, Medication, MedicationReminder, PostVisitSummary, Notification, CalendarConnection, CalendarEvent.

Critical constraint: `CREATE UNIQUE INDEX "unique_confirmed_appointment" ON "Appointment" ("doctorProfileId","slotDate","slotStartTime") WHERE "status" = 'CONFIRMED'` — implemented via custom Prisma migration.

## LLM Prompts

**Pre-visit:** Receives symptoms/duration/severity → returns `{urgencyLevel, chiefComplaint, suggestedQuestions[3]}`. Validated with Zod. Mock provider returns deterministic output for testing.

**Post-visit:** Receives doctor notes/diagnosis/medications → returns `{patientExplanation, medicationSchedule, followUpSteps}`. Provider selected via `LLM_PROVIDER` env var (mock/openai).

## Google Calendar Setup

1. Create Google Cloud project with Calendar API enabled
2. Create OAuth 2.0 credentials (Web application type)
3. Set redirect URI to `http://localhost:3000/api/v1/calendar/callback`
4. Configure: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`
5. The CalendarProvider abstraction uses OAuth access tokens to create/manage events

## Email Configuration

Uses Nodemailer SMTP. Configure: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `EMAIL_FROM`. For development, use Mailtrap or similar. Mock sender is used when SMTP is not configured.

## Environment Variables

See `.env.example` for all variables with descriptions.

## First administrator

Production never runs the demo seed (it refuses when `NODE_ENV=production`), so a new database has no users. Create the first administrator once, by hand, with the bootstrap command. It is never run by the build, migrations, startup or the seed, and there is no HTTP endpoint for it.

The command creates exactly one `ADMIN` user. It refuses (exit code 1, nothing changed) if any administrator already exists or if the email already belongs to any user: existing accounts are never overwritten, reset or promoted. Email and password follow the same rules as registration (password: 8-128 characters with an uppercase letter, a lowercase letter and a digit). It never prints the password, a hash or the email.

Required variables (set them only for this one command; do not put them in `render.yaml`, `.env.example` or source control):

| Variable | Purpose |
|---|---|
| `BOOTSTRAP_ADMIN_EMAIL` | Login email |
| `BOOTSTRAP_ADMIN_PASSWORD` | Initial password (choose a strong, unique one) |
| `BOOTSTRAP_ADMIN_FIRST_NAME` | First name (required by the user record) |
| `BOOTSTRAP_ADMIN_LAST_NAME` | Last name (required by the user record) |

Run it against the target database, after migrations have been applied and the API has been built. In a Render shell for the API service (where `DATABASE_URL` is already set, and the build has produced `apps/api/dist`):

```bash
BOOTSTRAP_ADMIN_EMAIL='admin@your-domain.example' \
BOOTSTRAP_ADMIN_FIRST_NAME='Ada' \
BOOTSTRAP_ADMIN_LAST_NAME='Admin' \
pnpm --filter @healthcare/api bootstrap:admin
```

Render's Shell tab is not available on every plan. If it is not, run the same command from a local checkout after `pnpm --filter @healthcare/api build`, with `DATABASE_URL` set to the database's external connection string for that single command (treat it as a secret and do not save it to a file).

Enter the password without leaving it in shell history: run `read -rs BOOTSTRAP_ADMIN_PASSWORD && export BOOTSTRAP_ADMIN_PASSWORD` first, then the command above, then `unset BOOTSTRAP_ADMIN_PASSWORD`. The command runs the compiled file (`node dist/src/scripts/bootstrap-admin.js`), so `tsx` is not needed. After "Administrator account created", sign in, change the password if it was shared, and make sure no `BOOTSTRAP_ADMIN_*` variable remains in any saved environment.

## Running Tests

```bash
pnpm --filter @healthcare/api test        # All 198 assertions
pnpm --filter @healthcare/api typecheck   # TypeScript
pnpm --filter @healthcare/api db:test     # DB constraints only
```

## Project Structure

```
apps/api/src/
  auth/          — JWT, bcrypt, RBAC middleware
  users/         — Profile management
  specialisations/ — Specialisation CRUD
  doctors/       — Doctor profiles, working hours
  availability/  — Dynamic slot generation
  appointments/  — Hold, confirm, list
  visits/        — Visit notes, prescriptions
  leaves/        — Doctor leave management
  llm/           — LLM provider abstraction, pre/post summaries
  notifications/ — Email sender, outbox processor
  calendar/      — Calendar provider, sync processor
  jobs/          — Background job registry
apps/web/src/    — React frontend (Patient/Doctor/Admin portals)
```
