import { randomUUID } from "crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import fs from "fs";
import path from "path";
import {
  coachPlaylistVideo,
  coachSentVideo,
  coachStudent,
  db,
  techniqueVideo,
  user,
  userNotification,
} from "../db";

let tableReady: Promise<void> | null = null;

/** Creates the playlist table once if the database has not been migrated yet. */
export function ensureCoachPlaylistTable(): Promise<void> {
  if (!tableReady) {
    tableReady = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS "coach_playlist_video" (
          "id" text PRIMARY KEY NOT NULL,
          "coachUserId" text NOT NULL REFERENCES "user"("id") ON DELETE cascade,
          "techniqueVideoId" text NOT NULL REFERENCES "technique_video"("id") ON DELETE cascade,
          "category" text,
          "strokePreset" text,
          "shotLabel" text,
          "difficulty" integer NOT NULL DEFAULT 50,
          "createdAt" timestamp DEFAULT now() NOT NULL
        )
      `);
      await db.execute(sql`
        CREATE INDEX IF NOT EXISTS "coach_playlist_video_coach_created_idx"
          ON "coach_playlist_video" ("coachUserId", "createdAt")
      `);
      await db.execute(sql`
        CREATE UNIQUE INDEX IF NOT EXISTS "coach_playlist_video_video_idx"
          ON "coach_playlist_video" ("techniqueVideoId")
      `);
    })().catch((e) => {
      tableReady = null;
      throw e;
    });
  }
  return tableReady;
}

export function parseDifficulty(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

type PlaylistRow = typeof coachPlaylistVideo.$inferSelect;

export function playlistVideoForClient(row: PlaylistRow) {
  return {
    id: row.id,
    coachUserId: row.coachUserId,
    techniqueVideoId: row.techniqueVideoId,
    videoPath: `/technique/video/${row.techniqueVideoId}`,
    category: row.category,
    strokePreset: row.strokePreset,
    shotLabel: row.shotLabel,
    difficulty: row.difficulty,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function isCoachStudent(coachUserId: string, studentUserId: string): Promise<boolean> {
  const link = await db.query.coachStudent.findFirst({
    where: (cs, { and: _and, eq: _eq }) =>
      _and(_eq(cs.coachUserId, coachUserId), _eq(cs.studentUserId, studentUserId)),
  });
  return !!link;
}

/** Saves one playlist video and sends it to every current student of the coach. */
export async function createPlaylistVideo(opts: {
  coachUserId: string;
  uploadRoot: string;
  file: Express.Multer.File;
  category: string | null;
  strokePreset: string | null;
  shotLabel: string | null;
  difficulty: number;
}) {
  await ensureCoachPlaylistTable();
  const { coachUserId, uploadRoot, file, category, strokePreset, shotLabel, difficulty } = opts;
  if (!fs.existsSync(uploadRoot)) fs.mkdirSync(uploadRoot, { recursive: true });

  const videoId = randomUUID();
  const ext = file.mimetype === "video/quicktime" ? ".mov" : ".mp4";
  const filePath = path.join(uploadRoot, `${videoId}${ext}`);
  await fs.promises.writeFile(filePath, file.buffer);
  const publicPath = `/technique/video/${videoId}`;

  const links = await db.query.coachStudent.findMany({
    where: (cs, { eq: _eq }) => _eq(cs.coachUserId, coachUserId),
  });
  const studentIds = Array.from(
    new Set(links.map((l) => l.studentUserId).filter((id) => id && id !== coachUserId))
  );
  const coach = await db.query.user.findFirst({
    where: (u, { eq: _eq }) => _eq(u.id, coachUserId),
  });
  const coachName = coach?.name?.trim() || "Your coach";

  const now = new Date();
  const row: PlaylistRow = {
    id: randomUUID(),
    coachUserId,
    techniqueVideoId: videoId,
    category,
    strokePreset,
    shotLabel,
    difficulty,
    createdAt: now,
  };

  try {
    await db.transaction(async (tx) => {
      await tx.insert(techniqueVideo).values({
        id: videoId,
        userId: coachUserId,
        cloudinaryPublicId: filePath,
        cloudinaryUrl: publicPath,
        secureUrl: publicPath,
        bytes: file.size?.toString(),
        format: ext.slice(1),
      });
      await tx.insert(coachPlaylistVideo).values(row);
      if (!studentIds.length) return;
      const sent = studentIds.map((studentUserId) => ({
        id: randomUUID(),
        coachUserId,
        studentUserId,
        techniqueVideoId: videoId,
        category,
        strokePreset,
        shotLabel,
        createdAt: now,
      }));
      await tx.insert(coachSentVideo).values(sent);
      await tx.insert(userNotification).values(
        sent.map((s) => ({
          id: randomUUID(),
          userId: s.studentUserId,
          kind: "coach_playlist_video",
          title: `${coachName} uploaded a new video`,
          body: shotLabel,
          refType: "coach_sent_video",
          refId: s.id,
          createdAt: now,
        }))
      );
    });
  } catch (e) {
    await fs.promises.unlink(filePath).catch(() => undefined);
    throw e;
  }

  return { video: playlistVideoForClient(row), studentCount: studentIds.length };
}

export async function listPlaylistVideos(coachUserId: string) {
  await ensureCoachPlaylistTable();
  const rows = await db
    .select()
    .from(coachPlaylistVideo)
    .where(eq(coachPlaylistVideo.coachUserId, coachUserId))
    .orderBy(desc(coachPlaylistVideo.createdAt));
  return rows.map(playlistVideoForClient);
}

export async function getPlaylistVideo(id: string) {
  await ensureCoachPlaylistTable();
  const [row] = await db.select().from(coachPlaylistVideo).where(eq(coachPlaylistVideo.id, id)).limit(1);
  return row ?? null;
}

export async function setPlaylistDifficulty(id: string, coachUserId: string, difficulty: number) {
  await ensureCoachPlaylistTable();
  const [row] = await db
    .update(coachPlaylistVideo)
    .set({ difficulty })
    .where(and(eq(coachPlaylistVideo.id, id), eq(coachPlaylistVideo.coachUserId, coachUserId)))
    .returning();
  return row ?? null;
}

export async function playlistByVideoIds(videoIds: string[]): Promise<Map<string, PlaylistRow>> {
  if (!videoIds.length) return new Map();
  await ensureCoachPlaylistTable();
  const rows = await db
    .select()
    .from(coachPlaylistVideo)
    .where(inArray(coachPlaylistVideo.techniqueVideoId, videoIds));
  return new Map(rows.map((r) => [r.techniqueVideoId, r]));
}

/** Gives students who joined later access to the coach's existing playlist videos. */
export async function sharePlaylistWithStudent(studentUserId: string, coachIds: string[]) {
  const ids = coachIds.filter((id) => id !== studentUserId);
  if (!ids.length) return;
  await ensureCoachPlaylistTable();
  const videos = await db.select().from(coachPlaylistVideo).where(inArray(coachPlaylistVideo.coachUserId, ids));
  if (!videos.length) return;
  const existing = await db
    .select({ techniqueVideoId: coachSentVideo.techniqueVideoId })
    .from(coachSentVideo)
    .where(and(eq(coachSentVideo.studentUserId, studentUserId), inArray(coachSentVideo.coachUserId, ids)));
  const have = new Set(existing.map((e) => e.techniqueVideoId));
  const missing = videos.filter((v) => !have.has(v.techniqueVideoId));
  if (!missing.length) return;
  await db
    .insert(coachSentVideo)
    .values(
      missing.map((v) => ({
        id: `${v.id}:${studentUserId}`,
        coachUserId: v.coachUserId,
        studentUserId,
        techniqueVideoId: v.techniqueVideoId,
        category: v.category,
        strokePreset: v.strokePreset,
        shotLabel: v.shotLabel,
        createdAt: v.createdAt,
      }))
    )
    .onConflictDoNothing();
}

/** Videos a student received from coaches they are still linked to. */
export async function listReceivedVideos(studentUserId: string, coachUserId?: string) {
  const links = await db.query.coachStudent.findMany({
    where: (cs, { eq: _eq }) => _eq(cs.studentUserId, studentUserId),
  });
  const coachIds = links
    .map((l) => l.coachUserId)
    .filter((id) => !coachUserId || id === coachUserId);
  if (!coachIds.length) return [];

  await sharePlaylistWithStudent(studentUserId, coachIds);
  const rows = await db
    .select()
    .from(coachSentVideo)
    .where(and(eq(coachSentVideo.studentUserId, studentUserId), inArray(coachSentVideo.coachUserId, coachIds)))
    .orderBy(desc(coachSentVideo.createdAt));
  const playlist = await playlistByVideoIds(rows.map((r) => r.techniqueVideoId));
  const coaches = await db
    .select({ id: user.id, name: user.name })
    .from(user)
    .where(inArray(user.id, coachIds));
  const coachName = new Map(coaches.map((c) => [c.id, c.name?.trim() || "Your coach"]));

  return rows.map((r) => ({
    id: r.id,
    coachUserId: r.coachUserId,
    coachName: coachName.get(r.coachUserId) ?? "Your coach",
    videoPath: `/technique/video/${r.techniqueVideoId}`,
    shotLabel: r.shotLabel?.trim() || r.strokePreset?.trim() || r.category?.trim() || "Technique",
    difficulty: playlist.get(r.techniqueVideoId)?.difficulty ?? null,
    viewed: !!r.viewedAt,
    createdAt: r.createdAt.toISOString(),
  }));
}
