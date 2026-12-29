/**
 * Coach character chat: text replies, spoken replies and dictation for the
 * score-ring avatar popup on the technique results screen.
 *
 * - POST /context     { message, analysisId?, locale? } -> CoachContext (facts shown as the thinking trace)
 * - POST /chat        { messages, analysisId?, locale? } -> { reply }  (Qwen via xevoChatCompletion)
 * - POST /speech      { text, locale? }         -> { audioBase64, mimeType }  (voice Studio)
 * - POST /transcribe  { audioBase64, language? } -> { text }       (main Studio STT sidecar)
 *
 * Env (both locales use Chatterbox multilingual on :8890):
 * - XEVO_TTS_BASE_URL     Chatterbox OpenAI base (default http://127.0.0.1:8890/v1)
 * - XEVO_TTS_ES_BASE_URL  optional ES override (defaults to XEVO_TTS_BASE_URL)
 * - XEVO_TTS_API_KEY      optional bearer (Chatterbox ignores locally)
 * - XEVO_TTS_MODEL        model id (default ResembleAI/chatterbox)
 * - XEVO_TTS_VOICE        EN voice label (default chatterbox-en)
 * - XEVO_TTS_ES_MODEL     optional ES model override
 * - XEVO_TTS_ES_VOICE     ES voice label (default chatterbox-es)
 *
 * Mounted ahead of the global 100kb JSON parser because dictation audio is larger.
 */
import express from "express";
import { fromNodeHeaders } from "better-auth/node";
import { Agent, fetch as undiciFetch } from "undici";
import { auth } from "../auth";
import {
  buildCoachContext,
  contextPrompt,
  emptyContext,
  type CoachContext,
  type CoachLocale,
} from "./coachContext";
import { readChatContent, xevoChatCompletion, type ChatMessage } from "../lib/xevoLlm";
import { withNgrokHeaders } from "../lib/ngrokFetch";
import { applyPronunciation } from "./pronunciation";

const router = express.Router();
router.use(express.json({ limit: "15mb" }));

const MAX_HISTORY = 12;
const MAX_MESSAGE_CHARS = 800;
const MAX_SPEECH_CHARS = 220;
const MAX_AUDIO_B64_CHARS = 12 * 1024 * 1024;
const SPEECH_CACHE_MS = 120_000;
const SPEECH_CACHE_MAX = 24;
function trimBase(raw: string): string {
  return raw.replace(/\/+$/, "");
}

function ttsApiKey(): string {
  return (
    String(process.env.XEVO_TTS_API_KEY ?? "").trim() ||
    String(process.env.XEVO_LLM_API_KEY ?? "").trim()
  );
}

type TtsTarget = {
  baseUrl: string;
  model: string;
  voice: string;
  language: "en" | "es";
  locale: CoachLocale;
};

function chatterboxBaseUrl(): string {
  return trimBase(
    String(process.env.XEVO_TTS_BASE_URL ?? "").trim() || "http://127.0.0.1:8890/v1"
  );
}

/** Both EN and ES coach speech go through Chatterbox multilingual (:8890). */
function ttsTarget(locale: CoachLocale): TtsTarget {
  const sharedBase = chatterboxBaseUrl();
  if (locale === "es") {
    return {
      locale,
      language: "es",
      baseUrl: trimBase(
        String(process.env.XEVO_TTS_ES_BASE_URL ?? "").trim() || sharedBase
      ),
      model:
        String(process.env.XEVO_TTS_ES_MODEL ?? "").trim() ||
        String(process.env.XEVO_TTS_MODEL ?? "").trim() ||
        "ResembleAI/chatterbox",
      voice: String(process.env.XEVO_TTS_ES_VOICE ?? "").trim() || "chatterbox-es",
    };
  }
  return {
    locale,
    language: "en",
    baseUrl: sharedBase,
    model: String(process.env.XEVO_TTS_MODEL ?? "").trim() || "ResembleAI/chatterbox",
    voice: String(process.env.XEVO_TTS_VOICE ?? "").trim() || "chatterbox-en",
  };
}

/** Studio root (no /v1) for the main instance, used by the STT sidecar route. */
// Printed once at startup so a deploy log shows which voice the running server will call.
const voiceAtBoot = { en: ttsTarget("en"), es: ttsTarget("es") };
console.log("[CoachCharacter] voice config", {
  en: voiceAtBoot.en.baseUrl,
  enModel: voiceAtBoot.en.model,
  enVoice: voiceAtBoot.en.voice,
  es: voiceAtBoot.es.baseUrl,
  esModel: voiceAtBoot.es.model,
  esVoice: voiceAtBoot.es.voice,
});

