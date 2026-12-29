import express from "express";
import multer from "multer";
import { fromNodeHeaders } from "better-auth/node";
import { randomUUID } from "crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import fs from "fs";
import path from "path";
import { v2 as cloudinary } from "cloudinary";
import { auth } from "../auth";
import {
  db,
  coachGalleryPhoto,
  coachProfileReview,
  coachProfileSection,
  coachReviewAnnotation,
  coachSentVideo,
  coachStudent,
  coachVideoReview,
  techniqueAnalysis,
  techniqueVideo,
  user,
  userNotification,
  userProfile,
} from "../db";
import { sendCoachReviewReadyEmail } from "../lib/email/sendCoachReviewReadyEmail";
import {
  headlineScoreFromAnalysis,
  storedAiBreakdownToPercent,
  storedAiConfidenceToPercent,
} from "../technique/techniqueScoreScale";
import { deriveHumanShotLabelFromMetrics } from "../train/trainShotDisplay";
import { onCoachReviewCompleted } from "../gamification/service";
import {
  type CoachAnnotationRow,
  coachMarksForClient,
  commentTonesForReview,
  normalizeCoachAnnotations,
} from "./coachAnnotations";
import { normalizeSpecialties } from "./coachSpecialties";
import {
  createPlaylistVideo,
  getPlaylistVideo,
  isCoachStudent,
  listPlaylistVideos,
  listReceivedVideos,
  parseDifficulty,
  playlistByVideoIds,
  playlistVideoForClient,
  setPlaylistDifficulty,
  sharePlaylistWithStudent,
} from "./coachPlaylist";

const router = express.Router();
router.use(express.json({ limit: "50mb" }));
router.use(express.urlencoded({ extended: true, limit: "50mb" }));

function isSafeImageUri(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const s = value.trim();
  if (!s) return false;
  if (/^https?:\/\//i.test(s)) return true;
  if (/^\/uploads\//i.test(s)) return true;
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(s)) return true;
  return false;
}

const COACH_REVIEW_UPLOAD_ROOT = path.join(
  process.cwd(),
  "uploads",
  "coach-review"
);

const COACH_SENT_VIDEO_MAX_BYTES = 50 * 1024 * 1024;
const TECHNIQUE_UPLOAD_ROOT = path.join(process.cwd(), "uploads", "technique");
const COACH_GALLERY_UPLOAD_ROOT = path.join(
  process.cwd(),
  "uploads",
  "coach-gallery"
);
const COACH_GALLERY_MAX_BYTES = 8 * 1024 * 1024;
const COACH_GALLERY_MAX_FILES = 8;

const sentVideoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: COACH_SENT_VIDEO_MAX_BYTES },
  fileFilter: (_req, file, cb) => {
    const allowed = ["video/mp4", "video/quicktime"];
    if (allowed.includes(file.mimetype)) return cb(null, true);
    cb(new Error("Only MP4 and MOV videos up to 50MB are allowed"));
  },
});

const galleryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: COACH_GALLERY_MAX_BYTES, files: COACH_GALLERY_MAX_FILES },
  fileFilter: (_req, file, cb) => {
    if (String(file.mimetype || "").toLowerCase().startsWith("image/")) {
      return cb(null, true);
    }
    cb(new Error("Only image files are allowed"));
  },
});

function galleryExtForMime(mime: string, originalName?: string): string {
  const fromName = path.extname(originalName || "").toLowerCase();
  if (fromName === ".png" || fromName === ".jpg" || fromName === ".jpeg" || fromName === ".webp") {
    return fromName === ".jpeg" ? ".jpg" : fromName;
  }
  const low = mime.toLowerCase();
  if (low.includes("png")) return ".png";
  if (low.includes("webp")) return ".webp";
  if (low.includes("jpeg") || low.includes("jpg")) return ".jpg";
  return ".jpg";
}

function parseDataImage(imageUri: string): { mime: string; base64: string } | null {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(imageUri.trim());
  if (!m) return null;
  return { mime: m[1], base64: m[2].replace(/\s+/g, "") };
}

function extForMime(mime: string): string {
  const low = mime.toLowerCase();
  if (low.includes("png")) return ".png";
  if (low.includes("webp")) return ".webp";
  if (low.includes("jpeg") || low.includes("jpg")) return ".jpg";
  return ".png";
}

let cloudinaryReady = false;
function initCloudinaryIfConfigured(): boolean {
  if (cloudinaryReady) return true;
  const cloudName = String(process.env.CLOUDINARY_CLOUD_NAME || "").trim();
  const apiKey = String(process.env.CLOUDINARY_API_KEY || "").trim();
  const apiSecret = String(process.env.CLOUDINARY_API_SECRET || "").trim();
  const cloudinaryUrl = String(process.env.CLOUDINARY_URL || "").trim();
  if (!cloudinaryUrl && (!cloudName || !apiKey || !apiSecret)) return false;
  cloudinary.config(
    cloudinaryUrl
      ? { secure: true }
      : {
          cloud_name: cloudName,
          api_key: apiKey,
          api_secret: apiSecret,
          secure: true,
        }
  );
  cloudinaryReady = true;
  return true;
}

async function uploadAnnotationToCloudinary(
  imageUri: string,
  reviewId: string,
  idx: number
): Promise<string | null> {
  if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(imageUri)) return null;
  if (!initCloudinaryIfConfigured()) return null;
  try {
    const result = await cloudinary.uploader.upload(imageUri, {
      folder: "xevo/coach-review",
      public_id: `${reviewId}-${Date.now()}-${idx}`,
      overwrite: true,
      resource_type: "image",
    });
    return typeof result?.secure_url === "string" ? result.secure_url : null;
  } catch {
    return null;
  }
}

