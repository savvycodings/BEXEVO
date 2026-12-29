import express from "express";
import fs from "fs";
import path from "path";
import multer from "multer";
import { randomUUID } from "crypto";
import { fromNodeHeaders } from "better-auth/node";
import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { auth } from "../auth";
import {
  db,
  user,
  userProfile,
  userProfileMedia,
  coachStudent,
  coachStudentInvite,
  coachVideoReview,
  techniqueAnalysis,
  userNotification,
  coachStudentChat,
  coachStudentChatMessage,
  follow,
} from "../db";
import {
  headlineScoreFromAnalysis,
  storedAiBreakdownToPercent,
} from "../technique/techniqueScoreScale";
import gamificationRouter from "../gamification/gamificationRouter";
import { onFriendLinked } from "../gamification/service";
import { adminHubPasswordValid, roleAfterCoachRevoke } from "./coachRole";
import { visibleSpecialties } from "../coach/coachSpecialties";
import { mergeBodyMeasurements, parseBodyMeasurements } from "./bodyMeasurements";
import { mergeRacket, parseRacket } from "./racket";
import {
  isCloudinaryConfigured,
  uploadBufferToCloudinary,
} from "../lib/cloudinaryUpload";

const router = express.Router();
router.use(express.json());
router.use(express.urlencoded({ extended: true }));
router.use("/gamification", gamificationRouter);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
});

/** Coach ↔ student chat attachments (images + short videos). */
const chatUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 80 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || "").toLowerCase();
    const name = String(file.originalname || "").toLowerCase();
    const ok =
      mime.startsWith("image/") ||
      mime.startsWith("video/") ||
      /\.(jpe?g|png|webp|gif|heic|mp4|mov|m4v|webm)$/i.test(name);
    cb(null, ok);
  },
});

const PROFILE_UPLOAD_ROOT = path.join(process.cwd(), "uploads", "profile");
const PROFILE_MEDIA_UPLOAD_ROOT = path.join(process.cwd(), "uploads", "profile-media");
const PROFILE_MEDIA_MAX_BYTES = 80 * 1024 * 1024;
const PROFILE_MEDIA_MAX_FILES = 12;
const PROFILE_MEDIA_CAP = 30;
const CHAT_UPLOAD_ROOT = path.join(process.cwd(), "uploads", "chat");
const ADMIN_HUB_GATE_PASSWORD = process.env.ADMIN_HUB_GATE_PASSWORD || "xevodev";

const profileMediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PROFILE_MEDIA_MAX_BYTES, files: PROFILE_MEDIA_MAX_FILES },
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || "").toLowerCase();
    const name = String(file.originalname || "").toLowerCase();
    const ok =
      mime.startsWith("image/") ||
      mime.startsWith("video/") ||
      /\.(jpe?g|png|webp|gif|heic|mp4|mov|m4v|webm)$/i.test(name);
    cb(null, ok);
  },
});

function profileMediaKindFor(mime: string, originalName?: string): "photo" | "video" | null {
  const low = String(mime || "").toLowerCase();
  const name = String(originalName || "").toLowerCase();
  if (low.startsWith("image/") || /\.(jpe?g|png|webp|gif|heic)$/i.test(name)) return "photo";
  if (low.startsWith("video/") || /\.(mp4|mov|m4v|webm)$/i.test(name)) return "video";
  return null;
}

function profileMediaExtFor(mime: string, originalName?: string): string {
  const fromName = path.extname(originalName || "").toLowerCase();
  if (
    [".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic", ".mp4", ".mov", ".m4v", ".webm"].includes(
      fromName
    )
  ) {
    return fromName === ".jpeg" ? ".jpg" : fromName;
  }
  const low = mime.toLowerCase();
  if (low.includes("png")) return ".png";
  if (low.includes("webp")) return ".webp";
  if (low.includes("gif")) return ".gif";
  if (low.includes("mp4")) return ".mp4";
  if (low.includes("quicktime") || low.includes("mov")) return ".mov";
  if (low.includes("webm")) return ".webm";
  if (low.startsWith("video/")) return ".mp4";
  return ".jpg";
}

type CoachStudentRole = "coach" | "student" | "none";

function normalizeCoachStudentRole(value: unknown): CoachStudentRole {
  if (value === "coach" || value === "student") return value;
  return "none";
}

async function getCoachStudentRole(userId: string): Promise<CoachStudentRole> {
  const profile = await db.query.userProfile.findFirst({
    where: (p, { eq: _eq }) => _eq(p.userId, userId),
  });
  return normalizeCoachStudentRole(profile?.coachStudentRole);
}

async function setCoachStudentRole(userId: string, role: CoachStudentRole): Promise<void> {
  const now = new Date();
  await db
    .insert(userProfile)
    .values({
      userId,
      coachStudentRole: role,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: userProfile.userId,
      set: {
        coachStudentRole: role,
        updatedAt: now,
      },
    });
}

async function resolveUserId(req: express.Request): Promise<string | null> {
  const authSession = await auth.api
    .getSession({
      headers: fromNodeHeaders(req.headers),
    })
    .catch(() => null);

  if (authSession?.user?.id) return authSession.user.id;

  const authHeader = req.headers.authorization;
  const bearerToken =
    typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : null;

  if (!bearerToken) return null;

  const sessionRow = await db.query.session.findFirst({
    where: (s, { eq: _eq }) => _eq(s.token, bearerToken),
  });

  const resolvedUserId = sessionRow?.userId ?? null;
  if (!resolvedUserId) {
    console.log("[Profile] resolveUserId failed", {
      method: req.method,
      url: req.originalUrl,
      hasCookie: typeof req.headers.cookie === "string" && req.headers.cookie.length > 0,
      hasBearerAuth: !!bearerToken,
    });
  }
  return resolvedUserId;
}

const VALID_TRAIN_CATEGORY = new Set([
  "ground_strokes",
  "net_play",
  "defence_glass",
  "save_return",
  "overhead",
  "tactical_specials",
]);

/** Stable API order (matches Progress / profile rings). */
const TRAIN_CATEGORY_ORDER = [
  "save_return",
  "ground_strokes",
  "net_play",
  "defence_glass",
  "overhead",
  "tactical_specials",
] as const;

function utcMondayWeekBounds() {
  const now = new Date();
  const dayUtc = now.getUTCDay();
  const diffToMonday = (dayUtc + 6) % 7;
  const thisWeekStart = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() - diffToMonday,
      0,
      0,
      0,
      0
    )
  );
  const nextWeekStart = new Date(thisWeekStart);
  nextWeekStart.setUTCDate(nextWeekStart.getUTCDate() + 7);
  const prevWeekStart = new Date(thisWeekStart);
  prevWeekStart.setUTCDate(prevWeekStart.getUTCDate() - 7);
  return { thisWeekStart, nextWeekStart, prevWeekStart };
}

function trainCategoryFromTechniqueMetrics(metrics: unknown): string | null {
  if (!metrics || typeof metrics !== "object") return null;
  const m = metrics as Record<string, unknown>;
  const ai = m.ai_analysis as Record<string, unknown> | undefined;
  const primary =
    typeof ai?.primary_train_category === "string" ? ai.primary_train_category.trim() : null;
  if (primary && VALID_TRAIN_CATEGORY.has(primary)) return primary;

  const retrieval = m.retrieval as Record<string, unknown> | undefined;
  const sh = retrieval?.shot_hypothesis as Record<string, unknown> | undefined;
  const c = typeof sh?.category === "string" ? sh.category.trim() : null;
  if (c && VALID_TRAIN_CATEGORY.has(c)) return c;
  return null;
}

/** Headline 0–100 for aggregates: avg of five physical metrics when present. */
function scorePercentFromTechniqueMetrics(metrics: unknown): number | null {
  if (!metrics || typeof metrics !== "object") return null;
  const m = metrics as Record<string, unknown>;
  const ai = m.ai_analysis as Record<string, unknown> | undefined;
  return headlineScoreFromAnalysis(ai);
}

