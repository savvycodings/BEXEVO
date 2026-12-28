CREATE TABLE IF NOT EXISTS "coach_student_invite" (
  "id" text PRIMARY KEY NOT NULL,
  "coachUserId" text NOT NULL,
  "studentUserId" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "createdAt" timestamp DEFAULT now() NOT NULL,
  "respondedAt" timestamp
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "coach_student_invite"
    ADD CONSTRAINT "coach_student_invite_coachUserId_user_id_fk"
    FOREIGN KEY ("coachUserId") REFERENCES "public"."user"("id")
    ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "coach_student_invite"
    ADD CONSTRAINT "coach_student_invite_studentUserId_user_id_fk"
    FOREIGN KEY ("studentUserId") REFERENCES "public"."user"("id")
    ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "coach_student_invite_pair_idx"
  ON "coach_student_invite" ("coachUserId", "studentUserId");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "coach_student_invite_student_idx"
  ON "coach_student_invite" ("studentUserId", "status");