async function persistCoachAnnotationImages(
  reviewId: string,
  rows: CoachAnnotationRow[]
): Promise<CoachAnnotationRow[]> {
  if (!fs.existsSync(COACH_REVIEW_UPLOAD_ROOT)) {
    fs.mkdirSync(COACH_REVIEW_UPLOAD_ROOT, { recursive: true });
  }
  const out: CoachAnnotationRow[] = [];
  console.log("[Coach] persistCoachAnnotationImages:start", {
    reviewId,
    inputCount: rows.length,
  });
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    console.log("[Coach] persistCoachAnnotationImages:row", {
      reviewId,
      idx: i,
      hasImageUri: !!row.imageUri,
      imagePrefix: row.imageUri ? row.imageUri.slice(0, 36) : null,
      hasComment: !!row.comment,
      hasCloudinaryUrl: !!row.cloudinaryUrl,
      timeMs: row.timeMs,
    });
    if (!row.imageUri) {
      out.push({ ...row, imageUri: "", cloudinaryUrl: row.cloudinaryUrl ?? null });
      continue;
    }
    const cloudinaryUrl = await uploadAnnotationToCloudinary(
      row.imageUri,
      reviewId,
      i
    );
    if (cloudinaryUrl) {
      out.push({
        ...row,
        imageUri: cloudinaryUrl,
        cloudinaryUrl,
      });
      console.log("[Coach] persistCoachAnnotationImages:row:cloudinary", {
        reviewId,
        idx: i,
        cloudinaryUrlPrefix: cloudinaryUrl.slice(0, 60),
      });
      continue;
    }
    const parsed = parseDataImage(row.imageUri);
    if (!parsed) {
      out.push(row);
      console.log("[Coach] persistCoachAnnotationImages:row:kept-original", {
        reviewId,
        idx: i,
        reason: "not-data-image",
      });
      continue;
    }
    try {
      const ext = extForMime(parsed.mime);
      const fileName = `${reviewId}-${Date.now()}-${i}${ext}`;
      const filePath = path.join(COACH_REVIEW_UPLOAD_ROOT, fileName);
      const buf = Buffer.from(parsed.base64, "base64");
      await fs.promises.writeFile(filePath, buf);
      out.push({
        ...row,
        imageUri: `/uploads/coach-review/${fileName}`,
        cloudinaryUrl: row.cloudinaryUrl ?? null,
      });
      console.log("[Coach] persistCoachAnnotationImages:row:local-upload", {
        reviewId,
        idx: i,
        imageUri: `/uploads/coach-review/${fileName}`,
      });
    } catch {
      // Keep original value as fallback if disk write fails.
      out.push(row);
      console.log("[Coach] persistCoachAnnotationImages:row:disk-write-failed", {
        reviewId,
        idx: i,
      });
    }
  }
  console.log("[Coach] persistCoachAnnotationImages:done", {
    reviewId,
    outputCount: out.length,
    cloudinaryCount: out.filter((r) => /^https?:\/\//i.test(r.imageUri)).length,
    uploadPathCount: out.filter((r) => /^\/uploads\//i.test(r.imageUri)).length,
    dataUriCount: out.filter((r) => /^data:image\//i.test(r.imageUri)).length,
    emptyImageCount: out.filter((r) => !r.imageUri).length,
  });
  return out;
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

  return sessionRow?.userId ?? null;
}

function deriveShotLabelFromAnalysis(analysis: typeof techniqueAnalysis.$inferSelect | null): string | null {
  if (!analysis?.metrics || typeof analysis.metrics !== "object") return null;
  const label = deriveHumanShotLabelFromMetrics(analysis.metrics as Record<string, unknown>);
  return label === "Technique" ? null : label;
}

router.get("/review/:id", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const id = String(req.params?.id || "").trim();
    if (!id) return res.status(400).json({ error: "Missing review id" });

    const review = await db.query.coachVideoReview.findFirst({
      where: (r, { eq: _eq }) => _eq(r.id, id),
    });
    if (!review) return res.status(404).json({ error: "Review not found" });

    const canRead =
      review.coachUserId === userId || review.studentUserId === userId;
    if (!canRead) return res.status(403).json({ error: "Forbidden" });

    if (review.coachUserId === userId && !review.coachViewedAt) {
      await db
        .update(coachVideoReview)
        .set({ coachViewedAt: new Date(), updatedAt: new Date() })
        .where(eq(coachVideoReview.id, review.id));
    }

    const video = await db.query.techniqueVideo.findFirst({
      where: (v, { eq: _eq }) => _eq(v.id, review.techniqueVideoId),
    });
    if (!video) return res.status(404).json({ error: "Video not found" });

    let analysis = review.techniqueAnalysisId
      ? await db.query.techniqueAnalysis.findFirst({
          where: (a, { eq: _eq }) => _eq(a.id, review.techniqueAnalysisId!),
        })
      : null;

    if (!analysis) {
      analysis = await db.query.techniqueAnalysis.findFirst({
        where: (a, { and: _and, eq: _eq }) =>
          _and(
            _eq(a.techniqueVideoId, review.techniqueVideoId),
            _eq(a.userId, review.studentUserId)
          ),
        orderBy: (a, { desc: _desc }) => [_desc(a.createdAt)],
      });
      if (analysis && !review.techniqueAnalysisId) {
        await db
          .update(coachVideoReview)
          .set({ techniqueAnalysisId: analysis.id, updatedAt: new Date() })
          .where(eq(coachVideoReview.id, review.id));
      }
    }

    const ai = (analysis?.metrics as Record<string, unknown> | null | undefined)
      ?.ai_analysis as Record<string, unknown> | undefined;
    const scorePercent = headlineScoreFromAnalysis(ai);
    const breakdown = storedAiBreakdownToPercent(ai);
    const confidence = storedAiConfidenceToPercent(ai);
    const rating = typeof ai?.rating === "string" ? ai.rating : null;
    const annRows = await db.query.coachReviewAnnotation.findMany({
      where: (a, { eq: _eq }) => _eq(a.reviewId, review.id),
      orderBy: (a, { asc: _asc }) => [_asc(a.timeMs), _asc(a.createdAt)],
      limit: 200,
    });
    const coachMarksForClientResponse = coachMarksForClient(
      review.coachMarksJson,
      annRows.map((a) => ({
        imageUri: a.imageUri,
        cloudinaryUrl: a.cloudinaryUrl ?? null,
        comment: a.comment ?? "",
        timeMs: a.timeMs,
        tone: a.tone ?? null,
      }))
    );

    return res.json({
      review: {
        id: review.id,
        status: review.status,
        techniqueVideoId: review.techniqueVideoId,
        techniqueAnalysisId: analysis?.id ?? review.techniqueAnalysisId ?? null,
        videoPath: `/technique/video/${review.techniqueVideoId}`,
        coachFeedbackText: review.coachFeedbackText ?? null,
        coachMarksJson: coachMarksForClientResponse.length > 0 ? coachMarksForClientResponse : null,
        submittedAt: review.submittedAt ?? null,
        aiSummary: {
          score: scorePercent,
          rating,
          techniqueScore: breakdown.technique,
          outcomeScore: breakdown.outcome,
          tacticsScore: breakdown.tactics,
          confidenceScore: confidence.score,
          confidenceBand: confidence.band,
          shotLabel: deriveShotLabelFromAnalysis(analysis ?? null),
        },
      },
    });
  } catch (e: any) {
    console.error("[Coach] review GET error", e);
    return res.status(500).json({ error: "Failed to load coach review" });
  }
});