/** Profile + coach roster: per-train-category averages from technique_analysis (retrieval shot category). */
router.get("/rating-by-category", async (req, res) => {
  try {
    const requesterId = await resolveUserId(req);
    if (!requesterId) return res.status(401).json({ error: "Unauthorized" });

    const rawTarget =
      typeof req.query.userId === "string" ? req.query.userId.trim() : "";
    const userId = rawTarget || requesterId;

    const { thisWeekStart, nextWeekStart, prevWeekStart } = utcMondayWeekBounds();

    const rows = await db
      .select({
        createdAt: techniqueAnalysis.createdAt,
        metrics: techniqueAnalysis.metrics,
        status: techniqueAnalysis.status,
      })
      .from(techniqueAnalysis)
      .where(
        and(
          eq(techniqueAnalysis.userId, userId),
          eq(techniqueAnalysis.status, "completed"),
          gte(techniqueAnalysis.createdAt, prevWeekStart),
          lt(techniqueAnalysis.createdAt, nextWeekStart)
        )
      );

    type Bucket = { twSum: number; twN: number; lwSum: number; lwN: number };
    const emptyBucket = (): Bucket => ({ twSum: 0, twN: 0, lwSum: 0, lwN: 0 });
    const byCat = new Map<string, Bucket>();
    for (const id of TRAIN_CATEGORY_ORDER) {
      byCat.set(id, emptyBucket());
    }

    let overallTw = 0,
      overallTwN = 0,
      overallLw = 0,
      overallLwN = 0;
    let breakdownTwTechnique = 0,
      breakdownTwOutcome = 0,
      breakdownTwTactics = 0,
      breakdownTwN = 0;

    for (const row of rows) {
      const score = scorePercentFromTechniqueMetrics(row.metrics);
      if (score == null) continue;
      const ai = (row.metrics as Record<string, unknown> | null | undefined)
        ?.ai_analysis as Record<string, unknown> | undefined;
      const breakdownVals = storedAiBreakdownToPercent(ai);
      const cat = trainCategoryFromTechniqueMetrics(row.metrics);
      const created = row.createdAt;
      const inThis = created >= thisWeekStart && created < nextWeekStart;
      const inLast = created >= prevWeekStart && created < thisWeekStart;

      if (inThis) {
        overallTw += score;
        overallTwN += 1;
        if (
          breakdownVals.technique != null &&
          breakdownVals.outcome != null &&
          breakdownVals.tactics != null
        ) {
          breakdownTwTechnique += breakdownVals.technique;
          breakdownTwOutcome += breakdownVals.outcome;
          breakdownTwTactics += breakdownVals.tactics;
          breakdownTwN += 1;
        }
      } else if (inLast) {
        overallLw += score;
        overallLwN += 1;
      }

      if (!cat) continue;
      const b = byCat.get(cat);
      if (!b) continue;
      if (inThis) {
        b.twSum += score;
        b.twN += 1;
      } else if (inLast) {
        b.lwSum += score;
        b.lwN += 1;
      }
    }

    const round1 = (v: number) => Math.round(v * 10) / 10;

    const categories = TRAIN_CATEGORY_ORDER.map((id) => {
      const b = byCat.get(id)!;
      return {
        id,
        thisWeek: b.twN > 0 ? round1(b.twSum / b.twN) : 0,
        lastWeek: b.lwN > 0 ? round1(b.lwSum / b.lwN) : 0,
        thisWeekCount: b.twN,
        lastWeekCount: b.lwN,
      };
    });

    return res.json({
      categories,
      overall: {
        thisWeek: overallTwN > 0 ? round1(overallTw / overallTwN) : null,
        lastWeek: overallLwN > 0 ? round1(overallLw / overallLwN) : null,
        thisWeekCount: overallTwN,
        lastWeekCount: overallLwN,
      },
      breakdownOverall: {
        technique: breakdownTwN > 0 ? round1(breakdownTwTechnique / breakdownTwN) : null,
        outcome: breakdownTwN > 0 ? round1(breakdownTwOutcome / breakdownTwN) : null,
        tactics: breakdownTwN > 0 ? round1(breakdownTwTactics / breakdownTwN) : null,
      },
    });
  } catch (e: any) {
    console.error("[Profile] rating-by-category GET error", e);
    return res.status(500).json({ error: "Failed to load rating by category" });
  }
});

const BIRTH_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function formatBirthDisplay(iso: string | null | undefined): string | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [y, m, d] = iso.split("-").map(Number);
  const month = BIRTH_MONTHS[m - 1];
  if (!month || !Number.isFinite(d) || !Number.isFinite(y)) return null;
  return `${d} ${month} ${y}`;
}

/** Accept cm as number/string; null clears; undefined means leave unchanged (caller decides). */
function parseHeightCm(raw: unknown): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === null || raw === "") return { ok: true, value: null };
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(n)) return { ok: false, error: "heightCm must be a number or null." };
  if (n < 100 || n > 250) return { ok: false, error: "heightCm must be between 100 and 250." };
  return { ok: true, value: Math.round(n * 10) / 10 };
}

function parseWeightKg(raw: unknown): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === null || raw === "") return { ok: true, value: null };
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(n)) return { ok: false, error: "weightKg must be a number or null." };
  if (n < 30 || n > 250) return { ok: false, error: "weightKg must be between 30 and 250." };
  return { ok: true, value: Math.round(n * 10) / 10 };
}

function parseRequiredHeightCm(raw: unknown): { ok: true; value: number } | { ok: false; error: string } {
  const parsed = parseHeightCm(raw);
  if (!parsed.ok) return parsed;
  if (parsed.value == null) return { ok: false, error: "heightCm is required." };
  return { ok: true, value: parsed.value };
}

function parseRequiredWeightKg(raw: unknown): { ok: true; value: number } | { ok: false; error: string } {
  const parsed = parseWeightKg(raw);
  if (!parsed.ok) return parsed;
  if (parsed.value == null) return { ok: false, error: "weightKg is required." };
  return { ok: true, value: parsed.value };
}

function playerHeadline(profile: {
  hasRanking?: boolean | null;
  rankingOrg?: string | null;
  rankingValue?: string | null;
  level?: string | null;
} | null): string {
  if (profile?.hasRanking && profile.rankingOrg && profile.rankingValue) {
    return `${profile.rankingOrg} · ${profile.rankingValue}`;
  }
  if (profile?.level?.trim()) return profile.level.trim();
  return "Player";
}

router.get("/users/:userId/public", async (req, res) => {
  try {
    const requesterId = await resolveUserId(req);
    if (!requesterId) return res.status(401).json({ error: "Unauthorized" });

    const targetId = String(req.params.userId || "").trim();
    if (!targetId) return res.status(400).json({ error: "Missing user id" });

    const userRow = await db.query.user.findFirst({
      where: (u, { eq: _eq }) => _eq(u.id, targetId),
    });
    if (!userRow) return res.status(404).json({ error: "User not found" });

    const profile = await db.query.userProfile.findFirst({
      where: (p, { eq: _eq }) => _eq(p.userId, targetId),
    });

    const gamification = await db.query.userGamification.findFirst({
      where: (g, { eq: _eq }) => _eq(g.userId, targetId),
    });

    return res.json({
      user: {
        id: userRow.id,
        name: userRow.name,
        image: userRow.image ?? null,
      },
      profile: profile
        ? {
            username: profile.username ?? null,
            areaLocation: profile.areaLocation ?? null,
            birthDate: profile.birthDate ?? null,
            birthDisplay: formatBirthDisplay(profile.birthDate),
            level: profile.level ?? null,
            rankingOrg: profile.rankingOrg ?? null,
            rankingValue: profile.rankingValue ?? null,
            hasRanking: profile.hasRanking ?? null,
            headline: playerHeadline(profile),
            about:
              typeof (profile as { about?: unknown }).about === "string"
                ? ((profile as { about: string }).about.trim() || null)
                : null,
            coachSpecialties: visibleSpecialties(
              normalizeCoachStudentRole(profile.coachStudentRole),
              profile.coachSpecialties
            ),
            coachExperienceKey:
              typeof (profile as { coachExperienceKey?: unknown }).coachExperienceKey ===
              "string"
                ? ((profile as { coachExperienceKey: string }).coachExperienceKey.trim() ||
                    null)
                : null,
            coachCertifications: Array.isArray(
              (profile as { coachCertifications?: unknown }).coachCertifications
            )
              ? ((profile as { coachCertifications: unknown[] }).coachCertifications
                  .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
                  .map((c) => c.trim())
                  .slice(0, 20))
              : [],
            coachAvailableOnline:
              typeof (profile as { coachAvailableOnline?: unknown }).coachAvailableOnline ===
              "boolean"
                ? (profile as { coachAvailableOnline: boolean }).coachAvailableOnline
                : true,
          }
        : {
            username: null,
            areaLocation: null,
            birthDate: null,
            birthDisplay: null,
            level: null,
            rankingOrg: null,
            rankingValue: null,
            hasRanking: null,
            headline: "Player",
            about: null,
            coachSpecialties: [],
            coachExperienceKey: null,
            coachCertifications: [],
            coachAvailableOnline: true,
          },
      totalXp: gamification?.totalXp ?? 0,
    });
  } catch (e: unknown) {
    console.error("[Profile] public user GET error", e);
    return res.status(500).json({ error: "Failed to load player profile" });
  }
});

router.get("/me", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const userRow = await db.query.user.findFirst({
      where: (u, { eq: _eq }) => _eq(u.id, userId),
    });
    if (!userRow) return res.status(404).json({ error: "User not found" });

    const profile = await db.query.userProfile.findFirst({
      where: (p, { eq: _eq }) => _eq(p.userId, userId),
    });

    const hasRankedProfile =
      !!profile?.hasRanking && !!profile?.rankingOrg && !!profile?.rankingValue;
    const isComplete =
      !!profile?.courtSide && (!!profile?.level || hasRankedProfile);

    return res.json({
      user: {
        id: userRow.id,
        name: userRow.name,
        email: userRow.email,
        image: userRow.image,
      },
      profile: profile ?? null,
      isComplete,
    });
  } catch (e: any) {
    console.error("[Profile] me error", e);
    return res.status(500).json({ error: "Failed to fetch profile" });
  }
});