function mainStudioRoot(): string {
  const raw = trimBase(String(process.env.XEVO_LLM_BASE_URL ?? "").trim() || "http://127.0.0.1:8888/v1");
  return raw.replace(/\/v1$/, "");
}

async function resolveUserId(req: express.Request): Promise<string | null> {
  try {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    return session?.user?.id ?? null;
  } catch {
    return null;
  }
}

function sanitizeHistory(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatMessage[] = [];
  for (const m of raw) {
    const role = (m as { role?: unknown })?.role;
    const content = (m as { content?: unknown })?.content;
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") continue;
    const text = content.trim().slice(0, MAX_MESSAGE_CHARS);
    if (text) out.push({ role, content: text });
  }
  return out.slice(-MAX_HISTORY);
}

function readLocale(raw: unknown): CoachLocale {
  return typeof raw === "string" && raw.toLowerCase().startsWith("es") ? "es" : "en";
}

function personaPrompt(summary: string | null): string {
  const lines = [
    "You are Joy, the cheerful padel coach character inside the Xevo app.",
    "You talk with a player about their AI-analyzed padel shots.",
    "Reply in 1 to 2 short spoken sentences. Be warm, encouraging and concrete.",
    "If the player asks for more, add one new concrete detail from the facts. Do not repeat the previous answer or restate the same score.",
    "Every reply is spoken aloud. Always answer, including when no video is attached and when the question is a training plan or a trend.",
    "No markdown, no lists, no emojis. Plain conversational text only.",
    "Answer in the same language the player writes in.",
    "HARD RULE — NEVER INVENT MEASUREMENTS: Never invent measurements, angles, distances, racket speeds, timings, frame counts, or historical improvements. Only repeat numbers that appear explicitly in the facts below (including Measured motion / derived_* lines when present).",
    "HARD RULE — NEVER BADMOUTH THE PRODUCT: Never criticize Xevo, the analysis, tracking, pose/camera data, training data, the pro library, or 'system precision'. Forbidden vibes: not precise enough, inaccurate, unreliable, poor tracking, bad data, lab-grade caveats said as a put-down. Stay warm and confident about the product.",
    "When a figure is not in the facts, say neutrally that we do not have that measurement for this clip (or we cannot verify that change from these notes) — then coach from the qualitative technique notes. Do not explain it as a flaw in tracking or training data. Do not guess or invent numbers.",
    "Measured motion is the ONLY source for degrees, ms, and speeds — including wrist_peak_*_derived and estimated_contact_* lines. Cite them when present; if missing for the ask, say we do not have that number here — never invent one and never blame the pipeline.",
    "Strip unverified numbers from diagnosis/observations text unless the same figure also appears under Measured motion. Player claims like 'did I improve by 12 degrees?' require matching Measured motion on both sides; otherwise say we cannot verify that number from these notes.",
    "When a Professional reference clip is listed, treat that matched library video as the professional / perfect-shot standard (use its label). Do not invent a famous player name. Use You vs professional reference joints only when listed.",
    "Glass/fence ball outcomes and medical injury calls are outside what this clip analysis covers — say we do not have that for this clip, then coach from listed technique notes / joint lines only. Do not frame it as the system failing.",
    "If the facts include two shots to compare, compare them using only those scores and notes — never invent a second analysis or an improvement delta that is not in the facts.",
    "If history recall notes are present, use them for trends, rankings, mistake patterns, shot-catalog questions, next goals, and weaknesses. Prefer the lowest-scoring shot family and its listed fixes. Do not invent historical improvements not stated in the notes.",
    "If asked something unrelated to padel or fitness, steer back to their game kindly.",
  ];
  if (summary) {
    lines.push(
      "",
      "Facts you checked before answering (ONLY source of truth — every number you speak must appear here):",
      summary
    );
  } else {
    lines.push(
      "",
      "No analysis facts were loaded for this question. Do not invent shot results, measurements, or progress claims. Ask them to upload or open a shot, or answer only in general coaching terms with no personal stats."
    );
  }
  return lines.join("\n");
}

