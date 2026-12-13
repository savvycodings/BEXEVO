import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import multer from "multer";
import { desc, eq } from "drizzle-orm";
import { sql } from "drizzle-orm";
import {
  db,
  friendChat,
  friendChatMessage,
  userProfile,
} from "../db";
import {
  isCloudinaryConfigured,
  uploadBufferToCloudinary,
} from "../lib/cloudinaryUpload";
import { FriendsError, requireAcceptedFriendship } from "./friendsService";

const CHAT_UPLOAD_ROOT = path.join(process.cwd(), "uploads", "chat");

export const friendChatUpload = multer({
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

let chatOnlineColumnReady: Promise<void> | null = null;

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

async function ensureFriendChatRow(friendshipId: string): Promise<string> {
  const existing = await db
    .select({ id: friendChat.id })
    .from(friendChat)
    .where(eq(friendChat.friendshipId, friendshipId))
    .limit(1);
  if (existing[0]?.id) return existing[0].id;
  const id = randomUUID();
  const now = new Date();
  await db.insert(friendChat).values({
    id,
    friendshipId,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

export async function getFriendChatMessages(requesterId: string, peerUserId: string) {
  const friendship = await requireAcceptedFriendship(requesterId, peerUserId);
  const chatId = await ensureFriendChatRow(friendship.id);
  const rows = await db
    .select()
    .from(friendChatMessage)
    .where(eq(friendChatMessage.chatId, chatId))
    .orderBy(desc(friendChatMessage.createdAt))
    .limit(200);

  const chronological = [...rows].reverse().map((row) => serializeChatMessage(row));
  const [peerOnline, myOnline] = await Promise.all([
    readChatOnline(peerUserId),
    readChatOnline(requesterId),
  ]);
  return { chatId, messages: chronological, peerOnline, myOnline };
}

export async function postFriendChatMessage(
  requesterId: string,
  peerUserId: string,
  body: {
    body?: string;
    mediaUrl?: string;
    mediaType?: string;
  }
) {
  const bodyText = String(body.body ?? "").trim();
  if (bodyText.length > 8000) throw new FriendsError(400, "Message too long");

  const mediaUrlRaw = String(body.mediaUrl ?? "").trim();
  const mediaTypeRaw = String(body.mediaType ?? "").trim().toLowerCase();

  if (!bodyText && !mediaUrlRaw) {
    throw new FriendsError(400, "body or mediaUrl is required");
  }
  if (mediaUrlRaw && !isAllowedChatMediaUrl(mediaUrlRaw)) {
    throw new FriendsError(400, "Invalid mediaUrl");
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

  const friendship = await requireAcceptedFriendship(requesterId, peerUserId);
  const chatId = await ensureFriendChatRow(friendship.id);
  const msgId = randomUUID();
  const now = new Date();
  const displayBody =
    bodyText || (mediaType === "video" ? "Video" : mediaType === "image" ? "Photo" : "");

  await db.insert(friendChatMessage).values({
    id: msgId,
    chatId,
    senderUserId: requesterId,
    kind,
    body: displayBody,
    metadata,
    createdAt: now,
  });
  await db
    .update(friendChat)
    .set({ lastMessageAt: now, updatedAt: now })
    .where(eq(friendChat.id, chatId));

  return serializeChatMessage({
    id: msgId,
    chatId,
    senderUserId: requesterId,
    kind,
    body: displayBody,
    metadata,
    createdAt: now,
  });
}

export async function uploadFriendChatMedia(
  requesterId: string,
  peerUserId: string,
  file: Express.Multer.File
) {
  await requireAcceptedFriendship(requesterId, peerUserId);
  if (!file?.buffer?.length) throw new FriendsError(400, "No media file");

  const mediaType = chatMediaTypeFromUpload(file);
  const ext =
    path.extname(file.originalname || "") || (mediaType === "video" ? ".mp4" : ".jpg");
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
      console.warn("[Friends] chat media Cloudinary upload failed; using local URL", e);
    }
  }

  return { url, mediaType };
}