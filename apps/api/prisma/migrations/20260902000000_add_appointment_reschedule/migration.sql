-- Appointment rescheduling support.
-- New enum values are not referenced elsewhere in this migration.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'APPOINTMENT_RESCHEDULED';
ALTER TYPE "CalendarSyncStatus" ADD VALUE IF NOT EXISTS 'PENDING_UPDATE';

-- CreateTable
CREATE TABLE "AppointmentReschedule" (
    "id" TEXT NOT NULL,
    "appointmentId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "oldSlotDate" DATE NOT NULL,
    "oldSlotStartTime" TEXT NOT NULL,
    "oldSlotEndTime" TEXT NOT NULL,
    "newSlotDate" DATE NOT NULL,
    "newSlotStartTime" TEXT NOT NULL,
    "newSlotEndTime" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppointmentReschedule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AppointmentReschedule_appointmentId_idx" ON "AppointmentReschedule"("appointmentId");

-- AddForeignKey
ALTER TABLE "AppointmentReschedule" ADD CONSTRAINT "AppointmentReschedule_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