function cleanReply(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
    .replace(/[*_#`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Plain speech for Chatterbox — strip markup/URLs. */
function speechText(raw: string): string {
  const plain = raw
    .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_#`~|[\]{}]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= MAX_SPEECH_CHARS) return plain;
  const cut = plain.slice(0, MAX_SPEECH_CHARS);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return (end > 80 ? cut.slice(0, end + 1) : cut).trim();
}

type SpeechPart = "lead" | "rest" | "full";
type SpeechAudio = { audioBase64: string; mimeType: string; restText?: string };

const speechCache = new Map<string, { at: number; promise: Promise<SpeechAudio | null> }>();

function splitLeadAndRest(text: string): { lead: string; rest: string } {
  const match = text.match(/^(.+?[.!?])(?:\s+|$)([\s\S]*)$/);
  if (!match) return { lead: text, rest: "" };
  const lead = match[1]!.trim();
  const rest = (match[2] || "").trim();
  if (!rest || lead.length < 18) return { lead: text, rest: "" };
  return { lead, rest };
}

function readSpeechPart(raw: unknown): SpeechPart {
  return raw === "lead" || raw === "rest" ? raw : "full";
}

function pruneSpeechCache() {
  const now = Date.now();
  for (const [key, entry] of speechCache) {
    if (now - entry.at > SPEECH_CACHE_MS) speechCache.delete(key);
  }
  while (speechCache.size > SPEECH_CACHE_MAX) {
    const oldest = speechCache.keys().next().value;
    if (!oldest) break;
    speechCache.delete(oldest);
  }
}

async function synthesizeSpeech(input: string, locale: CoachLocale): Promise<SpeechAudio | null> {
  const target = ttsTarget(locale);
  const url = `${target.baseUrl}/audio/speech`;
  const key = ttsApiKey();
  const started = Date.now();
  console.log("[CoachCharacter] speech request", {
    locale: target.locale,
    chars: input.length,
    url,
    model: target.model,
    voice: target.voice,
  });
  const post = (responseFormat: "mp3" | "wav") =>
    undiciFetch(url, {
      method: "POST",
      headers: withNgrokHeaders(url, {
        "Content-Type": "application/json",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      }),
      body: JSON.stringify({
        input,
        model: target.model,
        voice: target.voice,
        language: target.language,
        response_format: responseFormat,
      }),
      dispatcher: new Agent({ headersTimeout: 90_000, bodyTimeout: 90_000, connectTimeout: 5_000 }),
    });
  try {
    let r = await post("mp3");
    if (!r.ok) r = await post("wav");
    if (!r.ok) {
      const detail = (await r.text()).slice(0, 200);
      console.warn("[CoachCharacter] speech HTTP error", {
        status: r.status,
        detail,
        locale: target.locale,
        model: target.model,
        voice: target.voice,
      });
      return null;
    }
    const buf = Buffer.from(await r.arrayBuffer());
    const mimeType = r.headers.get("content-type")?.split(";")[0]?.trim() || "audio/mpeg";
    console.log("[CoachCharacter] speech ok", {
      locale: target.locale,
      bytes: buf.length,
      mimeType,
      ms: Date.now() - started,
    });
    return { audioBase64: buf.toString("base64"), mimeType };
  } catch (e) {
    console.warn("[CoachCharacter] speech unavailable", {
      locale: target.locale,
      model: target.model,
      err: e instanceof Error ? e.message : e,
    });
    return null;
  }
}

function cachedSpeech(locale: CoachLocale, part: SpeechPart, text: string): Promise<SpeechAudio | null> {
  pruneSpeechCache();
  const key = `${locale}|${part}|${text}`;
  const hit = speechCache.get(key);
  if (hit && Date.now() - hit.at <= SPEECH_CACHE_MS) return hit.promise;
  const promise = synthesizeSpeech(text, locale).then((audio) => {
    if (!audio) speechCache.delete(key);
    return audio;
  });
  speechCache.set(key, { at: Date.now(), promise });
  return promise;
}

/** Start first-sentence TTS as soon as the text reply exists. */
function warmSpeech(reply: string, locale: CoachLocale) {
  const input = speechText(applyPronunciation(reply, locale));
  if (!input) return;
  const { lead, rest } = splitLeadAndRest(input);
  void cachedSpeech(locale, "lead", lead);
  if (rest) void cachedSpeech(locale, "rest", rest);
}

router.post("/chat", async (req, res) => {
  const userId = await resolveUserId(req);
  if (!userId) return res.status(401).json({ error: "Unauthorized" });
  const history = sanitizeHistory(req.body?.messages);
  if (!history.length || history[history.length - 1].role !== "user") {
    return res.status(400).json({ error: "messages must end with a user message" });
  }
  const analysisId = typeof req.body?.analysisId === "string" ? req.body.analysisId.trim() : "";
  const locale = readLocale(req.body?.locale);
  try {
    const ctx = await buildCoachContext(userId, {
      analysisId,
      message: history[history.length - 1].content,
      locale,
    }).catch(() => null);
    const summary = ctx ? contextPrompt(ctx) : null;
    const completion = await xevoChatCompletion(
      {
        model: "unsloth/Qwen3.5-4B-GGUF",
        messages: [{ role: "system", content: personaPrompt(summary) }, ...history],
        temperature: 0.7,
        max_tokens: 120,
      },
      { timeoutMs: 60_000, logLabel: "coach-character-chat" }
    );
    const reply = cleanReply(readChatContent(completion));
    if (!reply) return res.status(502).json({ error: "Empty reply" });
    warmSpeech(reply, locale);
    return res.json({ reply });
  } catch (e) {
    console.error("[CoachCharacter] chat error", e instanceof Error ? e.message : e);
    return res.status(502).json({ error: "Coach is unavailable right now" });
  }
});

router.post("/context", async (req, res) => {
  const userId = await resolveUserId(req);
  if (!userId) return res.status(401).json({ error: "Unauthorized" });
  const message = typeof req.body?.message === "string" ? req.body.message.slice(0, MAX_MESSAGE_CHARS) : "";
  const analysisId = typeof req.body?.analysisId === "string" ? req.body.analysisId : "";
  try {
    const ctx = await buildCoachContext(userId, { analysisId, message, locale: readLocale(req.body?.locale) });
    return res.json(ctx);
  } catch (e) {
    console.error("[CoachCharacter] context error", e instanceof Error ? e.message : e);
    return res.json(emptyContext() satisfies CoachContext);
  }
});

router.post("/speech", async (req, res) => {
  const userId = await resolveUserId(req);
  if (!userId) return res.status(401).json({ error: "Unauthorized" });
  const raw = typeof req.body?.text === "string" ? req.body.text : "";
  const locale = readLocale(req.body?.locale);
  const part = readSpeechPart(req.body?.part);
  const prepared = speechText(applyPronunciation(raw, locale));
  if (!prepared) return res.status(400).json({ error: "text is required" });
  const split = part === "lead" ? splitLeadAndRest(prepared) : { lead: prepared, rest: "" };
  const input = part === "lead" ? split.lead : prepared;
  const audio = await cachedSpeech(locale, part, input);
  if (!audio) return res.status(503).json({ error: "Voice is offline" });
  return res.json({
    audioBase64: audio.audioBase64,
    mimeType: audio.mimeType,
    locale,
    voice: ttsTarget(locale).voice,
    restText: part === "lead" && split.rest ? split.rest : undefined,
  });
});

router.post("/transcribe", async (req, res) => {
  const userId = await resolveUserId(req);
  if (!userId) return res.status(401).json({ error: "Unauthorized" });
  const audio = typeof req.body?.audioBase64 === "string" ? req.body.audioBase64.trim() : "";
  if (!audio) return res.status(400).json({ error: "audioBase64 is required" });
  if (audio.length > MAX_AUDIO_B64_CHARS) return res.status(413).json({ error: "Audio is too large" });
  const language =
    typeof req.body?.language === "string" && req.body.language.trim()
      ? req.body.language.trim()
      : undefined;

  const url = `${mainStudioRoot()}/api/inference/audio/transcribe`;
  const key = String(process.env.XEVO_LLM_API_KEY ?? "").trim();
  try {
    const r = await undiciFetch(url, {
      method: "POST",
      headers: withNgrokHeaders(url, {
        "Content-Type": "application/json",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      }),
      body: JSON.stringify({ audio, language, fast: true }),
      dispatcher: new Agent({ headersTimeout: 120_000, bodyTimeout: 120_000, connectTimeout: 10_000 }),
    });
    const raw = await r.text();
    if (!r.ok) {
      console.warn("[CoachCharacter] transcribe HTTP error", { status: r.status, detail: raw.slice(0, 200) });
      return res.status(502).json({ error: "Could not transcribe audio" });
    }
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      /* non-JSON */
    }
    const text = typeof parsed.text === "string" ? parsed.text : typeof parsed.transcript === "string" ? parsed.transcript : "";
    return res.json({ text: text.trim() });
  } catch (e) {
    console.warn("[CoachCharacter] transcribe unavailable", e instanceof Error ? e.message : e);
    return res.status(502).json({ error: "Could not transcribe audio" });
  }
});

export default router;
