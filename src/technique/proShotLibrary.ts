import fs from 'fs'
import path from 'path'
import {
  hologramStoredFile,
  type HologramKeypoints,
  type HologramOrbitFrame,
  type HologramPartId,
  type HologramResult,
} from './hologram'
import type { HologramOrbit } from './hologramOrbit'
import { HOLOGRAM_PART_IDS } from './hologramGrid'

/** Camera ids the shot picker sends. `behind` is the sheet's back camera. */
export const PRO_LIBRARY_VIEWS = [
  'front',
  'behind',
  'side',
  'deg45_right_side_left_camera',
  'deg45_right_side_right_camera',
  'deg45_left_side_right_camera',
  'deg45_left_side_left_camera',
] as const

const VIDEO_EXTS = ['.mp4', '.mov', '.MP4', '.MOV']

export type ProLibraryClip = {
  id: string
  strokePreset: string
  viewId: string
  videoPath: string
}

/** Railway volume when it is mounted, otherwise the local uploads copy. */
export function proLibraryRoot(): string {
  const env = process.env.PRO_LIBRARY_ROOT?.trim()
  if (env) return env
  const railway = '/data/pro-library'
  if (fs.existsSync(railway)) return railway
  return path.join(process.cwd(), 'uploads', 'pro-library')
}

export function proClipId(strokePreset: string, viewId: string): string {
  return `${strokePreset}:${viewId}`
}

/** Clip id on disk (`forehand_volley:front` → `forehand_volley__front`). */
function clipStem(id: string): string {
  return id.replace(/:/g, '__')
}

/** Bump when Ideal Form look changes (colourway / racket) so stale disk/DB caches are not reused. */
const PRO_HOLOGRAM_LOOK = 'white_banana_v1'

/** Hologram still/orbit stem — includes look so white does not reuse orange files. */
function renderStem(id: string): string {
  return `${clipStem(id)}__${PRO_HOLOGRAM_LOOK}`
}

export function proRenderPublicPath(id: string): string {
  return `/pro-library/${renderStem(id)}.png`
}

export function proOrbitPublicPath(id: string): string {
  return `/pro-library/${renderStem(id)}.mp4`
}

export function proOrbitDiskPath(id: string): string {
  return path.join(proLibraryRoot(), 'renders', `${renderStem(id)}.mp4`)
}

function renderDiskPath(id: string, kind: 'image' | 'frame'): string {
  const name = kind === 'image' ? `${renderStem(id)}.png` : `${renderStem(id)}-frame.png`
  return path.join(proLibraryRoot(), 'renders', name)
}

/** Labeled CoreShots impact still on the volume (`impact/{preset}__{view}.png`). */
export function proImpactStillDiskPath(id: string): string {
  return path.join(proLibraryRoot(), 'impact', `${clipStem(id)}.png`)
}

export function proImpactStillPublicPath(id: string): string {
  return `/pro-library/impact/${clipStem(id)}.png`
}

const IMPACT_EXTS = ['.png', '.PNG', '.jpg', '.JPG', '.jpeg', '.JPEG', '.webp', '.WEBP']

function impactFileOk(file: string): boolean {
  try {
    return fs.existsSync(file) && fs.statSync(file).size > 0
  } catch {
    return false
  }
}

/** Curated impact contact still for this shot and camera, when present on disk. */
export function findProImpactStill(
  strokePreset: string,
  viewId: string
): { id: string; strokePreset: string; viewId: string; imagePath: string } | null {
  const preset = strokePreset.trim()
  const view = viewId.trim()
  if (!preset || !view) return null
  const id = proClipId(preset, view)
  const stemPath = proImpactStillDiskPath(id)
  // Prefer a real PNG; skip 0-byte placeholders that block the JPG fallback on Railway.
  if (impactFileOk(stemPath)) {
    return { id, strokePreset: preset, viewId: view, imagePath: stemPath }
  }
  const dir = path.join(proLibraryRoot(), 'impact')
  for (const ext of IMPACT_EXTS) {
    if (ext === '.png') continue
    const alt = path.join(dir, `${clipStem(id)}${ext}`)
    if (impactFileOk(alt)) return { id, strokePreset: preset, viewId: view, imagePath: alt }
  }
  return null
}