router.post("/review/:id/submit", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const id = String(req.params?.id || "").trim();
    if (!id) return res.status(400).json({ error: "Missing review id" });

    const review = await db.query.coachVideoReview.findFirst({
      where: (r, { eq: _eq }) => _eq(r.id, id),
    });
    if (!review) return res.status(404).json({ error: "Review not found" });
    if (review.coachUserId !== userId) {
      return res.status(403).json({ error: "Only the assigned coach can submit this review" });
    }

    const now = new Date();
    const coachFeedbackTextRaw = req.body?.coachFeedbackText;
    const coachFeedbackText =
      typeof coachFeedbackTextRaw === "string" && coachFeedbackTextRaw.trim().length > 0
        ? coachFeedbackTextRaw.trim()
        : null;
    console.log("[Coach] review submit payload", {
      reviewId: id,
      coachUserId: userId,
      hasFeedback: !!coachFeedbackText,
      inputIsArray: Array.isArray(req.body?.coachMarksJson),
      inputCount: Array.isArray(req.body?.coachMarksJson)
        ? req.body.coachMarksJson.length
        : 0,
    });
    const normalizedAnnotations = normalizeCoachAnnotations(req.body?.coachMarksJson);
    console.log("[Coach] review submit normalized", {
      reviewId: id,
      normalizedCount: normalizedAnnotations.length,
      normalizedWithImage: normalizedAnnotations.filter((r) => !!r.imageUri).length,
      normalizedWithCloudinaryUrl: normalizedAnnotations.filter((r) => !!r.cloudinaryUrl)
        .length,
    });
    if (
      Array.isArray(req.body?.coachMarksJson) &&
      req.body.coachMarksJson.length > 0 &&
      normalizedAnnotations.length === 0
    ) {
      return res
        .status(400)
        .json({ error: "Annotations must include a comment or image. Please try again." });
    }
    const persistedAnnotations = await persistCoachAnnotationImages(
      id,
      normalizedAnnotations
    );
    console.log("[Coach] review submit persisted", {
      reviewId: id,
      persistedCount: persistedAnnotations.length,
      persistedWithImage: persistedAnnotations.filter((r) => !!r.imageUri).length,
      persistedWithCloudinaryUrl: persistedAnnotations.filter((r) => !!r.cloudinaryUrl)
        .length,
      persistedEmptyImage: persistedAnnotations.filter((r) => !r.imageUri).length,
    });
    const coachMarksJson =
      persistedAnnotations.length > 0 ? persistedAnnotations : null;

    await db
      .delete(coachReviewAnnotation)
      .where(eq(coachReviewAnnotation.reviewId, id));
    if (persistedAnnotations.length > 0) {
      await db.insert(coachReviewAnnotation).values(
        persistedAnnotations.map((ann) => ({
          id: randomUUID(),
          reviewId: id,
          imageUri: ann.imageUri || "",
          cloudinaryUrl: ann.cloudinaryUrl ?? null,
          comment: ann.comment || null,
          timeMs: ann.timeMs,
          tone: ann.tone ?? null,
          createdAt: now,
        }))
      );
    }

    await db
      .update(coachVideoReview)
      .set({
        status: "completed",
        coachFeedbackText,
        coachMarksJson,
        submittedAt: now,
        updatedAt: now,
      })
      .where(and(eq(coachVideoReview.id, id), eq(coachVideoReview.coachUserId, userId)));

    const reviewedAnalysis = review.techniqueAnalysisId
      ? await db.query.techniqueAnalysis.findFirst({
          where: (a, { eq: _eq }) => _eq(a.id, review.techniqueAnalysisId!),
        })
      : null;
    const reviewedShot = deriveShotLabelFromAnalysis(reviewedAnalysis ?? null)?.trim();
    await db.insert(userNotification).values({
      id: randomUUID(),
      userId: review.studentUserId,
      kind: "coach_review_ready",
      title: "Your coach reviewed your video",
      body: coachFeedbackText
        ? coachFeedbackText.slice(0, 180)
        : reviewedShot
          ? `Tap to see the feedback on your ${reviewedShot}.`
          : "Tap to see your coach's feedback.",
      refType: "coach_video_review",
      refId: review.id,
      createdAt: now,
    });

    try {
      const student = await db.query.user.findFirst({
        where: (u, { eq: _eq }) => _eq(u.id, review.studentUserId),
        columns: { email: true, name: true },
      });
      if (student?.email) {
        const emailResult = await sendCoachReviewReadyEmail({
          reviewId: review.id,
          to: student.email,
          studentName: student.name,
          coachFeedbackText,
          annotationCount: persistedAnnotations.length,
        });
        if (emailResult.sent) {
          console.log("[Coach] coach_review_ready email sent", {
            reviewId: review.id,
            emailId: emailResult.emailId,
          });
        } else if (emailResult.skipped) {
          console.log("[Coach] coach_review_ready email skipped", {
            reviewId: review.id,
            reason: emailResult.skipped,
          });
        }
      }
    } catch (emailErr) {
      console.error("[Coach] coach_review_ready email failed", emailErr);
    }

    void onCoachReviewCompleted(review.studentUserId).catch((err) => {
      console.error("[Gamification] coach review hook failed", err);
    });

    return res.json({ ok: true });
  } catch (e: any) {
    console.error("[Coach] review submit error", e);
    return res.status(500).json({ error: "Failed to submit coach review" });
  }
});

/** Coach -> student: upload a tagged video and notify the student. */
router.post("/sent-video", sentVideoUpload.single("video"), async (req, res) => {
  try {
    const coachUserId = await resolveUserId(req);
    if (!coachUserId) return res.status(401).json({ error: "Unauthorized" });

    const studentUserId = String(req.body?.studentUserId || "").trim();
    if (!studentUserId) {
      return res.status(400).json({ error: "Missing studentUserId" });
    }
    if (!req.file?.buffer) {
      return res.status(400).json({ error: "No video file" });
    }

    // Must be a coach AND linked to this student.
    const coachProfile = await db.query.userProfile.findFirst({
      where: (p, { eq: _eq }) => _eq(p.userId, coachUserId),
    });
    if (coachProfile?.coachStudentRole !== "coach") {
      return res.status(403).json({ error: "Forbidden" });
    }
    const link = await db.query.coachStudent.findFirst({
      where: (cs, { and: _and, eq: _eq }) =>
        _and(
          _eq(cs.coachUserId, coachUserId),
          _eq(cs.studentUserId, studentUserId)
        ),
    });
    if (!link) {
      return res.status(403).json({ error: "Not linked to this student" });
    }

    if (!fs.existsSync(TECHNIQUE_UPLOAD_ROOT)) {
      fs.mkdirSync(TECHNIQUE_UPLOAD_ROOT, { recursive: true });
    }

    const videoId = randomUUID();
    const ext = path.extname(req.file.originalname || "") || ".mp4";
    const filePath = path.join(TECHNIQUE_UPLOAD_ROOT, `${videoId}${ext}`);
    await fs.promises.writeFile(filePath, req.file.buffer);
    const publicPath = `/technique/video/${videoId}`;

    await db.insert(techniqueVideo).values({
      id: videoId,
      userId: coachUserId,
      cloudinaryPublicId: filePath,
      cloudinaryUrl: publicPath,
      secureUrl: publicPath,
      bytes: req.file.size?.toString(),
      format: ext.replace(".", "") || undefined,
    });

    const category = String(req.body?.category || "").trim() || null;
    const strokePreset = String(req.body?.strokePreset || "").trim() || null;
    const shotLabel = String(req.body?.shotLabel || "").trim() || null;
    const skillLevel = String(req.body?.skillLevel || "").trim() || null;
    const viewId = String(req.body?.viewId || "").trim() || null;
    const note = String(req.body?.note || "").trim() || null;

    const sentId = randomUUID();
    const now = new Date();
    await db.insert(coachSentVideo).values({
      id: sentId,
      coachUserId,
      studentUserId,
      techniqueVideoId: videoId,
      category,
      strokePreset,
      shotLabel,
      skillLevel,
      viewId,
      note,
      createdAt: now,
    });

    const coach = await db.query.user.findFirst({
      where: (u, { eq: _eq }) => _eq(u.id, coachUserId),
    });
    const coachName = coach?.name?.trim() || "Your coach";
    const bodyParts = [shotLabel, skillLevel].filter(
      (x): x is string => !!x && x.length > 0
    );

    await db.insert(userNotification).values({
      id: randomUUID(),
      userId: studentUserId,
      kind: "coach_video_sent",
      title: `${coachName} sent you a video`,
      body: bodyParts.length > 0 ? bodyParts.join(" · ") : "Tap to watch it.",
      refType: "coach_sent_video",
      refId: sentId,
      createdAt: now,
    });

    return res.json({ ok: true, sentVideoId: sentId });
  } catch (e: any) {
    if (e?.message?.includes("Only MP4 and MOV")) {
      return res.status(400).json({ error: e.message });
    }
    console.error("[Coach] sent-video error", e);
    return res.status(500).json({ error: "Failed to send video" });
  }
});