router.post("/setup", upload.single("avatar"), async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const dominantHand = (req.body?.dominantHand || "").trim() || null;
    const courtSide = (req.body?.courtSide || "").trim() || null;
    const hasRankingRaw = req.body?.hasRanking;
    const hasRanking =
      hasRankingRaw === "true" ? true : hasRankingRaw === "false" ? false : null;
    const level = (req.body?.level || "").trim() || null;
    const rankingOrg = (req.body?.rankingOrg || "").trim() || null;
    const rankingValue = (req.body?.rankingValue || "").trim() || null;
    const name = (req.body?.name || "").trim() || null;
    const username = (req.body?.username || "").trim() || null;
    const gender = (req.body?.gender || "").trim() || null;
    const areaLocationRaw = req.body?.areaLocation;
    const areaLocation =
      typeof areaLocationRaw === "string" && areaLocationRaw.trim().length > 0
        ? areaLocationRaw.trim().slice(0, 200)
        : null;

    const heightParsed = parseRequiredHeightCm(req.body?.heightCm);
    if (!heightParsed.ok) return res.status(400).json({ error: heightParsed.error });
    const weightParsed = parseRequiredWeightKg(req.body?.weightKg);
    if (!weightParsed.ok) return res.status(400).json({ error: weightParsed.error });
    const heightCm = heightParsed.value;
    const weightKg = weightParsed.value;

    const hasRankedProfile = hasRanking === true && !!rankingOrg && !!rankingValue;

    if (!courtSide || (!level && !hasRankedProfile)) {
      return res.status(400).json({
        error:
          "Missing required setup fields (courtSide, and either level or ranking details).",
      });
    }

    let imageUrl: string | null = null;
    if (req.file?.buffer) {
      if (!fs.existsSync(PROFILE_UPLOAD_ROOT)) {
        fs.mkdirSync(PROFILE_UPLOAD_ROOT, { recursive: true });
      }
      const ext = path.extname(req.file.originalname || "") || ".jpg";
      const avatarFile = `${userId}-${randomUUID()}${ext}`;
      const avatarPath = path.join(PROFILE_UPLOAD_ROOT, avatarFile);
      await fs.promises.writeFile(avatarPath, req.file.buffer);
      imageUrl = `/uploads/profile/${avatarFile}`;
    }

    const now = new Date();
    await db
      .insert(userProfile)
      .values({
        userId,
        dominantHand,
        courtSide,
        hasRanking,
        gender,
        username,
        level,
        rankingOrg,
        rankingValue,
        areaLocation,
        heightCm,
        weightKg,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: userProfile.userId,
        set: {
          dominantHand,
          courtSide,
          hasRanking,
          gender,
          username,
          level,
          rankingOrg,
          rankingValue,
          areaLocation,
          heightCm,
          weightKg,
          updatedAt: now,
        },
      });

    const updates: Partial<typeof user.$inferInsert> = {};
    if (name) updates.name = name;
    if (imageUrl) updates.image = imageUrl;
    if (Object.keys(updates).length > 0) {
      await db.update(user).set(updates).where(eq(user.id, userId));
    }

    return res.json({ ok: true, image: imageUrl });
  } catch (e: any) {
    console.error("[Profile] setup error", e);
    return res.status(500).json({ error: "Failed to save profile setup" });
  }
});

router.post("/avatar", upload.single("avatar"), async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    if (!req.file?.buffer) {
      return res.status(400).json({ error: "No avatar image file" });
    }

    if (!fs.existsSync(PROFILE_UPLOAD_ROOT)) {
      fs.mkdirSync(PROFILE_UPLOAD_ROOT, { recursive: true });
    }

    const ext = path.extname(req.file.originalname || "") || ".jpg";
    const avatarFile = `${userId}-${randomUUID()}${ext}`;
    const avatarPath = path.join(PROFILE_UPLOAD_ROOT, avatarFile);
    await fs.promises.writeFile(avatarPath, req.file.buffer);
    const imageUrl = `/uploads/profile/${avatarFile}`;

    await db
      .update(user)
      .set({ image: imageUrl, updatedAt: new Date() })
      .where(eq(user.id, userId));

    return res.json({ ok: true, image: imageUrl });
  } catch (e: any) {
    console.error("[Profile] avatar error", e);
    return res.status(500).json({ error: "Failed to update avatar" });
  }
});

/** Public list of a player's curated photos/videos. */
router.get("/users/:userId/media", async (req, res) => {
  try {
    const requesterId = await resolveUserId(req);
    if (!requesterId) return res.status(401).json({ error: "Unauthorized" });

    const targetUserId = String(req.params.userId || "").trim();
    if (!targetUserId) return res.status(400).json({ error: "Missing userId" });

    const rows = await db
      .select({
        id: userProfileMedia.id,
        userId: userProfileMedia.userId,
        kind: userProfileMedia.kind,
        mediaUrl: userProfileMedia.mediaUrl,
        thumbUrl: userProfileMedia.thumbUrl,
        durationSec: userProfileMedia.durationSec,
        sortOrder: userProfileMedia.sortOrder,
        createdAt: userProfileMedia.createdAt,
      })
      .from(userProfileMedia)
      .where(eq(userProfileMedia.userId, targetUserId))
      .orderBy(asc(userProfileMedia.sortOrder), asc(userProfileMedia.createdAt));

    return res.json({
      items: rows.map((r) => ({
        id: r.id,
        userId: r.userId,
        kind: r.kind === "video" ? "video" : "photo",
        mediaUrl: r.mediaUrl,
        thumbUrl: r.thumbUrl,
        durationSec: r.durationSec,
        sortOrder: r.sortOrder,
        createdAt: r.createdAt.toISOString(),
      })),
    });
  } catch (e: unknown) {
    console.error("[Profile] media list error", e);
    return res.status(500).json({ error: "Failed to load profile media" });
  }
});

/** Upload one or more photos/videos to the signed-in player's gallery. */
router.post("/media", (req, res) => {
  profileMediaUpload.array("files", PROFILE_MEDIA_MAX_FILES)(req, res, async (err: unknown) => {
    if (err) {
      const msg = err instanceof Error ? err.message : "Invalid upload";
      return res.status(400).json({ error: msg });
    }

    try {
      const userId = await resolveUserId(req);
      if (!userId) return res.status(401).json({ error: "Unauthorized" });

      const files = Array.isArray(req.files) ? (req.files as Express.Multer.File[]) : [];
      if (files.length === 0) {
        return res.status(400).json({ error: "No media files" });
      }

      const existing = await db
        .select({ id: userProfileMedia.id, sortOrder: userProfileMedia.sortOrder })
        .from(userProfileMedia)
        .where(eq(userProfileMedia.userId, userId))
        .orderBy(asc(userProfileMedia.sortOrder));

      if (existing.length >= PROFILE_MEDIA_CAP) {
        return res.status(400).json({ error: `Media limit of ${PROFILE_MEDIA_CAP} reached` });
      }

      const remaining = PROFILE_MEDIA_CAP - existing.length;
      const toStore = files.slice(0, remaining);
      if (!fs.existsSync(PROFILE_MEDIA_UPLOAD_ROOT)) {
        fs.mkdirSync(PROFILE_MEDIA_UPLOAD_ROOT, { recursive: true });
      }

      let nextSort =
        existing.length > 0 ? Math.max(...existing.map((r) => r.sortOrder)) + 1 : 0;

      const inserted: Array<{
        id: string;
        userId: string;
        kind: "photo" | "video";
        mediaUrl: string;
        thumbUrl: string | null;
        durationSec: number | null;
        sortOrder: number;
        createdAt: string;
      }> = [];

      for (const file of toStore) {
        if (!file?.buffer?.length) continue;
        const kind = profileMediaKindFor(file.mimetype || "", file.originalname);
        if (!kind) continue;
        const ext = profileMediaExtFor(file.mimetype || "", file.originalname);
        const fileName = `${userId}-${randomUUID()}${ext}`;
        const absPath = path.join(PROFILE_MEDIA_UPLOAD_ROOT, fileName);
        await fs.promises.writeFile(absPath, file.buffer);
        const mediaUrl = `/uploads/profile-media/${fileName}`;
        const id = randomUUID();
        const sortOrder = nextSort++;
        const now = new Date();
        await db.insert(userProfileMedia).values({
          id,
          userId,
          kind,
          mediaUrl,
          thumbUrl: null,
          durationSec: null,
          sortOrder,
          createdAt: now,
        });
        inserted.push({
          id,
          userId,
          kind,
          mediaUrl,
          thumbUrl: null,
          durationSec: null,
          sortOrder,
          createdAt: now.toISOString(),
        });
      }

      if (inserted.length === 0) {
        return res.status(400).json({ error: "No valid media files" });
      }

      return res.json({ ok: true, items: inserted });
    } catch (e: unknown) {
      console.error("[Profile] media upload error", e);
      return res.status(500).json({ error: "Failed to upload profile media" });
    }
  });
});

