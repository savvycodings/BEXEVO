-- Coach create-profile fields shown on public CoachDetail for other users.
ALTER TABLE "user_profile"
  ADD COLUMN IF NOT EXISTS "coachExperienceKey" text;

ALTER TABLE "user_profile"
  ADD COLUMN IF NOT EXISTS "coachCertifications" text[] NOT NULL DEFAULT '{}';

ALTER TABLE "user_profile"
  ADD COLUMN IF NOT EXISTS "coachAvailableOnline" boolean NOT NULL DEFAULT true;
