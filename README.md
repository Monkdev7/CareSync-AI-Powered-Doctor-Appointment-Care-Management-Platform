# CareSync: AI-Powered Doctor Appointment & Follow-up Management Platform

CareSync is a full-stack clinic appointment system with separate portals for patients, doctors and administrators. Patients find a doctor, hold and book a slot, and describe their symptoms. Doctors see an AI pre-visit summary, record visit notes and prescriptions, and patients receive an AI post-visit summary, medication reminders, email notifications and optional Google Calendar events.

It is a portfolio and demonstration project. All doctor profiles and patient records in the demo deployment are synthetic. It is not a medical device, makes no regulatory or compliance claims, and must not be used with real patient data.

## Live demo

| | URL |
|---|---|
| Web app | https://healthcare-web-jevt.onrender.com |
| API health check | https://healthcare-api-x70h.onrender.com/health |

Both run on Render's free plan and sleep when idle; the first request after a pause can take up to a minute. There are no public demo accounts.

## Problem and goals

Small clinics juggle double-booked slots, missed follow-ups and patients who forget what the doctor said. CareSync explores how far a small, well-structured system can go on these problems:

- Booking that stays correct under concurrent requests, doctor schedule changes and leave.
- Doctors who arrive at a visit already knowing why the patient booked.
- Patients who leave with a plain-language summary and medication reminders.
- Notifications and calendar updates that are reliable without making bookings depend on external services.
- AI features that are useful but can never block, decide or leak.

## Features

**Portals and access**
- Patient, doctor and administrator portals in one React app, each behind role-based routes.
- Email and password authentication with JWT; patients self-register, doctors are created by an administrator, and the first administrator is created by a one-time command.
- Role and ownership checks on every API route; deactivated accounts are rejected immediately.

**Doctors and scheduling**
- Doctor directory with specialisations, doctor profiles and active/inactive status.
- Weekly working hours and consultation length per doctor, managed by administrators.
- Doctor leave: creating it cancels the affected appointments and notifies the patients.

**Appointments**
- Live availability generated from working hours, existing appointments, active holds and leave.
- Five-minute slot hold, then confirmation with symptoms.
- Cancellation by patient or doctor, and rescheduling by the patient.
- Concurrency protection: a per-doctor PostgreSQL advisory lock, time-range overlap checks and a partial unique index on confirmed appointments ([SYSTEM_DESIGN.md](SYSTEM_DESIGN.md)).

**Clinical follow-up**
- Visit notes (completing the appointment) and prescriptions with structured medication frequencies.
- Patient medication list with daily schedule and latest reminder status.
- Medication and appointment reminders.