/** Delete one of the signed-in player's gallery items. */
router.delete("/media/:mediaId", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const mediaId = String(req.params.mediaId || "").trim();
    if (!mediaId) return res.status(400).json({ error: "Missing mediaId" });

    const row = await db.query.userProfileMedia.findFirst({
      where: (m, { and: _and, eq: _eq }) =>
        _and(_eq(m.id, mediaId), _eq(m.userId, userId)),
    });
    if (!row) return res.status(404).json({ error: "Media not found" });

    await db
      .delete(userProfileMedia)
      .where(and(eq(userProfileMedia.id, mediaId), eq(userProfileMedia.userId, userId)));

    for (const rel of [row.mediaUrl, row.thumbUrl]) {
      if (!rel || !rel.startsWith("/uploads/profile-media/")) continue;
      const abs = path.join(process.cwd(), rel.replace(/^\//, ""));
      try {
        if (fs.existsSync(abs)) await fs.promises.unlink(abs);
      } catch {
        /* ignore missing file */
      }
    }

    return res.json({ ok: true });
  } catch (e: unknown) {
    console.error("[Profile] media delete error", e);
    return res.status(500).json({ error: "Failed to delete profile media" });
  }
});

router.post("/basic", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const name = (req.body?.name || "").trim() || null;
    const username = (req.body?.username || "").trim() || null;
    const gender = (req.body?.gender || "").trim() || null;

    const existingProfile = await db.query.userProfile.findFirst({
      where: (p, { eq: _eq }) => _eq(p.userId, userId),
    });
    const body = req.body as Record<string, unknown>;
    const includeAreaLocation = Object.prototype.hasOwnProperty.call(body, "areaLocation");
    let areaLocation: string | null;
    if (includeAreaLocation) {
      const raw = body.areaLocation;
      areaLocation =
        typeof raw === "string" && raw.trim().length > 0 ? raw.trim().slice(0, 200) : null;
    } else {
      areaLocation = existingProfile?.areaLocation ?? null;
    }

    const includePhone = Object.prototype.hasOwnProperty.call(body, "phone");
    let phone: string | null;
    if (includePhone) {
      const raw = body.phone;
      phone = typeof raw === "string" && raw.trim().length > 0 ? raw.trim().slice(0, 40) : null;
    } else {
      phone = existingProfile?.phone ?? null;
    }

    const includeBirthDate = Object.prototype.hasOwnProperty.call(body, "birthDate");
    let birthDate: string | null;
    if (includeBirthDate) {
      const raw = body.birthDate;
      if (raw === null || raw === "") {
        birthDate = null;
      } else if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
        birthDate = raw.trim();
      } else {
        return res.status(400).json({ error: "birthDate must be YYYY-MM-DD or null." });
      }
    } else {
      birthDate = existingProfile?.birthDate ?? null;
    }

    let heightCm: number | null = existingProfile?.heightCm ?? null;
    if (Object.prototype.hasOwnProperty.call(body, "heightCm")) {
      const hp = parseRequiredHeightCm(body.heightCm);
      if (!hp.ok) return res.status(400).json({ error: hp.error });
      heightCm = hp.value;
    }

    let weightKg: number | null = existingProfile?.weightKg ?? null;
    if (Object.prototype.hasOwnProperty.call(body, "weightKg")) {
      const wp = parseRequiredWeightKg(body.weightKg);
      if (!wp.ok) return res.status(400).json({ error: wp.error });
      weightKg = wp.value;
    }

    const includeEmail = Object.prototype.hasOwnProperty.call(body, "email");
    let emailUpdate: string | null | undefined;
    if (includeEmail) {
      const raw = body.email;
      emailUpdate =
        typeof raw === "string" && raw.includes("@") ? raw.trim().slice(0, 320) : null;
    }

    const includeAbout = Object.prototype.hasOwnProperty.call(body, "about");
    let about: string | null;
    if (includeAbout) {
      const raw = body.about;
      about =
        typeof raw === "string" && raw.trim().length > 0 ? raw.trim().slice(0, 280) : null;
    } else {
      about =
        typeof (existingProfile as { about?: unknown } | null | undefined)?.about === "string"
          ? ((existingProfile as { about: string }).about ?? null)
          : null;
    }

    const now = new Date();

    await db
      .insert(userProfile)
      .values({
        userId,
        username,
        gender,
        areaLocation,
        phone,
        birthDate,
        heightCm,
        weightKg,
        about,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: userProfile.userId,
        set: {
          username,
          gender,
          areaLocation,
          phone,
          birthDate,
          heightCm,
          weightKg,
          about,
          updatedAt: now,
        },
      });

    if (name) {
      await db.update(user).set({ name, updatedAt: now }).where(eq(user.id, userId));
    }

    if (includeEmail && emailUpdate) {
      await db.update(user).set({ email: emailUpdate, updatedAt: now }).where(eq(user.id, userId));
    }

    return res.json({ ok: true });
  } catch (e: any) {
    console.error("[Profile] basic update error", e);
    return res.status(500).json({ error: "Failed to update profile" });
  }
});

router.post("/game", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const hasRankingRaw = req.body?.hasRanking;
    const hasRanking =
      hasRankingRaw === true || hasRankingRaw === "true"
        ? true
        : hasRankingRaw === false || hasRankingRaw === "false"
        ? false
        : null;
    const level = (req.body?.level || "").trim() || null;
    const rankingOrg = (req.body?.rankingOrg || "").trim() || null;
    const rankingValue = (req.body?.rankingValue || "").trim() || null;

    if (hasRanking === null) {
      return res.status(400).json({ error: "hasRanking must be true or false." });
    }

    if (hasRanking === false && !level) {
      return res.status(400).json({ error: "Level is required when not ranked." });
    }

    if (hasRanking === true && (!rankingOrg || !rankingValue)) {
      return res
        .status(400)
        .json({ error: "Ranking organization and value are required when ranked." });
    }

    const now = new Date();
    await db
      .insert(userProfile)
      .values({
        userId,
        hasRanking,
        level: hasRanking ? null : level,
        rankingOrg: hasRanking ? rankingOrg : null,
        rankingValue: hasRanking ? rankingValue : null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: userProfile.userId,
        set: {
          hasRanking,
          level: hasRanking ? null : level,
          rankingOrg: hasRanking ? rankingOrg : null,
          rankingValue: hasRanking ? rankingValue : null,
          updatedAt: now,
        },
      });

    return res.json({ ok: true });
  } catch (e: any) {
    console.error("[Profile] game update error", e);
    return res.status(500).json({ error: "Failed to update game settings" });
  }
});

router.post("/hand", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const dominantHand = String(req.body?.dominantHand ?? "").trim().toLowerCase();
    if (dominantHand !== "left" && dominantHand !== "right") {
      return res.status(400).json({ error: "dominantHand must be left or right." });
    }

    const updated = await db
      .update(userProfile)
      .set({ dominantHand, updatedAt: new Date() })
      .where(eq(userProfile.userId, userId))
      .returning({ userId: userProfile.userId });
    if (!updated.length) return res.status(404).json({ error: "Profile not found" });

    return res.json({ ok: true, dominantHand });
  } catch (e: any) {
    console.error("[Profile] hand update error", e);
    return res.status(500).json({ error: "Failed to update dominant hand" });
  }
});

/**
 * Partial update for the Game Settings player-details step: only the keys present in the
 * body are written; everything else on the profile is left alone.
 */
router.post("/player-details", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const body = (req.body ?? {}) as Record<string, unknown>;
    const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
    const set: Partial<typeof userProfile.$inferInsert> = {};

    for (const key of ["dominantHand", "courtSide"] as const) {
      if (!has(key)) continue;
      const value = String(body[key] ?? "").trim().toLowerCase();
      if (value !== "left" && value !== "right") {
        return res.status(400).json({ error: `${key} must be left or right.` });
      }
      set[key] = value;
    }
    if (has("heightCm")) {
      const parsed = parseRequiredHeightCm(body.heightCm);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      set.heightCm = parsed.value;
    }
    if (has("weightKg")) {
      const parsed = parseRequiredWeightKg(body.weightKg);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      set.weightKg = parsed.value;
    }
    if (Object.keys(set).length === 0) {
      return res.status(400).json({
        error: "Send at least one of dominantHand, courtSide, heightCm, weightKg.",
      });
    }

    const updated = await db
      .update(userProfile)
      .set({ ...set, updatedAt: new Date() })
      .where(eq(userProfile.userId, userId))
      .returning({ userId: userProfile.userId });
    if (!updated.length) return res.status(404).json({ error: "Profile not found" });

    return res.json({ ok: true });
  } catch (e: any) {
    console.error("[Profile] player details update error", e);
    return res.status(500).json({ error: "Failed to update player details" });
  }
});

/**
 * Partial update of the calibration measurements (cm). Keys sent overwrite, null clears,
 * keys left out stay as they are. Responds with the full stored set.
 */
router.post("/body-measurements", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const parsed = parseBodyMeasurements(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    const existing = await db.query.userProfile.findFirst({
      where: (p, { eq: _eq }) => _eq(p.userId, userId),
      columns: { bodyMeasurements: true },
    });
    if (!existing) return res.status(404).json({ error: "Profile not found" });

    const bodyMeasurements = mergeBodyMeasurements(existing.bodyMeasurements, parsed.value);
    await db
      .update(userProfile)
      .set({ bodyMeasurements, updatedAt: new Date() })
      .where(eq(userProfile.userId, userId));

    return res.json({ ok: true, bodyMeasurements });
  } catch (e: any) {
    console.error("[Profile] body measurements update error", e);
    return res.status(500).json({ error: "Failed to update body measurements" });
  }
});