/** Recipient (or sending coach) loads a coach-sent video. */
router.get("/sent-video/:id", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const id = String(req.params?.id || "").trim();
    if (!id) return res.status(400).json({ error: "Missing id" });

    const sent = await db.query.coachSentVideo.findFirst({
      where: (s, { eq: _eq }) => _eq(s.id, id),
    });
    if (!sent) return res.status(404).json({ error: "Not found" });

    const canRead =
      sent.studentUserId === userId || sent.coachUserId === userId;
    if (!canRead) return res.status(403).json({ error: "Forbidden" });
    if (sent.coachUserId !== userId && !(await isCoachStudent(sent.coachUserId, userId))) {
      return res.status(403).json({ error: "Forbidden" });
    }
    const playlist = (await playlistByVideoIds([sent.techniqueVideoId])).get(sent.techniqueVideoId);

    if (sent.studentUserId === userId && !sent.viewedAt) {
      await db
        .update(coachSentVideo)
        .set({ viewedAt: new Date() })
        .where(eq(coachSentVideo.id, sent.id));
    }

    const coach = await db.query.user.findFirst({
      where: (u, { eq: _eq }) => _eq(u.id, sent.coachUserId),
    });

    return res.json({
      sentVideo: {
        id: sent.id,
        videoPath: `/technique/video/${sent.techniqueVideoId}`,
        coachName: coach?.name?.trim() || "Your coach",
        category: sent.category,
        strokePreset: sent.strokePreset,
        shotLabel: sent.shotLabel,
        skillLevel: sent.skillLevel,
        viewId: sent.viewId,
        note: sent.note,
        difficulty: playlist?.difficulty ?? null,
        createdAt: sent.createdAt,
      },
    });
  } catch (e: any) {
    console.error("[Coach] get sent-video error", e);
    return res.status(500).json({ error: "Failed to load video" });
  }
});

/** Student: videos received from their coaches. */
router.get("/received-videos", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    const coachUserId = String(req.query?.coachUserId || "").trim();
    return res.json({ videos: await listReceivedVideos(userId, coachUserId || undefined) });
  } catch (e: any) {
    console.error("[Coach] received-videos error", e);
    return res.status(500).json({ error: "Failed to load videos" });
  }
});

async function resolveCoachId(req: express.Request, res: express.Response): Promise<string | null> {
  const userId = await resolveUserId(req);
  if (!userId) {
    res.status(401).json({ error: "Unauthorized" });
    return null;
  }
  const profile = await db.query.userProfile.findFirst({
    where: (p, { eq: _eq }) => _eq(p.userId, userId),
  });
  if (profile?.coachStudentRole !== "coach") {
    res.status(403).json({ error: "Forbidden" });
    return null;
  }
  return userId;
}

function optionalText(value: unknown, max = 120): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

/** Coach playlist: the coach's own videos shared with all of their students. */
router.get("/playlist", async (req, res) => {
  try {
    const coachUserId = await resolveCoachId(req, res);
    if (!coachUserId) return;
    return res.json({ videos: await listPlaylistVideos(coachUserId) });
  } catch (e: any) {
    console.error("[Coach] playlist list error", e);
    return res.status(500).json({ error: "Failed to load playlist" });
  }
});

router.post("/playlist", async (req, res) => {
  try {
    const coachUserId = await resolveCoachId(req, res);
    if (!coachUserId) return;
    sentVideoUpload.single("video")(req, res, async (err: unknown) => {
      if (err) {
        const tooLarge = err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE";
        return res.status(400).json({
          error: tooLarge
            ? "Only MP4 and MOV videos up to 50MB are allowed"
            : err instanceof Error
              ? err.message
              : "Invalid upload",
        });
      }
      try {
        if (!req.file?.buffer?.length) return res.status(400).json({ error: "No video file" });
        const result = await createPlaylistVideo({
          coachUserId,
          uploadRoot: TECHNIQUE_UPLOAD_ROOT,
          file: req.file,
          category: optionalText(req.body?.category),
          strokePreset: optionalText(req.body?.strokePreset),
          shotLabel: optionalText(req.body?.shotLabel),
          difficulty: parseDifficulty(req.body?.difficulty) ?? 50,
        });
        return res.json({ ok: true, sentVideoId: result.video.id, ...result });
      } catch (e: any) {
        console.error("[Coach] playlist upload error", e);
        return res.status(500).json({ error: "Failed to upload video" });
      }
    });
  } catch (e: any) {
    console.error("[Coach] playlist upload error", e);
    return res.status(500).json({ error: "Failed to upload video" });
  }
});

router.get("/playlist/:id", async (req, res) => {
  try {
    const coachUserId = await resolveCoachId(req, res);
    if (!coachUserId) return;
    const row = await getPlaylistVideo(String(req.params?.id || ""));
    if (!row || row.coachUserId !== coachUserId) return res.status(404).json({ error: "Not found" });
    return res.json({ video: playlistVideoForClient(row) });
  } catch (e: any) {
    console.error("[Coach] playlist get error", e);
    return res.status(500).json({ error: "Failed to load video" });
  }
});

router.post("/playlist/:id/difficulty", async (req, res) => {
  try {
    const coachUserId = await resolveCoachId(req, res);
    if (!coachUserId) return;
    const difficulty = parseDifficulty(req.body?.difficulty);
    if (difficulty == null) return res.status(400).json({ error: "Invalid difficulty" });
    const row = await setPlaylistDifficulty(String(req.params?.id || ""), coachUserId, difficulty);
    if (!row) return res.status(404).json({ error: "Not found" });
    return res.json({ ok: true, video: playlistVideoForClient(row) });
  } catch (e: any) {
    console.error("[Coach] playlist update error", e);
    return res.status(500).json({ error: "Failed to update video" });
  }
});

/** Coach inbox: all videos students have sent to this coach (for the Calendar tab). */
router.get("/submissions", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const profile = await db.query.userProfile.findFirst({
      where: (p, { eq: _eq }) => _eq(p.userId, userId),
    });
    if (profile?.coachStudentRole !== "coach") {
      return res.json({ submissions: [] });
    }

    const reviews = await db.query.coachVideoReview.findMany({
      where: (r, { eq: _eq }) => _eq(r.coachUserId, userId),
      orderBy: (r, { desc: _desc }) => [_desc(r.createdAt)],
    });
    if (reviews.length === 0) return res.json({ submissions: [] });

    const studentIds = Array.from(new Set(reviews.map((r) => r.studentUserId)));
    const analysisIds = Array.from(
      new Set(
        reviews
          .map((r) => r.techniqueAnalysisId)
          .filter((id): id is string => !!id)
      )
    );

    const students = studentIds.length
      ? await db.query.user.findMany({
          where: (u) => inArray(u.id, studentIds),
        })
      : [];
    const studentById = new Map(students.map((s) => [s.id, s]));

    const analyses = analysisIds.length
      ? await db.query.techniqueAnalysis.findMany({
          where: (a) => inArray(a.id, analysisIds),
        })
      : [];
    const analysisById = new Map(analyses.map((a) => [a.id, a]));

    const submissions = reviews.map((r) => {
      const student = studentById.get(r.studentUserId);
      const analysis = r.techniqueAnalysisId
        ? analysisById.get(r.techniqueAnalysisId) ?? null
        : null;
      const ai = (analysis?.metrics as Record<string, unknown> | null | undefined)
        ?.ai_analysis as Record<string, unknown> | undefined;
      return {
        reviewId: r.id,
        createdAt: r.createdAt,
        status: r.status,
        studentUserId: r.studentUserId,
        studentName: student?.name?.trim() || "Student",
        studentImage: student?.image ?? null,
        techniqueVideoId: r.techniqueVideoId,
        techniqueAnalysisId: r.techniqueAnalysisId ?? null,
        shotLabel: deriveShotLabelFromAnalysis(analysis),
        score: headlineScoreFromAnalysis(ai),
      };
    });

    return res.json({ submissions });
  } catch (e: any) {
    console.error("[Coach] submissions error", e);
    return res.status(500).json({ error: "Failed to load submissions" });
  }
});

