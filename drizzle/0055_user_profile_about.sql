-- Short public bio on user profiles (players + coaches).
ALTER TABLE "user_profile"
  ADD COLUMN IF NOT EXISTS "about" text;