/** The curated clip for this shot and camera, when the file is on disk. */
export function findProClip(strokePreset: string, viewId: string): ProLibraryClip | null {
  const preset = strokePreset.trim()
  const view = viewId.trim()
  if (!preset) return null
  const dir = path.join(proLibraryRoot(), preset)
  if (!fs.existsSync(dir)) {
    // Case-insensitive folder match (Excel sheets often differ in casing from the app preset).
    const root = proLibraryRoot()
    if (!fs.existsSync(root)) return null
    const match = fs.readdirSync(root).find((name) => name.toLowerCase() === preset.toLowerCase())
    if (!match) return null
    return findProClip(match, view || 'front')
  }
  const tryView = (v: string): ProLibraryClip | null => {
    for (const ext of VIDEO_EXTS) {
      const videoPath = path.join(dir, `${v}${ext}`)
      if (fs.existsSync(videoPath)) {
        return { id: proClipId(preset, v), strokePreset: preset, viewId: v, videoPath }
      }
    }
    return null
  }
  if (view) {
    const exact = tryView(view)
    if (exact) return exact
  }
  // Compare / Save & Track: fall back so a missing camera angle still plays the shot's pro clip.
  for (const fallback of ['front', 'side', 'behind', ...PRO_LIBRARY_VIEWS]) {
    if (fallback === view) continue
    const hit = tryView(fallback)
    if (hit) return hit
  }
  return null
}

function readContactMap(file: string): Record<string, number> {
  if (!fs.existsSync(file)) return {}
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
    const out: Record<string, number> = {}
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = Math.round(value)
    }
    return out
  } catch {
    return {}
  }
}

/**
 * Pro contact frame: ball-and-racket median, same rule as train_modal_app.
 * The volume file wins; the copy shipped with the server is the fallback.
 */
export function readProContactFrame(id: string): number | null {
  const maps = [
    readContactMap(path.join(proLibraryRoot(), 'contacts.json')),
    readContactMap(path.join(__dirname, 'proLibraryContacts.json')),
  ]
  for (const map of maps) {
    const frame = map[id]
    if (frame != null) return frame
  }
  return null
}