/** Student: videos sent to their coach, with review comments and scores. */
router.get("/my-reviews", async (req, res) => {
  try {
    const studentUserId = await resolveUserId(req);
    if (!studentUserId) return res.status(401).json({ error: "Unauthorized" });

    const coachUserId = String(req.query?.coachUserId || "").trim();
    const reviews = await db.query.coachVideoReview.findMany({
      where: (r, { and: _and, eq: _eq }) =>
        coachUserId
          ? _and(_eq(r.studentUserId, studentUserId), _eq(r.coachUserId, coachUserId))
          : _eq(r.studentUserId, studentUserId),
      orderBy: (r, { desc: _desc }) => [_desc(r.createdAt)],
    });
    if (reviews.length === 0) return res.json({ reviews: [] });

    const analysisIds = Array.from(
      new Set(reviews.map((r) => r.techniqueAnalysisId).filter((id): id is string => !!id))
    );
    const videoIds = Array.from(new Set(reviews.map((r) => r.techniqueVideoId)));
    const analysesById = new Map<string, typeof techniqueAnalysis.$inferSelect>();
    const analysesByVideoId = new Map<string, typeof techniqueAnalysis.$inferSelect>();

    if (analysisIds.length > 0) {
      const rows = await db.query.techniqueAnalysis.findMany({
        where: (a, { inArray: _inArray }) => _inArray(a.id, analysisIds),
      });
      for (const a of rows) {
        analysesById.set(a.id, a);
        analysesByVideoId.set(a.techniqueVideoId, a);
      }
    }
    if (videoIds.length > 0) {
      const extra = await db.query.techniqueAnalysis.findMany({
        where: (a, { and: _and, eq: _eq, inArray: _inArray }) =>
          _and(_eq(a.userId, studentUserId), _inArray(a.techniqueVideoId, videoIds)),
        orderBy: (a, { desc: _desc }) => [_desc(a.createdAt)],
      });
      for (const a of extra) {
        if (!analysesById.has(a.id)) analysesById.set(a.id, a);
        if (!analysesByVideoId.has(a.techniqueVideoId)) analysesByVideoId.set(a.techniqueVideoId, a);
      }
    }

    const reviewIds = reviews.map((r) => r.id);
    const annotationRows = await db.query.coachReviewAnnotation.findMany({
      where: (a, { inArray: _inArray }) => _inArray(a.reviewId, reviewIds),
    });
    const commentCountByReview = new Map<string, number>();
    for (const ann of annotationRows) {
      commentCountByReview.set(ann.reviewId, (commentCountByReview.get(ann.reviewId) ?? 0) + 1);
    }

    const rowsAsc = [...reviews]
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((r) => {
        const analysis =
          (r.techniqueAnalysisId ? analysesById.get(r.techniqueAnalysisId) : null) ??
          analysesByVideoId.get(r.techniqueVideoId) ??
          null;
        const ai = (analysis?.metrics as Record<string, unknown> | null | undefined)
          ?.ai_analysis as Record<string, unknown> | undefined;
        const annotationCount = commentCountByReview.get(r.id) ?? 0;
        const { goodCount, badCount } = commentTonesForReview(r.coachMarksJson, annotationCount);
        return {
          reviewId: r.id,
          status: r.status,
          videoPath: `/technique/video/${r.techniqueVideoId}`,
          title: deriveShotLabelFromAnalysis(analysis)?.trim() || "Technique",
          score: headlineScoreFromAnalysis(ai),
          lastScore: null as number | null,
          commentCount: goodCount + badCount,
          goodCommentCount: goodCount,
          badCommentCount: badCount,
          createdAt: r.createdAt.toISOString(),
        };
      });

    let prevScore: number | null = null;
    for (const row of rowsAsc) {
      row.lastScore = prevScore;
      if (typeof row.score === "number") prevScore = row.score;
    }

    const visible = rowsAsc.reverse().filter((row) => {
      const untitled = !row.title || row.title === "Technique";
      return !(untitled && row.score == null && row.commentCount <= 0);
    });

    return res.json({ reviews: visible });
  } catch (e: any) {
    console.error("[Coach] my-reviews error", e);
    return res.status(500).json({ error: "Failed to load coach reviews" });
  }
});

