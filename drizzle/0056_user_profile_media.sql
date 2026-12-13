-- Player-owned photos/videos on public profiles (separate from coach gallery).
CREATE TABLE IF NOT EXISTS "user_profile_media" (
  "id" text PRIMARY KEY NOT NULL,
  "userId" text NOT NULL,
  "kind" text NOT NULL,
  "mediaUrl" text NOT NULL,
  "thumbUrl" text,
  "durationSec" integer,
  "sortOrder" integer DEFAULT 0 NOT NULL,
  "createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "user_profile_media"
    ADD CONSTRAINT "user_profile_media_userId_user_id_fk"
    FOREIGN KEY ("userId") REFERENCES "public"."user"("id")
    ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_profile_media_user_created_idx"
  ON "user_profile_media" ("userId", "createdAt");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_profile_media_user_sort_idx"
  ON "user_profile_media" ("userId", "sortOrder");