/** Partial update of the player's racket; same rules as /body-measurements. */
router.post("/racket", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const parsed = parseRacket(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    const existing = await db.query.userProfile.findFirst({
      where: (p, { eq: _eq }) => _eq(p.userId, userId),
      columns: { racket: true },
    });
    if (!existing) return res.status(404).json({ error: "Profile not found" });

    const racket = mergeRacket(existing.racket, parsed.value);
    await db.update(userProfile).set({ racket, updatedAt: new Date() }).where(eq(userProfile.userId, userId));

    return res.json({ ok: true, racket });
  } catch (e: any) {
    console.error("[Profile] racket update error", e);
    return res.status(500).json({ error: "Failed to update racket" });
  }
});

router.get("/directory", async (req, res) => {
  try {
    const requesterId = await resolveUserId(req);
    if (!requesterId) return res.status(401).json({ error: "Unauthorized" });

    const users = await db.query.user.findMany();
    const profiles = await db.query.userProfile.findMany();
    const profileByUserId = new Map(profiles.map((p) => [p.userId, p]));

    return res.json({
      users: users
        .sort((a, b) => {
          if (a.id === requesterId) return -1;
          if (b.id === requesterId) return 1;
          return a.name.localeCompare(b.name);
        })
        .map((u) => {
          const p = profileByUserId.get(u.id);
          return {
            id: u.id,
            name: u.name,
            image: u.image ?? null,
            username: p?.username ?? null,
            coachStudentRole: normalizeCoachStudentRole(p?.coachStudentRole),
            coachSpecialties: visibleSpecialties(
              normalizeCoachStudentRole(p?.coachStudentRole),
              p?.coachSpecialties
            ),
          };
        }),
    });
  } catch (e: any) {
    console.error("[Profile] directory error", e);
    return res.status(500).json({ error: "Failed to load directory" });
  }
});

router.get("/coach-students", async (req, res) => {
  try {
    const coachUserId = await resolveUserId(req);
    if (!coachUserId) return res.status(401).json({ error: "Unauthorized" });

    const role = await getCoachStudentRole(coachUserId);
    if (role !== "coach") {
      return res.json({ students: [] });
    }

    const links = await db.query.coachStudent.findMany({
      where: (cs, { eq: _eq }) => _eq(cs.coachUserId, coachUserId),
    });
    const studentIds = Array.from(new Set(links.map((l) => l.studentUserId).filter(Boolean)));
    if (studentIds.length === 0) {
      return res.json({ students: [] });
    }

    const rows = await db
      .select({
        id: user.id,
        name: user.name,
        image: user.image,
        username: userProfile.username,
        areaLocation: userProfile.areaLocation,
        coachStudentRole: userProfile.coachStudentRole,
      })
      .from(user)
      .leftJoin(userProfile, eq(user.id, userProfile.userId))
      .where(inArray(user.id, studentIds));

    const pendingReviews = await db.query.coachVideoReview.findMany({
      where: (r, { and: _and, eq: _eq, inArray: _inArray, isNull: _isNull }) =>
        _and(
          _eq(r.coachUserId, coachUserId),
          _eq(r.status, "pending"),
          _inArray(r.studentUserId, studentIds),
          _isNull(r.coachViewedAt)
        ),
      orderBy: (r, { desc: _desc }) => [_desc(r.createdAt)],
    });
    const pendingByStudent = new Map<string, string>();
    for (const r of pendingReviews) {
      if (!pendingByStudent.has(r.studentUserId)) {
        pendingByStudent.set(r.studentUserId, r.id);
      }
    }

    const unreadStudentIds = new Set<string>();
    const chats = await db
      .select({
        id: coachStudentChat.id,
        coachStudentId: coachStudentChat.coachStudentId,
        lastMessageAt: coachStudentChat.lastMessageAt,
        coachLastReadAt: coachStudentChat.coachLastReadAt,
      })
      .from(coachStudentChat)
      .where(
        inArray(
          coachStudentChat.coachStudentId,
          links.map((link) => link.id)
        )
      );
    const studentByLink = new Map(links.map((link) => [link.id, link.studentUserId]));
    for (const chat of chats) {
      if (!chat.lastMessageAt) continue;
      if (chat.coachLastReadAt && chat.lastMessageAt <= chat.coachLastReadAt) continue;
      const latest = await db
        .select({ senderUserId: coachStudentChatMessage.senderUserId })
        .from(coachStudentChatMessage)
        .where(eq(coachStudentChatMessage.chatId, chat.id))
        .orderBy(desc(coachStudentChatMessage.createdAt))
        .limit(1);
      const studentUserId = studentByLink.get(chat.coachStudentId);
      if (studentUserId && latest[0]?.senderUserId === studentUserId) {
        unreadStudentIds.add(studentUserId);
      }
    }

    const now = new Date();
    const dayUtc = now.getUTCDay();
    const diffToMonday = (dayUtc + 6) % 7;
    const thisWeekStart = new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() - diffToMonday,
        0,
        0,
        0,
        0
      )
    );
    const nextWeekStart = new Date(thisWeekStart);
    nextWeekStart.setUTCDate(nextWeekStart.getUTCDate() + 7);
    const prevWeekStart = new Date(thisWeekStart);
    prevWeekStart.setUTCDate(prevWeekStart.getUTCDate() - 7);

    const scoreRows = await db
      .select({
        userId: techniqueAnalysis.userId,
        createdAt: techniqueAnalysis.createdAt,
        metrics: techniqueAnalysis.metrics,
      })
      .from(techniqueAnalysis)
      .where(
        and(
          inArray(techniqueAnalysis.userId, studentIds),
          gte(techniqueAnalysis.createdAt, prevWeekStart),
          lt(techniqueAnalysis.createdAt, nextWeekStart)
        )
      );

    const scoreAgg = new Map<
      string,
      { thisSum: number; thisCount: number; prevSum: number; prevCount: number }
    >();
    for (const row of scoreRows) {
      const metrics = row.metrics as Record<string, unknown> | null | undefined;
      const ai = metrics?.ai_analysis as Record<string, unknown> | undefined;
      const scorePct = headlineScoreFromAnalysis(ai);
      if (scorePct == null || !Number.isFinite(scorePct)) continue;
      const cur = scoreAgg.get(row.userId) ?? {
        thisSum: 0,
        thisCount: 0,
        prevSum: 0,
        prevCount: 0,
      };
      if (row.createdAt >= thisWeekStart && row.createdAt < nextWeekStart) {
        cur.thisSum += scorePct;
        cur.thisCount += 1;
      } else if (row.createdAt >= prevWeekStart && row.createdAt < thisWeekStart) {
        cur.prevSum += scorePct;
        cur.prevCount += 1;
      }
      scoreAgg.set(row.userId, cur);
    }

    return res.json({
      students: rows.map((r) => ({
        ...(function () {
          const agg = scoreAgg.get(r.id);
          const currentWeekScore =
            agg && agg.thisCount > 0 ? Math.round(agg.thisSum / agg.thisCount) : 0;
          const lastWeekScore =
            agg && agg.prevCount > 0 ? Math.round(agg.prevSum / agg.prevCount) : 0;
          return { currentWeekScore, lastWeekScore };
        })(),
        id: r.id,
        name: r.name,
        image: r.image ?? null,
        username: r.username ?? null,
        areaLocation: r.areaLocation?.trim() || null,
        coachStudentRole: normalizeCoachStudentRole(r.coachStudentRole),
        pendingCoachReviewId: pendingByStudent.get(r.id) ?? null,
        hasUnreadMessage: unreadStudentIds.has(r.id),
      })),
    });
  } catch (e: any) {
    console.error("[Profile] coach-students GET error", e);
    return res.status(500).json({ error: "Failed to load coach students" });
  }
});

router.get("/student-coaches", async (req, res) => {
  try {
    const studentUserId = await resolveUserId(req);
    if (!studentUserId) return res.status(401).json({ error: "Unauthorized" });

    const links = await db.query.coachStudent.findMany({
      where: (cs, { eq: _eq }) => _eq(cs.studentUserId, studentUserId),
    });
    const coachIds = Array.from(new Set(links.map((l) => l.coachUserId).filter(Boolean)));
    if (coachIds.length === 0) {
      return res.json({ coaches: [] });
    }

    const rows = await db
      .select({
        id: user.id,
        name: user.name,
        image: user.image,
        coachStudentRole: userProfile.coachStudentRole,
      })
      .from(user)
      .leftJoin(userProfile, eq(userProfile.userId, user.id))
      .where(inArray(user.id, coachIds));

    return res.json({
      coaches: rows
        .filter((r) => normalizeCoachStudentRole(r.coachStudentRole) === "coach")
        .map((r) => ({
          id: r.id,
          name: r.name,
          image: r.image ?? null,
        })),
    });
  } catch (e: any) {
    console.error("[Profile] student-coaches GET error", e);
    return res.status(500).json({ error: "Failed to load coaches" });
  }
});

let coachStudentInviteTableReady: Promise<void> | null = null;