/** Student profile — uploads list for one linked student (student sends + coach-sent videos). */
router.get("/students/:studentUserId/uploads", async (req, res) => {
  try {
    const coachUserId = await resolveUserId(req);
    if (!coachUserId) return res.status(401).json({ error: "Unauthorized" });

    const studentUserId = String(req.params?.studentUserId || "").trim();
    if (!studentUserId) return res.status(400).json({ error: "Missing student id" });

    const coachProfile = await db.query.userProfile.findFirst({
      where: (p, { eq: _eq }) => _eq(p.userId, coachUserId),
    });
    if (coachProfile?.coachStudentRole !== "coach") {
      return res.status(403).json({ error: "Forbidden" });
    }

    const link = await db.query.coachStudent.findFirst({
      where: (cs, { and: _and, eq: _eq }) =>
        _and(_eq(cs.coachUserId, coachUserId), _eq(cs.studentUserId, studentUserId)),
    });
    if (!link) return res.status(403).json({ error: "Forbidden" });

    const reviews = await db.query.coachVideoReview.findMany({
      where: (r, { and: _and, eq: _eq }) =>
        _and(_eq(r.coachUserId, coachUserId), _eq(r.studentUserId, studentUserId)),
      orderBy: (r, { desc: _desc }) => [_desc(r.createdAt)],
    });

    const videoIds = Array.from(new Set(reviews.map((r) => r.techniqueVideoId)));
    const analysisIds = Array.from(
      new Set(
        reviews.map((r) => r.techniqueAnalysisId).filter((id): id is string => !!id)
      )
    );

    const analysesById = new Map<string, typeof techniqueAnalysis.$inferSelect>();
    const analysesByVideoId = new Map<string, typeof techniqueAnalysis.$inferSelect>();

    if (analysisIds.length > 0) {
      const rows = await db.query.techniqueAnalysis.findMany({
        where: (a, { inArray: _inArray }) => _inArray(a.id, analysisIds),
      });
      for (const a of rows) {
        analysesById.set(a.id, a);
        analysesByVideoId.set(a.techniqueVideoId, a);
      }
    }

    if (videoIds.length > 0) {
      const extra = await db.query.techniqueAnalysis.findMany({
        where: (a, { and: _and, eq: _eq, inArray: _inArray }) =>
          _and(_eq(a.userId, studentUserId), _inArray(a.techniqueVideoId, videoIds)),
        orderBy: (a, { desc: _desc }) => [_desc(a.createdAt)],
      });
      for (const a of extra) {
        if (!analysesById.has(a.id)) analysesById.set(a.id, a);
        if (!analysesByVideoId.has(a.techniqueVideoId)) {
          analysesByVideoId.set(a.techniqueVideoId, a);
        }
      }
    }

    const reviewIds = reviews.map((r) => r.id);
    const annotationRows =
      reviewIds.length > 0
        ? await db.query.coachReviewAnnotation.findMany({
            where: (a, { inArray: _inArray }) => _inArray(a.reviewId, reviewIds),
          })
        : [];
    const commentCountByReview = new Map<string, number>();
    for (const ann of annotationRows) {
      commentCountByReview.set(ann.reviewId, (commentCountByReview.get(ann.reviewId) ?? 0) + 1);
    }

    const studentRowsAsc = reviews
      .map((r) => {
        const analysis =
          (r.techniqueAnalysisId ? analysesById.get(r.techniqueAnalysisId) : null) ??
          analysesByVideoId.get(r.techniqueVideoId) ??
          null;
        const ai = (analysis?.metrics as Record<string, unknown> | null | undefined)
          ?.ai_analysis as Record<string, unknown> | undefined;
        const rating = typeof ai?.rating === "string" ? ai.rating : null;
        const shotLabel = deriveShotLabelFromAnalysis(analysis);
        const title = shotLabel?.trim() || "Technique";
        const annotationCount = commentCountByReview.get(r.id) ?? 0;
        const { goodCount, badCount } = commentTonesForReview(r.coachMarksJson, annotationCount);
        const commentCount = goodCount + badCount;
        return {
          id: r.id,
          kind: "student_upload" as const,
          reviewId: r.id,
          sentVideoId: null as string | null,
          techniqueVideoId: r.techniqueVideoId,
          techniqueAnalysisId: analysis?.id ?? r.techniqueAnalysisId ?? null,
          videoPath: `/technique/video/${r.techniqueVideoId}`,
          title,
          subtitle: null as string | null,
          score: headlineScoreFromAnalysis(ai),
          lastScore: null as number | null,
          commentCount,
          goodCommentCount: goodCount,
          badCommentCount: badCount,
          rating,
          coachReviewStatus: r.status,
          createdAt: r.createdAt.toISOString(),
        };
      })
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    let prevScore: number | null = null;
    for (const row of studentRowsAsc) {
      row.lastScore = prevScore;
      if (typeof row.score === "number") prevScore = row.score;
    }
    const studentRows = studentRowsAsc.reverse();

    await sharePlaylistWithStudent(studentUserId, [coachUserId]);
    const sentVideos = await db.query.coachSentVideo.findMany({
      where: (s, { and: _and, eq: _eq }) =>
        _and(_eq(s.coachUserId, coachUserId), _eq(s.studentUserId, studentUserId)),
      orderBy: (s, { desc: _desc }) => [_desc(s.createdAt)],
    });
    const playlist = await playlistByVideoIds(sentVideos.map((s) => s.techniqueVideoId));

    const coachSentRows = sentVideos.map((s) => {
      const playlistVideo = playlist.get(s.techniqueVideoId);
      const title =
        (typeof s.shotLabel === "string" && s.shotLabel.trim()) ||
        (typeof s.strokePreset === "string" && s.strokePreset.trim()) ||
        (typeof s.category === "string" && s.category.trim()) ||
        "Technique";
      return {
        id: s.id,
        kind: "coach_sent" as const,
        reviewId: null as string | null,
        sentVideoId: s.id,
        playlistVideoId: playlistVideo?.id ?? null,
        difficulty: playlistVideo?.difficulty ?? null,
        techniqueVideoId: s.techniqueVideoId,
        techniqueAnalysisId: null as string | null,
        videoPath: `/technique/video/${s.techniqueVideoId}`,
        title,
        subtitle: "coach",
        score: null as number | null,
        lastScore: null as number | null,
        commentCount: 0,
        goodCommentCount: 0,
        badCommentCount: 0,
        rating: null as string | null,
        coachReviewStatus: null as string | null,
        createdAt: s.createdAt.toISOString(),
      };
    });

    const uploads = [...studentRows, ...coachSentRows].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    return res.json({ uploads });
  } catch (e: any) {
    console.error("[Coach] student uploads error", e);
    return res.status(500).json({ error: "Failed to load student uploads" });
  }
});

/** List gallery photos for a coach (student coach detail + coach You tab). */
router.get("/gallery/:coachUserId", async (req, res) => {
  try {
    const requesterId = await resolveUserId(req);
    if (!requesterId) return res.status(401).json({ error: "Unauthorized" });

    const coachUserId = String(req.params.coachUserId || "").trim();
    if (!coachUserId) return res.status(400).json({ error: "Missing coachUserId" });

    const rows = await db
      .select({
        id: coachGalleryPhoto.id,
        coachUserId: coachGalleryPhoto.coachUserId,
        imageUrl: coachGalleryPhoto.imageUrl,
        sortOrder: coachGalleryPhoto.sortOrder,
        createdAt: coachGalleryPhoto.createdAt,
      })
      .from(coachGalleryPhoto)
      .where(eq(coachGalleryPhoto.coachUserId, coachUserId))
      .orderBy(asc(coachGalleryPhoto.sortOrder), asc(coachGalleryPhoto.createdAt));

    return res.json({
      photos: rows.map((r) => ({
        id: r.id,
        coachUserId: r.coachUserId,
        imageUrl: r.imageUrl,
        sortOrder: r.sortOrder,
        createdAt: r.createdAt.toISOString(),
      })),
    });
  } catch (e: any) {
    console.error("[Coach] gallery list error", e);
    return res.status(500).json({ error: "Failed to load gallery" });
  }
});

/** Upload one or more gallery photos (coach You tab Add Photos). */
router.post("/gallery", (req, res) => {
  galleryUpload.array("photos", COACH_GALLERY_MAX_FILES)(req, res, async (err: unknown) => {
    if (err) {
      const msg = err instanceof Error ? err.message : "Invalid upload";
      return res.status(400).json({ error: msg });
    }

    try {
      const userId = await resolveUserId(req);
      if (!userId) return res.status(401).json({ error: "Unauthorized" });

      const files = Array.isArray(req.files) ? (req.files as Express.Multer.File[]) : [];
      if (files.length === 0) {
        return res.status(400).json({ error: "No photo files" });
      }

      if (!fs.existsSync(COACH_GALLERY_UPLOAD_ROOT)) {
        fs.mkdirSync(COACH_GALLERY_UPLOAD_ROOT, { recursive: true });
      }

      const existing = await db
        .select({ sortOrder: coachGalleryPhoto.sortOrder })
        .from(coachGalleryPhoto)
        .where(eq(coachGalleryPhoto.coachUserId, userId))
        .orderBy(asc(coachGalleryPhoto.sortOrder));
      let nextSort =
        existing.length > 0
          ? Math.max(...existing.map((r) => r.sortOrder)) + 1
          : 0;

      const inserted: Array<{
        id: string;
        coachUserId: string;
        imageUrl: string;
        sortOrder: number;
        createdAt: string;
      }> = [];

      for (const file of files) {
        if (!file?.buffer?.length) continue;
        const ext = galleryExtForMime(file.mimetype || "", file.originalname);
        const fileName = `${userId}-${randomUUID()}${ext}`;
        const absPath = path.join(COACH_GALLERY_UPLOAD_ROOT, fileName);
        await fs.promises.writeFile(absPath, file.buffer);
        const imageUrl = `/uploads/coach-gallery/${fileName}`;
        const id = randomUUID();
        const sortOrder = nextSort++;
        const now = new Date();
        await db.insert(coachGalleryPhoto).values({
          id,
          coachUserId: userId,
          imageUrl,
          sortOrder,
          createdAt: now,
        });
        inserted.push({
          id,
          coachUserId: userId,
          imageUrl,
          sortOrder,
          createdAt: now.toISOString(),
        });
      }

      if (inserted.length === 0) {
        return res.status(400).json({ error: "No valid photo files" });
      }

      return res.json({ ok: true, photos: inserted });
    } catch (e: any) {
      console.error("[Coach] gallery upload error", e);
      return res.status(500).json({ error: "Failed to upload gallery photos" });
    }
  });
});