export function proStoredFile(publicPath: string): string | null {
  if (publicPath.startsWith('/pro-library/impact/')) {
    return path.join(proLibraryRoot(), 'impact', path.basename(publicPath))
  }
  if (publicPath.startsWith('/pro-library/')) {
    return path.join(proLibraryRoot(), 'renders', path.basename(publicPath))
  }
  if (publicPath.startsWith('/uploads/technique-holograms/')) {
    return hologramStoredFile(publicPath)
  }
  if (publicPath.startsWith('/uploads/')) {
    return path.join(process.cwd(), publicPath.replace(/^\//, ''))
  }
  return null
}

/**
 * Register a CoreShots impact PNG as the shared pro contact still (no Nano Banana).
 * Copies into renders/ so /pro-library/{stem}.png serves it while/after Seedance.
 */
export async function saveSharedProImpactStill(opts: {
  id: string
  strokePreset: string
  viewId: string
  imagePath: string
  videoPath?: string | null
}): Promise<HologramResult> {
  if (!fs.existsSync(opts.imagePath)) throw new Error('Impact still file is missing')
  const dir = path.join(proLibraryRoot(), 'renders')
  fs.mkdirSync(dir, { recursive: true })
  const imageDisk = renderDiskPath(opts.id, 'image')
  const frameDisk = renderDiskPath(opts.id, 'frame')
  fs.copyFileSync(opts.imagePath, imageDisk)
  fs.copyFileSync(opts.imagePath, frameDisk)
  const image = proRenderPublicPath(opts.id)
  const frameImage = `/pro-library/${renderStem(opts.id)}-frame.png`
  const contactFrame = readProContactFrame(opts.id)
  const clip = findProClip(opts.strokePreset, opts.viewId)
  const videoPath = opts.videoPath?.trim() || clip?.videoPath || `impact:${opts.id}`
  const saved: HologramResult = {
    image,
    frameImage,
    contactMs: null,
    frame: contactFrame,
    keypoints: null,
  }
  const { db } = await import('../db')
  const { proHologramRender } = await import('../db/schema')
  const { eq } = await import('drizzle-orm')
  const values = {
    id: opts.id,
    strokePreset: opts.strokePreset,
    viewId: opts.viewId,
    videoPath,
    contactFrame,
    image,
    frameImage,
    keypoints: null,
    updatedAt: new Date(),
  }
  const existing = await db
    .select({ id: proHologramRender.id })
    .from(proHologramRender)
    .where(eq(proHologramRender.id, opts.id))
    .limit(1)
  if (existing[0]) await db.update(proHologramRender).set(values).where(eq(proHologramRender.id, opts.id))
  else await db.insert(proHologramRender).values(values)
  return saved
}

function loadSharedProParts(id: string): Partial<Record<HologramPartId, string>> | null {
  const dir = path.join(proLibraryRoot(), 'renders')
  const stem = renderStem(id)
  const parts: Partial<Record<HologramPartId, string>> = {}
  for (const part of HOLOGRAM_PART_IDS) {
    const disk = path.join(dir, `${stem}-part-${part}.png`)
    if (fs.existsSync(disk)) parts[part] = `/pro-library/${stem}-part-${part}.png`
  }
  return Object.keys(parts).length ? parts : null
}

/** Stored Ideal Form still (metallic white). Missing / stale look means it has to be rendered again. */
export async function loadSharedProHologram(id: string): Promise<HologramResult | null> {
  const { db } = await import('../db')
  const { proHologramRender } = await import('../db/schema')
  const { eq } = await import('drizzle-orm')
  const row = (
    await db.select().from(proHologramRender).where(eq(proHologramRender.id, id)).limit(1)
  )[0]
  if (!row?.image || !row.frameImage) return null
  // Ignore pre-white (orange) cache rows so Seedance / Banana re-run in the new look.
  const expectedImage = proRenderPublicPath(id)
  if (row.image !== expectedImage) return null
  const imageDisk = proStoredFile(row.image)
  const frameDisk = proStoredFile(row.frameImage)
  const localStill =
    Boolean(imageDisk && frameDisk && fs.existsSync(imageDisk) && fs.existsSync(frameDisk))
  const orbitDisk = row.orbitVideo ? proStoredFile(row.orbitVideo) : null
  const localOrbit = Boolean(orbitDisk && fs.existsSync(orbitDisk))
  // Finished shared Ideal Form in DB — reuse public paths even when this machine has no
  // pro-library volume (local-auth laptop). Client loads bytes from Railway / volume host.
  if (!localStill && !row.orbitVideo) return null
  const parts = localStill ? loadSharedProParts(id) : null
  const orbitReady = localOrbit || Boolean(row.orbitVideo)
  return {
    image: row.image,
    frameImage: row.frameImage,
    contactMs: null,
    frame: row.contactFrame,
    keypoints: (row.keypoints as HologramKeypoints | null) ?? null,
    ...(parts ? { parts } : {}),
    ...(orbitReady
      ? {
          orbitVideo: row.orbitVideo,
          orbitDurationMs: row.orbitDurationMs,
          orbitFrameCount: row.orbitFrameCount,
          orbitWidth: row.orbitWidth,
          orbitHeight: row.orbitHeight,
          orbitFrames: Array.isArray(row.orbitFrames) ? (row.orbitFrames as HologramOrbitFrame[]) : null,
        }
      : {}),
  }
}

/**
 * Ideal Form for this shot: prefer the player's camera, else any finished shared
 * orbit for the same stroke (local-auth often lacks the exact view on disk/DB).
 */
export async function loadSharedProHologramForShot(
  strokePreset: string,
  viewId: string
): Promise<{ clipId: string; result: HologramResult } | null> {
  const preset = strokePreset.trim()
  const view = viewId.trim() || 'front'
  if (!preset) return null
  const preferred = proClipId(preset, view)
  const exact = await loadSharedProHologram(preferred)
  if (exact?.orbitVideo || exact?.image) {
    return { clipId: preferred, result: exact }
  }
  const { db } = await import('../db')
  const { proHologramRender } = await import('../db/schema')
  const { eq, and, isNotNull } = await import('drizzle-orm')
  const rows = await db
    .select({
      id: proHologramRender.id,
      viewId: proHologramRender.viewId,
      orbitVideo: proHologramRender.orbitVideo,
    })
    .from(proHologramRender)
    .where(and(eq(proHologramRender.strokePreset, preset), isNotNull(proHologramRender.orbitVideo)))
  if (!rows.length) return null
  const order = [view, ...PRO_LIBRARY_VIEWS.filter((v) => v !== view)]
  for (const want of order) {
    const hit = rows.find((r) => r.viewId === want && r.orbitVideo)
    if (!hit) continue
    const result = await loadSharedProHologram(hit.id)
    if (result?.orbitVideo || result?.image) {
      console.log('[Technique][hologram] pro shared fallback view', {
        wanted: preferred,
        using: hit.id,
      })
      return { clipId: hit.id, result }
    }
  }
  return null
}

/** Keep the Ideal Form still so the next player with this shot does not call Nano Banana. */
export async function saveSharedProHologram(opts: {
  id: string
  strokePreset: string
  viewId: string
  videoPath: string
  result: HologramResult
}): Promise<HologramResult> {
  const dir = path.join(proLibraryRoot(), 'renders')
  fs.mkdirSync(dir, { recursive: true })
  const imageDisk = renderDiskPath(opts.id, 'image')
  const frameDisk = renderDiskPath(opts.id, 'frame')
  const srcImage = proStoredFile(opts.result.image)
  const srcFrame = proStoredFile(opts.result.frameImage)
  if (!srcImage || !srcFrame || !fs.existsSync(srcImage) || !fs.existsSync(srcFrame)) {
    throw new Error('Ideal Form hologram files are missing')
  }
  fs.copyFileSync(srcImage, imageDisk)
  fs.copyFileSync(srcFrame, frameDisk)
  const image = proRenderPublicPath(opts.id)
  const frameImage = `/pro-library/${renderStem(opts.id)}-frame.png`
  const stem = renderStem(opts.id)
  const parts: Partial<Record<HologramPartId, string>> = {}
  for (const part of HOLOGRAM_PART_IDS) {
    const srcPart = opts.result.parts?.[part] ? proStoredFile(opts.result.parts[part]!) : null
    if (!srcPart || !fs.existsSync(srcPart)) continue
    const dest = path.join(dir, `${stem}-part-${part}.png`)
    fs.copyFileSync(srcPart, dest)
    parts[part] = `/pro-library/${stem}-part-${part}.png`
  }
  const saved: HologramResult = {
    ...opts.result,
    image,
    frameImage,
    ...(Object.keys(parts).length ? { parts } : { parts: undefined }),
  }
  const { db } = await import('../db')
  const { proHologramRender } = await import('../db/schema')
  const { eq } = await import('drizzle-orm')
  const values = {
    id: opts.id,
    strokePreset: opts.strokePreset,
    viewId: opts.viewId,
    videoPath: opts.videoPath,
    contactFrame: opts.result.frame,
    image,
    frameImage,
    keypoints: opts.result.keypoints,
    updatedAt: new Date(),
  }
  const existing = await db
    .select({ id: proHologramRender.id })
    .from(proHologramRender)
    .where(eq(proHologramRender.id, opts.id))
    .limit(1)
  if (existing[0]) await db.update(proHologramRender).set(values).where(eq(proHologramRender.id, opts.id))
  else await db.insert(proHologramRender).values(values)
  return saved
}

/** Attach the shared Seedance clip. The mp4 is already at the public pro-library path. */
export async function saveSharedProOrbit(id: string, orbit: HologramOrbit): Promise<HologramResult | null> {
  const { db } = await import('../db')
  const { proHologramRender } = await import('../db/schema')
  const { eq } = await import('drizzle-orm')
  await db
    .update(proHologramRender)
    .set({
      orbitVideo: orbit.orbitVideo,
      orbitDurationMs: orbit.orbitDurationMs,
      orbitFrameCount: orbit.orbitFrameCount,
      orbitWidth: orbit.orbitWidth,
      orbitHeight: orbit.orbitHeight,
      orbitFrames: orbit.orbitFrames,
      updatedAt: new Date(),
    })
    .where(eq(proHologramRender.id, id))
  return loadSharedProHologram(id)
}
