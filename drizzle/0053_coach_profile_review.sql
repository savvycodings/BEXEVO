CREATE TABLE IF NOT EXISTS "coach_profile_review" (
  "id" text PRIMARY KEY NOT NULL,
  "coachUserId" text NOT NULL,
  "authorUserId" text NOT NULL,
  "stars" integer NOT NULL,
  "body" text NOT NULL,
  "trainedAt" timestamp,
  "clubLabel" text,
  "createdAt" timestamp DEFAULT now() NOT NULL,
  "updatedAt" timestamp DEFAULT now() NOT NULL
);

DO $$ BEGIN
  ALTER TABLE "coach_profile_review"
    ADD CONSTRAINT "coach_profile_review_coachUserId_user_id_fk"
    FOREIGN KEY ("coachUserId") REFERENCES "user"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  ALTER TABLE "coach_profile_review"
    ADD CONSTRAINT "coach_profile_review_authorUserId_user_id_fk"
    FOREIGN KEY ("authorUserId") REFERENCES "user"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "coach_profile_review_author_coach_idx"
  ON "coach_profile_review" ("coachUserId", "authorUserId");

CREATE INDEX IF NOT EXISTS "coach_profile_review_coach_created_idx"
  ON "coach_profile_review" ("coachUserId", "createdAt");