/** List profile sections (heading + body) for a coach. */
router.get("/profile-sections/:coachUserId", async (req, res) => {
  try {
    const requesterId = await resolveUserId(req);
    if (!requesterId) return res.status(401).json({ error: "Unauthorized" });

    const coachUserId = String(req.params.coachUserId || "").trim();
    if (!coachUserId) return res.status(400).json({ error: "Missing coachUserId" });

    const rows = await db
      .select({
        id: coachProfileSection.id,
        coachUserId: coachProfileSection.coachUserId,
        heading: coachProfileSection.heading,
        body: coachProfileSection.body,
        sortOrder: coachProfileSection.sortOrder,
        createdAt: coachProfileSection.createdAt,
        updatedAt: coachProfileSection.updatedAt,
      })
      .from(coachProfileSection)
      .where(eq(coachProfileSection.coachUserId, coachUserId))
      .orderBy(asc(coachProfileSection.sortOrder), asc(coachProfileSection.createdAt));

    return res.json({
      sections: rows.map((r) => ({
        id: r.id,
        coachUserId: r.coachUserId,
        heading: r.heading,
        body: r.body,
        sortOrder: r.sortOrder,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
    });
  } catch (e: any) {
    console.error("[Coach] profile sections list error", e);
    return res.status(500).json({ error: "Failed to load profile sections" });
  }
});

/** Create a profile section (coach You tab). */
router.post("/profile-sections", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const heading = String(req.body?.heading ?? "").trim().slice(0, 120);
    const body = String(req.body?.body ?? "").trim().slice(0, 8000);
    if (!heading) return res.status(400).json({ error: "Heading is required" });
    if (!body) return res.status(400).json({ error: "Text is required" });

    const existing = await db
      .select({ sortOrder: coachProfileSection.sortOrder })
      .from(coachProfileSection)
      .where(eq(coachProfileSection.coachUserId, userId))
      .orderBy(asc(coachProfileSection.sortOrder));
    const sortOrder =
      existing.length > 0
        ? Math.max(...existing.map((r) => r.sortOrder)) + 1
        : 0;

    const id = randomUUID();
    const now = new Date();
    await db.insert(coachProfileSection).values({
      id,
      coachUserId: userId,
      heading,
      body,
      sortOrder,
      createdAt: now,
      updatedAt: now,
    });

    return res.json({
      ok: true,
      section: {
        id,
        coachUserId: userId,
        heading,
        body,
        sortOrder,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      },
    });
  } catch (e: any) {
    console.error("[Coach] profile section create error", e);
    return res.status(500).json({ error: "Failed to save profile section" });
  }
});

let coachProfileReviewTableReady: Promise<void> | null = null;

/** Local/ngrok DBs may lag migrations — create the table once if missing. */
function ensureCoachProfileReviewTable(): Promise<void> {
  if (!coachProfileReviewTableReady) {
    coachProfileReviewTableReady = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS "coach_profile_review" (
          "id" text PRIMARY KEY NOT NULL,
          "coachUserId" text NOT NULL REFERENCES "user"("id") ON DELETE cascade,
          "authorUserId" text NOT NULL REFERENCES "user"("id") ON DELETE cascade,
          "stars" integer NOT NULL,
          "body" text NOT NULL,
          "trainedAt" timestamp,
          "clubLabel" text,
          "createdAt" timestamp DEFAULT now() NOT NULL,
          "updatedAt" timestamp DEFAULT now() NOT NULL
        )
      `);
      await db.execute(sql`
        CREATE UNIQUE INDEX IF NOT EXISTS "coach_profile_review_author_coach_idx"
          ON "coach_profile_review" ("coachUserId", "authorUserId")
      `);
      await db.execute(sql`
        CREATE INDEX IF NOT EXISTS "coach_profile_review_coach_created_idx"
          ON "coach_profile_review" ("coachUserId", "createdAt")
      `);
    })().catch((e) => {
      coachProfileReviewTableReady = null;
      throw e;
    });
  }
  return coachProfileReviewTableReady;
}

function shortAuthorName(name: string | null | undefined): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed) return "Player";
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0]!;
  const last = parts[parts.length - 1]!;
  const initial = last.charAt(0).toUpperCase();
  return `${parts[0]} ${initial}.`;
}

function buildStarBreakdown(starValues: number[]): Array<{
  stars: number;
  count: number;
  percent: number;
}> {
  const counts = [0, 0, 0, 0, 0, 0];
  for (const s of starValues) {
    if (s >= 1 && s <= 5) counts[s]! += 1;
  }
  const total = starValues.length;
  return [5, 4, 3, 2, 1].map((stars) => {
    const count = counts[stars] ?? 0;
    const percent = total === 0 ? 0 : Math.round((count / total) * 100);
    return { stars, count, percent };
  });
}

/** Public star reviews for a coach profile (average, histogram, list). */
router.get("/:coachUserId/profile-reviews", async (req, res) => {
  try {
    const coachUserId = String(req.params?.coachUserId || "").trim();
    if (!coachUserId) return res.status(400).json({ error: "Missing coach user id" });

    await ensureCoachProfileReviewTable();

    const rows = await db
      .select({
        id: coachProfileReview.id,
        stars: coachProfileReview.stars,
        body: coachProfileReview.body,
        trainedAt: coachProfileReview.trainedAt,
        clubLabel: coachProfileReview.clubLabel,
        createdAt: coachProfileReview.createdAt,
        authorUserId: coachProfileReview.authorUserId,
        authorName: user.name,
        authorImage: user.image,
      })
      .from(coachProfileReview)
      .innerJoin(user, eq(user.id, coachProfileReview.authorUserId))
      .where(eq(coachProfileReview.coachUserId, coachUserId))
      .orderBy(desc(coachProfileReview.createdAt))
      .limit(200);

    const starValues = rows.map((r) => r.stars);
    const reviewCount = starValues.length;
    const averageRating =
      reviewCount === 0
        ? 0
        : Math.round(
            (starValues.reduce((sum, s) => sum + s, 0) / reviewCount) * 10
          ) / 10;
    const breakdown = buildStarBreakdown(starValues);

    return res.json({
      coachUserId,
      averageRating,
      reviewCount,
      breakdown,
      reviews: rows.map((r) => ({
        id: r.id,
        stars: r.stars,
        body: r.body,
        trainedAt: r.trainedAt instanceof Date ? r.trainedAt.toISOString() : r.trainedAt,
        clubLabel: r.clubLabel,
        createdAt:
          r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
        authorUserId: r.authorUserId,
        authorName: shortAuthorName(r.authorName),
        authorImageUri: r.authorImage,
      })),
    });
  } catch (e: any) {
    console.error("[Coach] profile-reviews GET error", e);
    return res.status(500).json({ error: "Failed to load reviews" });
  }
});

/** Create or update the signed-in user's star review for a coach. */
router.post("/:coachUserId/profile-reviews", async (req, res) => {
  try {
    const authorUserId = await resolveUserId(req);
    if (!authorUserId) return res.status(401).json({ error: "Unauthorized" });

    const coachUserId = String(req.params?.coachUserId || "").trim();
    if (!coachUserId) return res.status(400).json({ error: "Missing coach user id" });
    if (coachUserId === authorUserId) {
      return res.status(400).json({ error: "You cannot review yourself" });
    }

    const starsRaw = Number((req.body as { stars?: unknown })?.stars);
    const stars = Math.round(starsRaw);
    if (!Number.isFinite(stars) || stars < 1 || stars > 5) {
      return res.status(400).json({ error: "stars must be 1–5" });
    }

    const bodyText = String((req.body as { body?: unknown })?.body ?? "").trim();
    if (!bodyText) return res.status(400).json({ error: "body is required" });
    if (bodyText.length > 500) return res.status(400).json({ error: "Review too long" });

    const clubRaw = (req.body as { clubLabel?: unknown })?.clubLabel;
    const clubLabel =
      typeof clubRaw === "string" && clubRaw.trim()
        ? clubRaw.trim().slice(0, 120)
        : null;

    let trainedAt: Date | null = null;
    const trainedRaw = (req.body as { trainedAt?: unknown })?.trainedAt;
    if (typeof trainedRaw === "string" && trainedRaw.trim()) {
      const d = new Date(trainedRaw);
      if (!Number.isNaN(d.getTime())) trainedAt = d;
    }

    await ensureCoachProfileReviewTable();

    const existing = await db
      .select({ id: coachProfileReview.id })
      .from(coachProfileReview)
      .where(
        and(
          eq(coachProfileReview.coachUserId, coachUserId),
          eq(coachProfileReview.authorUserId, authorUserId)
        )
      )
      .limit(1);

    const now = new Date();
    let reviewId = existing[0]?.id;
    if (reviewId) {
      await db
        .update(coachProfileReview)
        .set({
          stars,
          body: bodyText,
          trainedAt,
          clubLabel,
          updatedAt: now,
        })
        .where(eq(coachProfileReview.id, reviewId));
    } else {
      reviewId = randomUUID();
      await db.insert(coachProfileReview).values({
        id: reviewId,
        coachUserId,
        authorUserId,
        stars,
        body: bodyText,
        trainedAt,
        clubLabel,
        createdAt: now,
        updatedAt: now,
      });
    }

    const author = await db.query.user.findFirst({
      where: (u, { eq: _eq }) => _eq(u.id, authorUserId),
    });

    return res.json({
      ok: true,
      review: {
        id: reviewId,
        stars,
        body: bodyText,
        trainedAt: trainedAt?.toISOString() ?? null,
        clubLabel,
        createdAt: now.toISOString(),
        authorUserId,
        authorName: shortAuthorName(author?.name),
        authorImageUri: author?.image ?? null,
      },
    });
  } catch (e: any) {
    console.error("[Coach] profile-reviews POST error", e);
    return res.status(500).json({ error: "Failed to save review" });
  }
});

let coachCreateProfileColumnsReady: Promise<void> | null = null;

/** Local/ngrok DBs may lag migrations — add create-profile columns once if missing. */
function ensureCoachCreateProfileColumns(): Promise<void> {
  if (!coachCreateProfileColumnsReady) {
    coachCreateProfileColumnsReady = (async () => {
      await db.execute(sql`
        ALTER TABLE "user_profile"
          ADD COLUMN IF NOT EXISTS "coachExperienceKey" text
      `);
      await db.execute(sql`
        ALTER TABLE "user_profile"
          ADD COLUMN IF NOT EXISTS "coachCertifications" text[] NOT NULL DEFAULT '{}'
      `);
      await db.execute(sql`
        ALTER TABLE "user_profile"
          ADD COLUMN IF NOT EXISTS "coachAvailableOnline" boolean NOT NULL DEFAULT true
      `);
    })().catch((e) => {
      coachCreateProfileColumnsReady = null;
      throw e;
    });
  }
  return coachCreateProfileColumnsReady;
}

/**
 * Persist create-profile extras (experience / certifications / online) for the signed-in coach.
 * Safe before formal migrate thanks to ensureCoachCreateProfileColumns.
 */
router.put("/create-profile-extras", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const profile = await db.query.userProfile.findFirst({
      where: (p, { eq: _eq }) => _eq(p.userId, userId),
    });
    if (profile?.coachStudentRole !== "coach") {
      return res.status(403).json({ error: "Only coaches can update coach profile extras" });
    }

    await ensureCoachCreateProfileColumns();

    const body = (req.body ?? {}) as Record<string, unknown>;
    const experienceRaw = body.coachExperienceKey;
    const coachExperienceKey =
      typeof experienceRaw === "string" && experienceRaw.trim().length > 0
        ? experienceRaw.trim().slice(0, 40)
        : null;

    const certsRaw = body.coachCertifications;
    const coachCertifications = Array.isArray(certsRaw)
      ? certsRaw
          .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
          .map((c) => c.trim().slice(0, 120))
          .slice(0, 20)
      : [];

    const onlineRaw = body.coachAvailableOnline;
    const coachAvailableOnline =
      typeof onlineRaw === "boolean" ? onlineRaw : profile.coachAvailableOnline ?? true;

    await db
      .update(userProfile)
      .set({
        coachExperienceKey,
        coachCertifications,
        coachAvailableOnline,
        updatedAt: new Date(),
      })
      .where(eq(userProfile.userId, userId));

    return res.json({
      ok: true,
      coachExperienceKey,
      coachCertifications,
      coachAvailableOnline,
    });
  } catch (e: any) {
    console.error("[Coach] create-profile-extras save error", e);
    return res.status(500).json({ error: "Failed to save coach profile extras" });
  }
});

/** Replace the signed-in coach's specialty list (0-5 catalog keys, stored in catalog order). */
router.put("/specialties", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    const profile = await db.query.userProfile.findFirst({
      where: (p, { eq: _eq }) => _eq(p.userId, userId),
    });
    if (profile?.coachStudentRole !== "coach") {
      return res.status(403).json({ error: "Only coaches can set specialties" });
    }

    const result = normalizeSpecialties(req.body?.specialties);
    if (!result.ok) {
      const error =
        result.error === "too_many"
          ? "Pick up to 5 specialties"
          : result.error === "unknown_key"
            ? `Unknown specialty: ${result.detail}`
            : "specialties must be an array";
      return res.status(400).json({ error });
    }

    await db
      .update(userProfile)
      .set({ coachSpecialties: result.specialties, updatedAt: new Date() })
      .where(eq(userProfile.userId, userId));
    return res.json({ specialties: result.specialties });
  } catch (e: any) {
    console.error("[Coach] specialties save error", e);
    return res.status(500).json({ error: "Failed to save specialties" });
  }
});

export default router;
