CREATE TABLE IF NOT EXISTS "friend_chat" (
  "id" text PRIMARY KEY NOT NULL,
  "friendshipId" text NOT NULL,
  "lastMessageAt" timestamp,
  "createdAt" timestamp DEFAULT now() NOT NULL,
  "updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "friend_chat"
    ADD CONSTRAINT "friend_chat_friendshipId_friendship_id_fk"
    FOREIGN KEY ("friendshipId") REFERENCES "public"."friendship"("id")
    ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "friend_chat_friendshipId_unique"
  ON "friend_chat" ("friendshipId");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "friend_chat_last_message_idx"
  ON "friend_chat" ("lastMessageAt");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "friend_chat_message" (
  "id" text PRIMARY KEY NOT NULL,
  "chatId" text NOT NULL,
  "senderUserId" text NOT NULL,
  "kind" text DEFAULT 'text' NOT NULL,
  "body" text NOT NULL,
  "metadata" jsonb,
  "createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "friend_chat_message"
    ADD CONSTRAINT "friend_chat_message_chatId_friend_chat_id_fk"
    FOREIGN KEY ("chatId") REFERENCES "public"."friend_chat"("id")
    ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "friend_chat_message"
    ADD CONSTRAINT "friend_chat_message_senderUserId_user_id_fk"
    FOREIGN KEY ("senderUserId") REFERENCES "public"."user"("id")
    ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "friend_chat_message_chat_created_idx"
  ON "friend_chat_message" ("chatId", "createdAt");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "friend_chat_message_sender_idx"
  ON "friend_chat_message" ("senderUserId");