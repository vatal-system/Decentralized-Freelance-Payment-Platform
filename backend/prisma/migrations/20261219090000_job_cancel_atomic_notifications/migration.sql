-- Issue #443: atomic job cancellation and applicant notifications

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'JOB_CANCELLED';

ALTER TABLE "User" ADD COLUMN "notifyOnCancellation" BOOLEAN NOT NULL DEFAULT false;