**AI summaries**
- Pre-visit summary for the doctor: urgency hint, chief complaint and three suggested questions.
- Post-visit summary for the patient in plain language.
- Providers: mock, OpenAI or Google Gemini, with prompt-injection-resistant prompts, Zod validation and stored failures. Gemini is restricted to allowlisted synthetic patients ([below](#gemini-synthetic-data-only)).

**Notifications and integrations**
- In-app notifications with unread count, plus email through a transactional outbox with retries.
- Email providers: Gmail API, Resend, SMTP or mock.
- Google Calendar: patients and doctors connect their own calendars; appointments are created, updated and removed by a sync job.
- Background jobs (hold expiry, reminders, email delivery, calendar sync) run in the API process or as a one-shot runner scheduled by GitHub Actions.

## Technology

| Area | Technology (from the package manifests) |
|---|---|
| Monorepo | pnpm workspaces (`pnpm@10.11.0`), Node.js 20+ |
| API | Fastify 5, TypeScript 5.8, Zod 3, `@fastify/cors` |
| Database | PostgreSQL 16 (Docker for local development), Prisma 6 |
| Auth | `jsonwebtoken`, `bcrypt` |
| Email | Nodemailer (SMTP); Gmail API and Resend over native `fetch` |
| AI | OpenAI Chat Completions and Gemini `generateContent` over native `fetch` (no SDKs) |
| Web | React 19, React Router 7, Vite 6, `lucide-react` |
| Tests | `tsx` test scripts with assertions |
| Hosting and jobs | Render (blueprint in `render.yaml`), GitHub Actions |

## Architecture

```mermaid
flowchart LR
  Browser["Browser<br/>React SPA (apps/web)"]
  API["Fastify API<br/>(apps/api)"]
  DB[("PostgreSQL")]
  LLM["Gemini / OpenAI"]
  Runner["Job runner<br/>(GitHub Actions or in-process)"]
  Mail["Gmail API / Resend / SMTP"]
  Cal["Google Calendar API"]
  OAuth["Google OAuth"]

  Browser -- "HTTPS JSON + JWT" --> API
  API -- "Prisma" --> DB
  API -- "summaries, after commit" --> LLM
  Browser -- "consent" --> OAuth
  OAuth -- "callback with code" --> API
  Runner -- "reads outbox and sync queue" --> DB
  Runner -- "email delivery" --> Mail
  Runner -- "event create / update / delete" --> Cal
```

Business operations run in single database transactions and record their side effects as `Notification` and `CalendarEvent` rows; jobs deliver them later. Details: [ARCHITECTURE.md](ARCHITECTURE.md).

## Repository structure

```
apps/
  api/                     @healthcare/api
    src/                   modules: auth, users, specialisations, doctors, availability,
                           appointments, visits, leaves, medications, notifications,
                           calendar, llm, jobs, scheduling, scripts, config
    prisma/                schema.prisma, migrations/, seed.ts
    tests/                 API test suites
  web/                     @healthcare/web
    src/                   pages/{patient,doctor,admin}, components/, context/, api.ts
    tests/                 frontend test suites
docs/
  API.md                   endpoint reference
  DATABASE.md              schema reference
.github/workflows/         caresync-background-jobs.yml (scheduled job runner)
ARCHITECTURE.md            technical architecture
SYSTEM_DESIGN.md           concurrency, leave, holds, notification failures
render.yaml                Render blueprint
docker-compose.yml         local PostgreSQL
.env.example               environment variables with placeholders
```

## Getting started

### Prerequisites

- Node.js 20 or newer
- pnpm 10 (`corepack enable` installs the pinned version)
- Docker, for the local PostgreSQL container (or any reachable PostgreSQL)

### Local setup

```bash
pnpm install
docker compose up -d                 # PostgreSQL 16 on localhost:5432, database healthcare_db
cp .env.example apps/api/.env        # then set JWT_SECRET; the other defaults work locally
pnpm db:migrate                      # apply migrations (prisma migrate dev)
pnpm db:seed                         # development demo data
pnpm dev:api                         # API on http://localhost:3000
pnpm dev:web                         # web app on http://localhost:5173
```

The Vite dev server proxies `/api` to `http://localhost:3000`, so `VITE_API_URL` is only needed for production builds. With the default `.env`, emails go to the mock sender, summaries come from the mock LLM, and Google Calendar is off.

The seed creates specialisations, two doctors with working hours, three patients and an administrator, all with non-deliverable demo addresses, and prints their development passwords. It refuses to run when `NODE_ENV=production`.

### Commands

Root scripts:

| Command | Does |
|---|---|
| `pnpm dev:api` / `pnpm dev:web` | API with `tsx watch` / Vite dev server |
| `pnpm build:api` / `pnpm build:web` | Compile the API to `apps/api/dist` / type-check and build the web app to `apps/web/dist` |
| `pnpm typecheck` | `tsc --noEmit` in every package that defines it (the API) |
| `pnpm db:migrate` | `prisma migrate dev` |
| `pnpm db:seed` | Seed development data |
| `pnpm db:generate` | Generate the Prisma client |
| `pnpm db:validate` | Validate `schema.prisma` |
| `pnpm db:reset` | Drop and recreate the local database (destructive) |
| `pnpm db:test` | Database constraint tests |

Package scripts:

| Command | Does |
|---|---|
| `pnpm --filter @healthcare/api start` | Run the compiled API (`node dist/src/index.js`) |
| `pnpm --filter @healthcare/api db:migrate:deploy` | `prisma migrate deploy` (production migrations) |
| `pnpm --filter @healthcare/api bootstrap:admin` | Create the first administrator (see below) |
| `pnpm --filter @healthcare/api jobs:run-once` | Run one background-job cycle (requires a build) |
| `pnpm --filter @healthcare/api test` | Every API test suite |
| `pnpm --filter @healthcare/api typecheck` | `tsc --noEmit` |
| `pnpm --filter @healthcare/web dev` | Vite dev server |
| `pnpm --filter @healthcare/web build` | `tsc` and `vite build` |
| `pnpm --filter @healthcare/web preview` | Preview the production build |
| `pnpm --filter @healthcare/web test` | Every frontend test suite |

Single test suites are listed as `test:*` scripts in each package's `package.json` (see [Testing](#testing)).

### Environment variables

Copy [.env.example](.env.example) to `apps/api/.env`. It lists every variable the API reads, with placeholders and comments; [ARCHITECTURE.md](ARCHITECTURE.md#11-configuration) has the full table. The essentials:

- `DATABASE_URL`, `JWT_SECRET` (16+ characters) and, in production, `FRONTEND_URL`.
- `EMAIL_PROVIDER` (`mock`, `smtp`, `resend` or `gmail`) and that provider's settings.
- `LLM_PROVIDER` (`mock`, `openai` or `gemini`); production must set it explicitly.
- The four Google Calendar variables, all or none.
- `BACKGROUND_JOBS_MODE` (`in-process` or `external`).

The web app reads only `VITE_API_URL` at build time. Never commit `.env` files; `.gitignore` excludes them.

### Database and migrations

The schema is `apps/api/prisma/schema.prisma` (20 models, documented in [docs/DATABASE.md](docs/DATABASE.md)). Migrations are in `apps/api/prisma/migrations/`; `20260824081231_add_partial_unique_index` is hand-written SQL for the partial unique index on confirmed appointments.

- Development: `pnpm db:migrate`.
- Production: `pnpm --filter @healthcare/api db:migrate:deploy` (`prisma migrate deploy`). The Render build runs it.

### First administrator

A new database has no users. After migrations and `pnpm --filter @healthcare/api build`, run once against the target database:

```bash
read -rs BOOTSTRAP_ADMIN_PASSWORD && export BOOTSTRAP_ADMIN_PASSWORD   # keeps it out of shell history
BOOTSTRAP_ADMIN_EMAIL='admin@your-domain.example' \
BOOTSTRAP_ADMIN_FIRST_NAME='Ada' \
BOOTSTRAP_ADMIN_LAST_NAME='Admin' \
pnpm --filter @healthcare/api bootstrap:admin
unset BOOTSTRAP_ADMIN_PASSWORD
```

`DATABASE_URL` must point at the target database. The command creates exactly one ADMIN and changes nothing if an administrator already exists or the email is taken; it never prints the password or hash. The password must be 8-128 characters with an uppercase letter, a lowercase letter and a digit. Keep the `BOOTSTRAP_ADMIN_*` values out of `render.yaml`, `.env` files and source control.

## Testing

Tests are `tsx` scripts with assertions; there is no test framework.

```bash
pnpm --filter @healthcare/api test        # every API suite in sequence
pnpm --filter @healthcare/api typecheck
pnpm --filter @healthcare/web test        # every frontend suite
pnpm --filter @healthcare/web build       # tsc + vite build
```

Each suite is also a `test:*` script in its package's `package.json`, for example `pnpm --filter @healthcare/api test:slot-overlap`, `pnpm --filter @healthcare/api test:gemini-provider`, `pnpm --filter @healthcare/api test:cors` or `pnpm --filter @healthcare/web test:booking-availability`. `test:calendar-e2e` exists separately and is not part of `test`.

- Most API suites need the local PostgreSQL from `docker compose` with migrations applied. They create their own fixtures and do not need the seed. Some suites are database-free and use fake clients.
- Email, LLM and Google calls go to mock providers or stubbed `fetch`; keep `EMAIL_PROVIDER=mock` and `LLM_PROVIDER=mock` in the `.env` you test with.
- The `appointments`, `integration`, `calendar-e2e`, `llm` and `visits` suites delete **all** slot holds in their database. Run tests only against a local development database.

## Deployment

The demo runs on Render from the `render.yaml` blueprint: a PostgreSQL database, the API as a Node web service (build runs `prisma generate`, `tsc` and `prisma migrate deploy`; health check `/health`), and the web app as a static site built with `VITE_API_URL`. Auto-deploy is off; deploys are manual.

The blueprint only sets `NODE_ENV`, `DATABASE_URL`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `LLM_PROVIDER=mock`, `FRONTEND_URL` and `SLOT_HOLD_DURATION_MINUTES`. The demo's email (Gmail API), LLM (Gemini), Google Calendar and `BACKGROUND_JOBS_MODE=external` settings are set in the Render dashboard.

Because free Render services sleep, background jobs run externally: `.github/workflows/caresync-background-jobs.yml` builds the API and runs `pnpm --filter @healthcare/api jobs:run-once` (hold expiry, reminders, email delivery, calendar sync), on a 10-minute cron or manually. Every run is skipped unless the repository variable `CARESYNC_JOBS_ENABLED` is `true`; the required repository secrets are listed in [ARCHITECTURE.md](ARCHITECTURE.md#10-background-jobs). Never run in-process and external jobs against the same database.

## Gemini: synthetic data only

The Gemini free tier may use submitted content to improve Google's products. **Real patient information must not be sent to it.**

With `LLM_PROVIDER=gemini` the API refuses to start unless `GEMINI_API_KEY` is set, `GEMINI_SYNTHETIC_DATA_ONLY=true`, and `GEMINI_ALLOWED_PATIENT_IDS` lists at least one valid patient user UUID. Before any request is built, the provider checks that the patient is on the allowlist; anyone else gets a stored failed summary, nothing is sent, and there is no fallback to another provider. The allowlist only proves an id was listed: keeping it to synthetic accounts is the operator's responsibility.

## Security

- Passwords hashed with bcrypt; JWT authentication; role and ownership checks on every route.
- Google Calendar tokens and PKCE verifiers encrypted with AES-256-GCM; OAuth state stored only as a hash.
- Request logs omit query strings, so OAuth codes and state are never logged; provider errors are reduced to status codes and short identifiers.
- CORS limited to the configured web origin.
- Configuration validated at startup; partial or unsafe configurations (for example the mock email sender in production) are refused.
- Secrets live only in environment variables and GitHub secrets; `.env.example` contains placeholders only.
- Not implemented: rate limiting, audit logging of reads, and any regulatory compliance work. Do not store real patient data in this system.

## Project status

The project is at its demonstration milestone; no further feature development is planned.

| Area | Status |
|---|---|
| Automated tests | API and web suites pass locally against mock providers and stubbed HTTP |
| Production deployment | Web app and API deployed on Render; first administrator created with `bootstrap:admin` |
| Demo data | Synthetic doctor profiles and a synthetic patient |
| AI summaries | Gemini pre-visit and post-visit summaries verified in production for an allowlisted synthetic patient |
| Email | Gmail API delivery verified in production |
| Google Calendar | OAuth connection and baseline event creation verified; event updates and deletions have not been verified in production |
| Background jobs | Manual run of the GitHub Actions runner verified; recurring scheduling is currently disabled (`CARESYNC_JOBS_ENABLED` is not `true`) |

### Known limitations

- Free hosting: services sleep when idle, and the free database expires and must then be recreated, migrated and bootstrapped.
- While scheduling is disabled, emails, reminders and calendar changes are processed only when the runner is started manually. When enabled, they can lag by about 10 minutes, and GitHub may delay scheduled runs.
- Failed notifications stop after 3 attempts and are only visible in the database; there is no admin screen for them.
- AI summaries run in the API process without a queue; failed pre-visit summaries are not retried automatically.
- With Gemini selected, patients outside the allowlist get failed summaries by design.
- Specialisation management and general user activation are API-only (no admin screens).
- All times use one clinic time zone; there is no per-user time zone.
- No rate limiting.

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): architecture, integrations, jobs, configuration and deployment in detail.
- [SYSTEM_DESIGN.md](SYSTEM_DESIGN.md): double-booking prevention, doctor leave conflicts, slot holds and notification failure handling.
- [docs/API.md](docs/API.md): every endpoint with roles, parameters, responses and errors.
- [docs/DATABASE.md](docs/DATABASE.md): every model, index and constraint.

## License

No license has been specified for this repository.