/** Local DBs may lag migrations — create the invite table once if missing. */
function ensureCoachStudentInviteTable(): Promise<void> {
  if (!coachStudentInviteTableReady) {
    coachStudentInviteTableReady = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS "coach_student_invite" (
          "id" text PRIMARY KEY NOT NULL,
          "coachUserId" text NOT NULL REFERENCES "user"("id") ON DELETE cascade,
          "studentUserId" text NOT NULL REFERENCES "user"("id") ON DELETE cascade,
          "status" text DEFAULT 'pending' NOT NULL,
          "createdAt" timestamp DEFAULT now() NOT NULL,
          "respondedAt" timestamp
        )
      `);
      await db.execute(sql`
        CREATE UNIQUE INDEX IF NOT EXISTS "coach_student_invite_pair_idx"
          ON "coach_student_invite" ("coachUserId", "studentUserId")
      `);
      await db.execute(sql`
        CREATE INDEX IF NOT EXISTS "coach_student_invite_student_idx"
          ON "coach_student_invite" ("studentUserId", "status")
      `);
    })().catch((e) => {
      coachStudentInviteTableReady = null;
      throw e;
    });
  }
  return coachStudentInviteTableReady;
}

async function userDisplayName(userId: string): Promise<string> {
  const row = await db.query.user.findFirst({
    where: (u, { eq: _eq }) => _eq(u.id, userId),
  });
  return row?.name?.trim() || "A player";
}

async function currentCoachForStudent(studentUserId: string): Promise<{ id: string; name: string } | null> {
  const links = await db.query.coachStudent.findMany({
    where: (cs, { eq: _eq }) => _eq(cs.studentUserId, studentUserId),
  });
  for (const link of links) {
    const role = await getCoachStudentRole(link.coachUserId);
    if (role !== "coach") continue;
    return { id: link.coachUserId, name: await userDisplayName(link.coachUserId) };
  }
  return null;
}

router.post("/coach-students", async (req, res) => {
  try {
    const coachUserId = await resolveUserId(req);
    if (!coachUserId) return res.status(401).json({ error: "Unauthorized" });

    const role = await getCoachStudentRole(coachUserId);
    if (role !== "coach") {
      return res.status(403).json({ error: "Only coaches can add students" });
    }

    const studentUserId = String(req.body?.studentUserId || "").trim();
    if (!studentUserId) return res.status(400).json({ error: "studentUserId is required" });
    if (studentUserId === coachUserId) {
      return res.status(400).json({ error: "Cannot add yourself as a student" });
    }

    const student = await db.query.user.findFirst({
      where: (u, { eq: _eq }) => _eq(u.id, studentUserId),
    });
    if (!student) return res.status(404).json({ error: "Student not found" });

    const existingLink = await db.query.coachStudent.findFirst({
      where: (cs, { and: _and, eq: _eq }) =>
        _and(_eq(cs.coachUserId, coachUserId), _eq(cs.studentUserId, studentUserId)),
    });
    if (existingLink) {
      return res.status(409).json({ error: "This user is already your student" });
    }

    await ensureCoachStudentInviteTable();

    const existingInvite = await db.query.coachStudentInvite.findFirst({
      where: (inv, { and: _and, eq: _eq }) =>
        _and(_eq(inv.coachUserId, coachUserId), _eq(inv.studentUserId, studentUserId)),
    });

    const inviteId = existingInvite?.id ?? randomUUID();
    if (existingInvite) {
      await db
        .update(coachStudentInvite)
        .set({ status: "pending", respondedAt: null, createdAt: new Date() })
        .where(eq(coachStudentInvite.id, existingInvite.id));
    } else {
      await db.insert(coachStudentInvite).values({
        id: inviteId,
        coachUserId,
        studentUserId,
        status: "pending",
      });
    }

    const coachName = await userDisplayName(coachUserId);
    await db.insert(userNotification).values({
      id: randomUUID(),
      userId: studentUserId,
      kind: "coach_invite",
      title: `${coachName} wants to be your coach`,
      body: null,
      refType: "coach_student_invite",
      refId: inviteId,
    });

    return res.json({ ok: true, inviteId, pending: true });
  } catch (e: any) {
    console.error("[Profile] coach-students POST error", e);
    return res.status(500).json({ error: "Failed to invite student" });
  }
});

/** Coach viewing a player's public profile: all-time average score, following count, invite state. */
router.get("/users/:userId/coach-view", async (req, res) => {
  try {
    const coachUserId = await resolveUserId(req);
    if (!coachUserId) return res.status(401).json({ error: "Unauthorized" });
    if ((await getCoachStudentRole(coachUserId)) !== "coach") {
      return res.status(403).json({ error: "Forbidden" });
    }
    const targetId = String(req.params.userId || "").trim();
    if (!targetId) return res.status(400).json({ error: "Missing user id" });

    await ensureCoachStudentInviteTable();
    const [analyses, following, link, invite] = await Promise.all([
      db
        .select({
          ai: sql<Record<string, unknown> | null>`${techniqueAnalysis.metrics} -> 'ai_analysis'`,
        })
        .from(techniqueAnalysis)
        .where(and(eq(techniqueAnalysis.userId, targetId), eq(techniqueAnalysis.status, "completed")))
        .orderBy(desc(techniqueAnalysis.createdAt))
        .limit(500),
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(follow)
        .where(eq(follow.followerUserId, targetId)),
      db.query.coachStudent.findFirst({
        where: (cs, { and: _and, eq: _eq }) =>
          _and(_eq(cs.coachUserId, coachUserId), _eq(cs.studentUserId, targetId)),
      }),
      db.query.coachStudentInvite.findFirst({
        where: (inv, { and: _and, eq: _eq }) =>
          _and(_eq(inv.coachUserId, coachUserId), _eq(inv.studentUserId, targetId)),
      }),
    ]);

    const scores = analyses
      .map((a) => headlineScoreFromAnalysis(a.ai))
      .filter((s): s is number => typeof s === "number" && Number.isFinite(s));
    const averageScore = scores.length
      ? Math.round(scores.reduce((sum, s) => sum + s, 0) / scores.length)
      : null;

    return res.json({
      averageScore,
      followingCount: Number(following[0]?.n ?? 0),
      inviteStatus: link ? "student" : invite?.status === "pending" ? "pending" : "none",
    });
  } catch (e: any) {
    console.error("[Profile] coach-view GET error", e);
    return res.status(500).json({ error: "Failed to load player" });
  }
});

router.get("/coach-student-invites/:inviteId", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    await ensureCoachStudentInviteTable();
    const inviteId = String(req.params.inviteId || "").trim();
    if (!inviteId) return res.status(400).json({ error: "inviteId is required" });

    const invite = await db.query.coachStudentInvite.findFirst({
      where: (inv, { eq: _eq }) => _eq(inv.id, inviteId),
    });
    if (!invite) return res.status(404).json({ error: "Invitation not found" });
    if (invite.studentUserId !== userId && invite.coachUserId !== userId) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const currentCoach = await currentCoachForStudent(invite.studentUserId);
    return res.json({
      invite: {
        id: invite.id,
        status: invite.status,
        coachUserId: invite.coachUserId,
        coachName: await userDisplayName(invite.coachUserId),
        studentUserId: invite.studentUserId,
        currentCoachId: currentCoach?.id ?? null,
        currentCoachName: currentCoach && currentCoach.id !== invite.coachUserId ? currentCoach.name : null,
      },
    });
  } catch (e: any) {
    console.error("[Profile] coach-student-invite GET error", e);
    return res.status(500).json({ error: "Failed to load invitation" });
  }
});

router.post("/coach-student-invites/:inviteId/accept", async (req, res) => {
  try {
    const studentUserId = await resolveUserId(req);
    if (!studentUserId) return res.status(401).json({ error: "Unauthorized" });

    await ensureCoachStudentInviteTable();
    const inviteId = String(req.params.inviteId || "").trim();
    if (!inviteId) return res.status(400).json({ error: "inviteId is required" });

    const invite = await db.query.coachStudentInvite.findFirst({
      where: (inv, { eq: _eq }) => _eq(inv.id, inviteId),
    });
    if (!invite || invite.studentUserId !== studentUserId) {
      return res.status(404).json({ error: "Invitation not found" });
    }
    if (invite.status !== "pending") {
      return res.status(409).json({ error: "This invitation is no longer pending" });
    }

    const coachRole = await getCoachStudentRole(invite.coachUserId);
    if (coachRole !== "coach") {
      return res.status(409).json({ error: "This user is no longer a coach" });
    }

    const previousLinks = await db.query.coachStudent.findMany({
      where: (cs, { eq: _eq }) => _eq(cs.studentUserId, studentUserId),
    });
    if (previousLinks.length > 0) {
      await db.delete(coachStudent).where(eq(coachStudent.studentUserId, studentUserId));
    }

    await db
      .insert(coachStudent)
      .values({
        id: randomUUID(),
        coachUserId: invite.coachUserId,
        studentUserId,
      })
      .onConflictDoNothing();

    const studentRole = await getCoachStudentRole(studentUserId);
    if (studentRole !== "coach") {
      await setCoachStudentRole(studentUserId, "student");
    }

    const now = new Date();
    await db
      .update(coachStudentInvite)
      .set({ status: "accepted", respondedAt: now })
      .where(eq(coachStudentInvite.id, invite.id));

    await db
      .update(coachStudentInvite)
      .set({ status: "declined", respondedAt: now })
      .where(
        and(
          eq(coachStudentInvite.studentUserId, studentUserId),
          eq(coachStudentInvite.status, "pending")
        )
      );

    const studentName = await userDisplayName(studentUserId);
    await db.insert(userNotification).values({
      id: randomUUID(),
      userId: invite.coachUserId,
      kind: "coach_invite_accepted",
      title: `${studentName} accepted your coach invitation`,
      body: null,
      refType: "user",
      refId: studentUserId,
    });

    void onFriendLinked(studentUserId).catch((err) => {
      console.error("[Gamification] friend link hook failed", err);
    });

    return res.json({ ok: true, coachUserId: invite.coachUserId });
  } catch (e: any) {
    console.error("[Profile] coach-student-invite accept error", e);
    return res.status(500).json({ error: "Failed to accept invitation" });
  }
});

router.delete("/coach-students/:studentUserId", async (req, res) => {
  try {
    const coachUserId = await resolveUserId(req);
    if (!coachUserId) return res.status(401).json({ error: "Unauthorized" });

    const role = await getCoachStudentRole(coachUserId);
    if (role !== "coach") {
      return res.status(403).json({ error: "Only coaches can remove students" });
    }

    const studentUserId = String(req.params.studentUserId || "").trim();
    if (!studentUserId) return res.status(400).json({ error: "studentUserId is required" });

    const link = await db.query.coachStudent.findFirst({
      where: (cs, { and: _and, eq: _eq }) =>
        _and(_eq(cs.coachUserId, coachUserId), _eq(cs.studentUserId, studentUserId)),
    });
    if (!link) return res.status(404).json({ error: "This user is not in your student list" });

    await db.delete(coachStudent).where(eq(coachStudent.id, link.id));

    const studentRole = await getCoachStudentRole(studentUserId);
    if (studentRole === "student") {
      const remaining = await db.query.coachStudent.findFirst({
        where: (cs, { eq: _eq }) => _eq(cs.studentUserId, studentUserId),
      });
      if (!remaining) await setCoachStudentRole(studentUserId, "none");
    }

    return res.json({ ok: true });
  } catch (e: any) {
    console.error("[Profile] coach-students DELETE error", e);
    return res.status(500).json({ error: "Failed to remove student" });
  }
});

router.post("/promote-student-to-coach", async (req, res) => {
  try {
    const coachUserId = await resolveUserId(req);
    if (!coachUserId) return res.status(401).json({ error: "Unauthorized" });

    const role = await getCoachStudentRole(coachUserId);
    if (role !== "coach") {
      return res.status(403).json({ error: "Only coaches can promote students" });
    }

    const targetUserId = String(req.body?.targetUserId || "").trim();
    if (!targetUserId) return res.status(400).json({ error: "targetUserId is required" });

    const relation = await db.query.coachStudent.findFirst({
      where: (cs, { eq: _eq, and: _and }) =>
        _and(_eq(cs.coachUserId, coachUserId), _eq(cs.studentUserId, targetUserId)),
    });
    if (!relation) {
      return res.status(404).json({ error: "This user is not in your student list" });
    }

    await setCoachStudentRole(targetUserId, "coach");
    return res.json({ ok: true });
  } catch (e: any) {
    console.error("[Profile] promote-student-to-coach error", e);
    return res.status(500).json({ error: "Failed to promote student" });
  }
});

router.post("/admin-grant-coach", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const providedPassword = String(req.headers["x-xevo-admin-hub-password"] || "").trim();
    if (!providedPassword || providedPassword !== ADMIN_HUB_GATE_PASSWORD) {
      return res.status(403).json({ error: "Invalid admin password" });
    }

    const targetUserId = String(req.body?.targetUserId || "").trim();
    if (!targetUserId) return res.status(400).json({ error: "targetUserId is required" });

    const target = await db.query.user.findFirst({
      where: (u, { eq: _eq }) => _eq(u.id, targetUserId),
    });
    if (!target) return res.status(404).json({ error: "User not found" });

    await setCoachStudentRole(targetUserId, "coach");
    return res.json({ ok: true });
  } catch (e: any) {
    console.error("[Profile] admin-grant-coach error", e);
    return res.status(500).json({ error: "Failed to set coach role" });
  }
});

router.post("/admin-revoke-coach", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const providedPassword = String(req.headers["x-xevo-admin-hub-password"] || "").trim();
    if (!adminHubPasswordValid(providedPassword, ADMIN_HUB_GATE_PASSWORD)) {
      return res.status(403).json({ error: "Invalid admin password" });
    }

    const targetUserId = String(req.body?.targetUserId || "").trim();
    if (!targetUserId) return res.status(400).json({ error: "targetUserId is required" });

    const target = await db.query.user.findFirst({
      where: (u, { eq: _eq }) => _eq(u.id, targetUserId),
    });
    if (!target) return res.status(404).json({ error: "User not found" });

    const currentRole = await getCoachStudentRole(targetUserId);
    if (currentRole !== "coach") {
      return res.status(400).json({ error: "User is not a coach" });
    }

    const coachedLinks = await db.query.coachStudent.findMany({
      where: (cs, { eq: _eq }) => _eq(cs.coachUserId, targetUserId),
    });
    if (coachedLinks.length > 0) {
      await db.delete(coachStudent).where(eq(coachStudent.coachUserId, targetUserId));
      for (const link of coachedLinks) {
        const remaining = await db.query.coachStudent.findFirst({
          where: (cs, { eq: _eq }) => _eq(cs.studentUserId, link.studentUserId),
        });
        if (!remaining && (await getCoachStudentRole(link.studentUserId)) === "student") {
          await setCoachStudentRole(link.studentUserId, "none");
        }
      }
    }

    const studentLink = await db.query.coachStudent.findFirst({
      where: (cs, { eq: _eq }) => _eq(cs.studentUserId, targetUserId),
    });
    const nextRole = roleAfterCoachRevoke(!!studentLink);
    await setCoachStudentRole(targetUserId, nextRole);
    return res.json({ ok: true, coachStudentRole: nextRole });
  } catch (e: any) {
    console.error("[Profile] admin-revoke-coach error", e);
    return res.status(500).json({ error: "Failed to revoke coach role" });
  }
});

async function coachStudentLinkForPeer(requesterId: string, peerUserId: string) {
  return db.query.coachStudent.findFirst({
    where: (cs, { or, and, eq: _eq }) =>
      or(
        and(_eq(cs.coachUserId, requesterId), _eq(cs.studentUserId, peerUserId)),
        and(_eq(cs.studentUserId, requesterId), _eq(cs.coachUserId, peerUserId))
      ),
  });
}

async function ensureCoachStudentChatRow(coachStudentId: string): Promise<string> {
  const existing = await db
    .select({ id: coachStudentChat.id })
    .from(coachStudentChat)
    .where(eq(coachStudentChat.coachStudentId, coachStudentId))
    .limit(1);
  if (existing[0]?.id) return existing[0].id;
  const id = randomUUID();
  const now = new Date();
  await db.insert(coachStudentChat).values({
    id,
    coachStudentId,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

let chatOnlineColumnReady: Promise<void> | null = null;

/** Local/ngrok DBs may lag migrations — add the presence column once if missing. */
function ensureChatOnlineColumn(): Promise<void> {
  if (!chatOnlineColumnReady) {
    chatOnlineColumnReady = db
      .execute(
        sql`ALTER TABLE "user_profile" ADD COLUMN IF NOT EXISTS "chatOnline" boolean NOT NULL DEFAULT true`
      )
      .then(() => undefined)
      .catch((e) => {
        chatOnlineColumnReady = null;
        throw e;
      });
  }
  return chatOnlineColumnReady;
}

async function readChatOnline(userId: string): Promise<boolean> {
  await ensureChatOnlineColumn();
  const row = await db
    .select({ chatOnline: userProfile.chatOnline })
    .from(userProfile)
    .where(eq(userProfile.userId, userId))
    .limit(1);
  if (!row[0]) return true;
  return row[0].chatOnline !== false;
}

async function writeChatOnline(userId: string, online: boolean): Promise<void> {
  await ensureChatOnlineColumn();
  const now = new Date();
  await db
    .insert(userProfile)
    .values({
      userId,
      chatOnline: online,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: userProfile.userId,
      set: {
        chatOnline: online,
        updatedAt: now,
      },
    });
}

function chatMediaTypeFromUpload(file: {
  mimetype?: string;
  originalname?: string;
}): "image" | "video" {
  const mime = String(file.mimetype || "").toLowerCase();
  const name = String(file.originalname || "").toLowerCase();
  if (mime.startsWith("video/") || /\.(mp4|mov|m4v|webm)$/i.test(name)) return "video";
  return "image";
}

function isAllowedChatMediaUrl(url: string): boolean {
  if (url.startsWith("/uploads/chat/")) return true;
  if (/^https:\/\//i.test(url)) return true;
  return false;
}

function serializeChatMessage(row: {
  id: string;
  chatId: string;
  senderUserId: string;
  kind: string;
  body: string;
  metadata: Record<string, unknown> | null;
  createdAt: Date | string;
}) {
  const createdAt =
    row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt);
  return {
    id: row.id,
    chatId: row.chatId,
    senderUserId: row.senderUserId,
    kind: row.kind,
    body: row.body,
    metadata: row.metadata ?? null,
    createdAt,
  };
}

/** Private coach ↔ student messages (one chat per `coach_student` row). */
router.get("/coach-student-chat/:peerUserId/messages", async (req, res) => {
  try {
    const requesterId = await resolveUserId(req);
    if (!requesterId) return res.status(401).json({ error: "Unauthorized" });

    const peerUserId = String(req.params?.peerUserId || "").trim();
    if (!peerUserId) return res.status(400).json({ error: "Missing peer user id" });

    const link = await coachStudentLinkForPeer(requesterId, peerUserId);
    if (!link) {
      return res.status(403).json({ error: "No coach-student link with this user" });
    }

    const chatId = await ensureCoachStudentChatRow(link.id);
    const rows = await db
      .select()
      .from(coachStudentChatMessage)
      .where(eq(coachStudentChatMessage.chatId, chatId))
      .orderBy(desc(coachStudentChatMessage.createdAt))
      .limit(200);

    const chronological = [...rows].reverse().map((row) => serializeChatMessage(row));
    const readAt = new Date();
    await db
      .update(coachStudentChat)
      .set(
        link.coachUserId === requesterId
          ? { coachLastReadAt: readAt, updatedAt: readAt }
          : { studentLastReadAt: readAt, updatedAt: readAt }
      )
      .where(eq(coachStudentChat.id, chatId));
    const [peerOnline, myOnline] = await Promise.all([
      readChatOnline(peerUserId),
      readChatOnline(requesterId),
    ]);
    return res.json({
      chatId,
      messages: chronological,
      peerOnline,
      myOnline,
    });
  } catch (e: any) {
    console.error("[Profile] coach-student-chat GET error", e);
    return res.status(500).json({ error: "Failed to load messages" });
  }
});

/** Set the requester's chat presence (shown to linked peers). */
router.post("/coach-student-chat/presence", async (req, res) => {
  try {
    const requesterId = await resolveUserId(req);
    if (!requesterId) return res.status(401).json({ error: "Unauthorized" });

    const raw = (req.body as { online?: unknown })?.online;
    if (typeof raw !== "boolean") {
      return res.status(400).json({ error: "online must be a boolean" });
    }

    await writeChatOnline(requesterId, raw);
    return res.json({ ok: true, online: raw });
  } catch (e: any) {
    console.error("[Profile] coach-student-chat presence error", e);
    return res.status(500).json({ error: "Failed to update presence" });
  }
});

/** Upload an image/video for the open coach ↔ student thread. */
router.post(
  "/coach-student-chat/:peerUserId/media",
  chatUpload.single("file"),
  async (req, res) => {
    try {
      const requesterId = await resolveUserId(req);
      if (!requesterId) return res.status(401).json({ error: "Unauthorized" });

      const peerUserId = String(req.params?.peerUserId || "").trim();
      if (!peerUserId) return res.status(400).json({ error: "Missing peer user id" });

      const link = await coachStudentLinkForPeer(requesterId, peerUserId);
      if (!link) {
        return res.status(403).json({ error: "No coach-student link with this user" });
      }

      const file = req.file;
      if (!file?.buffer?.length) {
        return res.status(400).json({ error: "No media file" });
      }

      const mediaType = chatMediaTypeFromUpload(file);
      const ext =
        path.extname(file.originalname || "") ||
        (mediaType === "video" ? ".mp4" : ".jpg");
      const fileName = `${requesterId}-${randomUUID()}${ext}`;

      if (!fs.existsSync(CHAT_UPLOAD_ROOT)) {
        fs.mkdirSync(CHAT_UPLOAD_ROOT, { recursive: true });
      }
      const absPath = path.join(CHAT_UPLOAD_ROOT, fileName);
      await fs.promises.writeFile(absPath, file.buffer);
      let url = `/uploads/chat/${fileName}`;

      if (isCloudinaryConfigured()) {
        try {
          url = await uploadBufferToCloudinary(file.buffer, {
            folder: "xevo/chat",
            publicId: path.parse(fileName).name,
            resourceType: mediaType,
            filenameHint: fileName,
          });
        } catch (e) {
          console.warn("[Profile] chat media Cloudinary upload failed; using local URL", e);
        }
      }

      return res.json({ ok: true, url, mediaType });
    } catch (e: any) {
      console.error("[Profile] coach-student-chat media error", e);
      return res.status(500).json({ error: "Failed to upload media" });
    }
  }
);

router.post("/coach-student-chat/:peerUserId/messages", async (req, res) => {
  try {
    const requesterId = await resolveUserId(req);
    if (!requesterId) return res.status(401).json({ error: "Unauthorized" });

    const peerUserId = String(req.params?.peerUserId || "").trim();
    if (!peerUserId) return res.status(400).json({ error: "Missing peer user id" });

    const raw = (req.body ?? {}) as {
      body?: unknown;
      kind?: unknown;
      mediaUrl?: unknown;
      mediaType?: unknown;
      metadata?: unknown;
    };
    const bodyText = String(raw.body ?? "").trim();
    if (bodyText.length > 8000) return res.status(400).json({ error: "Message too long" });

    const mediaUrlRaw =
      typeof raw.mediaUrl === "string"
        ? raw.mediaUrl.trim()
        : raw.metadata &&
            typeof raw.metadata === "object" &&
            typeof (raw.metadata as { mediaUrl?: unknown }).mediaUrl === "string"
          ? String((raw.metadata as { mediaUrl: string }).mediaUrl).trim()
          : "";
    const mediaTypeRaw =
      typeof raw.mediaType === "string"
        ? raw.mediaType.trim().toLowerCase()
        : raw.metadata &&
            typeof raw.metadata === "object" &&
            typeof (raw.metadata as { mediaType?: unknown }).mediaType === "string"
          ? String((raw.metadata as { mediaType: string }).mediaType).trim().toLowerCase()
          : "";

    if (!bodyText && !mediaUrlRaw) {
      return res.status(400).json({ error: "body or mediaUrl is required" });
    }
    if (mediaUrlRaw && !isAllowedChatMediaUrl(mediaUrlRaw)) {
      return res.status(400).json({ error: "Invalid mediaUrl" });
    }

    const mediaType =
      mediaTypeRaw === "video" || mediaTypeRaw === "image"
        ? mediaTypeRaw
        : mediaUrlRaw
          ? "image"
          : null;
    const kind =
      mediaType === "video" ? "video" : mediaType === "image" ? "image" : "text";
    const metadata =
      mediaUrlRaw && mediaType
        ? ({ mediaUrl: mediaUrlRaw, mediaType } as Record<string, unknown>)
        : null;

    const link = await coachStudentLinkForPeer(requesterId, peerUserId);
    if (!link) {
      return res.status(403).json({ error: "No coach-student link with this user" });
    }

    const chatId = await ensureCoachStudentChatRow(link.id);
    const msgId = randomUUID();
    const now = new Date();
    await db.insert(coachStudentChatMessage).values({
      id: msgId,
      chatId,
      senderUserId: requesterId,
      kind,
      body: bodyText || (mediaType === "video" ? "Video" : mediaType === "image" ? "Photo" : ""),
      metadata,
      createdAt: now,
    });
    await db
      .update(coachStudentChat)
      .set({ lastMessageAt: now, updatedAt: now })
      .where(eq(coachStudentChat.id, chatId));

    return res.json({
      message: serializeChatMessage({
        id: msgId,
        chatId,
        senderUserId: requesterId,
        kind,
        body: bodyText || (mediaType === "video" ? "Video" : mediaType === "image" ? "Photo" : ""),
        metadata,
        createdAt: now,
      }),
    });
  } catch (e: any) {
    console.error("[Profile] coach-student-chat POST error", e);
    return res.status(500).json({ error: "Failed to send message" });
  }
});

router.get("/notifications", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const notifications = await db.query.userNotification.findMany({
      where: (n, { eq: _eq }) => _eq(n.userId, userId),
      orderBy: (n, { desc: _desc }) => [_desc(n.createdAt)],
      limit: 200,
    });

    return res.json({ notifications });
  } catch (e: any) {
    console.error("[Profile] notifications GET error", e);
    return res.status(500).json({ error: "Failed to load notifications" });
  }
});

router.post("/notifications/:id/read", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    const id = String(req.params?.id || "").trim();
    if (!id) return res.status(400).json({ error: "Missing notification id" });

    const row = await db.query.userNotification.findFirst({
      where: (n, { and: _and, eq: _eq }) =>
        _and(_eq(n.id, id), _eq(n.userId, userId)),
    });
    if (!row) return res.status(404).json({ error: "Notification not found" });

    if (!row.readAt) {
      await db
        .update(userNotification)
        .set({ readAt: new Date() })
        .where(and(eq(userNotification.id, id), eq(userNotification.userId, userId)));
    }

    return res.json({ ok: true });
  } catch (e: any) {
    console.error("[Profile] notifications read error", e);
    return res.status(500).json({ error: "Failed to mark notification read" });
  }
});

export default router;
