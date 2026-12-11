import sharp from 'sharp'

/**
 * 3×3 contact board for Nano Banana: full body in cell 0, MediaPipe-centered
 * close-ups in the rest. Cell order matches the Smart 3D body-part grid.
 */
export const HOLOGRAM_GRID_CELL = 480
export const HOLOGRAM_GRID_COLS = 3
export const HOLOGRAM_GRID_ROWS = 3
export const HOLOGRAM_GRID_SIZE = HOLOGRAM_GRID_CELL * HOLOGRAM_GRID_COLS

export const HOLOGRAM_PART_IDS = [
  'head',
  'shoulder',
  'elbow',
  'wrist',
  'torso',
  'knee',
  'feet',
  'racket',
] as const

export type HologramPartId = (typeof HOLOGRAM_PART_IDS)[number]

/** Full board slots: index 0 is always the full-body crop. */
export const HOLOGRAM_GRID_SLOTS = ['full', ...HOLOGRAM_PART_IDS] as const
export type HologramGridSlot = (typeof HOLOGRAM_GRID_SLOTS)[number]

type MpLandmark = { x?: number; y?: number; visibility?: number; score?: number }
type Landmarks = Record<string, MpLandmark | undefined>

const VIS_MIN = 0.35

/**
 * How tight the window is vs the full-body square (higher = closer).
 * Tuned so close-ups fill the joint tile (not half-body panels).
 * Racket/feet stay wider so the pala / stance remain readable (not wrist macros).
 */
const PART_ZOOM: Record<HologramPartId, number> = {
  // Same tight style as head — joint fills the tile, not the limb below.
  head: 5.0,
  shoulder: 5.0,
  elbow: 5.2,
  wrist: 5.6,
  /** Sized from shoulder→hip span (see keypointCropSidePx), not this alone. */
  torso: 3.2,
  /** Hit-side knee; slightly open so thigh/shin stay in frame. */
  knee: 4.4,
  /** Both feet / stance — not a single-toe crop. */
  feet: 3.6,
  /** Full pala (handle + head), not a wrist macro. */
  racket: 3.4,
}

/** Extra landmarks used to shrink the crop around the joint cluster. */
function partLandmarkNames(part: HologramPartId, side: 'LEFT' | 'RIGHT'): string[] {
  switch (part) {
    case 'head':
      return ['NOSE', 'LEFT_EYE', 'RIGHT_EYE', 'LEFT_EAR', 'RIGHT_EAR']
    // Shoulder + neck/opposite shoulder only — elbow pulled the crop down onto the arm.
    case 'shoulder':
      return [`${side}_SHOULDER`, 'NOSE', side === 'LEFT' ? 'RIGHT_SHOULDER' : 'LEFT_SHOULDER']
    case 'elbow':
      return [`${side}_SHOULDER`, `${side}_ELBOW`, `${side}_WRIST`]
    case 'wrist':
      return [`${side}_ELBOW`, `${side}_WRIST`, `${side}_INDEX`, `${side}_PINKY`]
    case 'torso':
      return ['LEFT_SHOULDER', 'RIGHT_SHOULDER', 'LEFT_HIP', 'RIGHT_HIP']
    case 'knee':
      // Hit-side chain only — both knees made the span centre on the gap between legs.
      return [`${side}_HIP`, `${side}_KNEE`, `${side}_ANKLE`]
    case 'feet':
      return ['LEFT_ANKLE', 'RIGHT_ANKLE', 'LEFT_HEEL', 'RIGHT_HEEL', 'LEFT_FOOT_INDEX', 'RIGHT_FOOT_INDEX']
    case 'racket':
      return [`${side}_WRIST`, `${side}_INDEX`, `${side}_PINKY`, `${side}_THUMB`]
    default:
      return []
  }
}

function scoreOf(p: MpLandmark | undefined): number {
  if (!p) return 0
  if (typeof p.visibility === 'number') return p.visibility
  if (typeof p.score === 'number') return p.score
  return 0.9
}

function lm(landmarks: Landmarks, name: string): MpLandmark | null {
  const p = landmarks[name] || landmarks[name.toLowerCase()]
  if (!p || typeof p.x !== 'number' || typeof p.y !== 'number') return null
  if (scoreOf(p) < VIS_MIN) return null
  return p
}

function mid(
  a: MpLandmark | null,
  b: MpLandmark | null
): { x: number; y: number } | null {
  if (a && b) return { x: (a.x! + b.x!) / 2, y: (a.y! + b.y!) / 2 }
  if (a) return { x: a.x!, y: a.y! }
  if (b) return { x: b.x!, y: b.y! }
  return null
}

/** Hitting side from wrist visibility, else RIGHT. */
export function inferHologramSide(
  landmarks: Landmarks,
  preferred?: 'LEFT' | 'RIGHT' | null
): 'LEFT' | 'RIGHT' {
  if (preferred === 'LEFT' || preferred === 'RIGHT') return preferred
  const lw = scoreOf(lm(landmarks, 'LEFT_WRIST') ?? undefined)
  const rw = scoreOf(lm(landmarks, 'RIGHT_WRIST') ?? undefined)
  if (lw <= 0 && rw <= 0) return 'RIGHT'
  return lw > rw ? 'LEFT' : 'RIGHT'
}

/** Normalised (0..1) centre in the source frame for a body-part cell. */
export function partCenter(
  landmarks: Landmarks,
  part: HologramPartId,
  side: 'LEFT' | 'RIGHT'
): { x: number; y: number } | null {
  const L = (n: string) => lm(landmarks, n)
  switch (part) {
    case 'head':
      return point(L('NOSE')) ?? mid(L('LEFT_EYE'), L('RIGHT_EYE')) ?? mid(L('LEFT_EAR'), L('RIGHT_EAR'))
    // Same idea as head→nose: centre exactly on the shoulder joint.
    case 'shoulder':
      return point(L(`${side}_SHOULDER`)) ?? mid(L('LEFT_SHOULDER'), L('RIGHT_SHOULDER'))
    case 'elbow':
      return side === 'LEFT' ? point(L('LEFT_ELBOW')) : point(L('RIGHT_ELBOW'))
    case 'wrist':
      return side === 'LEFT' ? point(L('LEFT_WRIST')) : point(L('RIGHT_WRIST'))
    case 'torso': {
      // Centre on the shoulders; crop size reaches the hips (see partCropSide / keypointCropSidePx).
      const shoulders = mid(L('LEFT_SHOULDER'), L('RIGHT_SHOULDER'))
      if (shoulders) return shoulders
      return mid(L('LEFT_HIP'), L('RIGHT_HIP'))
    }
    case 'knee':
      // Prefer striking-side knee — mid(left,right) lands in the gap between legs.
      return (
        (side === 'LEFT' ? point(L('LEFT_KNEE')) : point(L('RIGHT_KNEE'))) ??
        mid(L('LEFT_KNEE'), L('RIGHT_KNEE'))
      )
    case 'feet':
      return (
        mid(L('LEFT_ANKLE'), L('RIGHT_ANKLE')) ??
        mid(L('LEFT_HEEL'), L('RIGHT_HEEL'))
      )
    case 'racket': {
      // Midpoint between wrist and tip estimate so the full pala sits in frame.
      const wrist = side === 'LEFT' ? L('LEFT_WRIST') : L('RIGHT_WRIST')
      const index = side === 'LEFT' ? L('LEFT_INDEX') : L('RIGHT_INDEX')
      const elbow = side === 'LEFT' ? L('LEFT_ELBOW') : L('RIGHT_ELBOW')
      const hips = mid(L('LEFT_HIP'), L('RIGHT_HIP'))
      const clamp01 = (v: number) => Math.min(1, Math.max(0, v))
      if (!wrist) return null
      let tipX = wrist.x!
      let tipY = wrist.y!
      if (index) {
        tipX = clamp01(wrist.x! + (index.x! - wrist.x!) * 1.25)
        tipY = clamp01(wrist.y! + (index.y! - wrist.y!) * 1.25)
      } else if (elbow) {
        tipX = clamp01(wrist.x! + (wrist.x! - elbow.x!) * 1.05)
        tipY = clamp01(wrist.y! + (wrist.y! - elbow.y!) * 1.05)
      }
      if (hips && tipY > hips.y! + 0.06) {
        tipY = clamp01(Math.min(tipY, wrist.y! + Math.max(0, hips.y! - wrist.y!) * 0.4))
      }
      return { x: (wrist.x! + tipX) / 2, y: (wrist.y! + tipY) / 2 }
    }
    default:
      return null
  }
}

function point(p: MpLandmark | null): { x: number; y: number } | null {
  return p && typeof p.x === 'number' && typeof p.y === 'number' ? { x: p.x, y: p.y } : null
}

export type FullBodyCropRect = { left: number; top: number; side: number; srcW: number; srcH: number }

async function blackCell(): Promise<Buffer> {
  return sharp({
    create: {
      width: HOLOGRAM_GRID_CELL,
      height: HOLOGRAM_GRID_CELL,
      channels: 3,
      background: { r: 0, g: 0, b: 0 },
    },
  })
    .png()
    .toBuffer()
}

/**
 * Prefer a window that hugs the part's landmark cluster; fall back to fullBody/zoom.
 * Always tighter than the old half-body crops that looked "too far away".
 */
function partCropSide(
  landmarks: Landmarks,
  part: HologramPartId,
  hitSide: 'LEFT' | 'RIGHT',
  fullBodySide: number,
  srcW: number,
  srcH: number
): number {
  const fromZoom = Math.round(fullBodySide / Math.max(1.2, PART_ZOOM[part]))
  const pts = partLandmarkNames(part, hitSide)
    .map((n) => lm(landmarks, n))
    .filter((p): p is MpLandmark => Boolean(p && typeof p.x === 'number' && typeof p.y === 'number'))
  if (pts.length >= 2) {
    const xs = pts.map((p) => p.x! * srcW)
    const ys = pts.map((p) => p.y! * srcH)
    let span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys))
    // Torso: never open a near-full-body window when hips are mis-detected near the feet.
    if (part === 'torso') span = Math.min(span, Math.min(srcW, srcH) * 0.35)
    if (part === 'shoulder') span = Math.min(span, Math.min(srcW, srcH) * 0.28)
    // ~2.4× the joint cluster, but never looser than the zoom floor.
    const fromSpan = Math.round(Math.max(span * 2.4, 48))
    return Math.max(40, Math.min(fromZoom, fromSpan, Math.min(srcW, srcH)))
  }
  return Math.max(40, Math.min(fromZoom, Math.min(srcW, srcH)))
}

/**
 * Square window centred on (cx,cy) in the source frame.
 * Shrinks near image edges so the focus stays mid-tile (avoids shoulders/torso stuck at the top).
 * Resizes once to `outSize` (Lanczos) — avoid  tiny→480→1024 double upscales that look soft on phones.
 */
async function zoomCell(
  source: Buffer,
  srcW: number,
  srcH: number,
  cx: number,
  cy: number,
  sidePx: number,
  outSize: number = HOLOGRAM_GRID_CELL
): Promise<Buffer> {
  const maxSide = Math.min(srcW, srcH)
  const px = cx * srcW
  const py = cy * srcH
  // Room above/below/left/right of the focus point — never ask for more than 2× that.
  const edgeRoom = 2 * Math.min(px, py, srcW - px, srcH - py)
  const sideC = Math.min(Math.max(32, Math.round(sidePx)), maxSide, Math.max(32, Math.floor(edgeRoom)))
  const left = Math.min(Math.max(0, Math.round(px - sideC / 2)), srcW - sideC)
  const top = Math.min(Math.max(0, Math.round(py - sideC / 2)), srcH - sideC)
  return sharp(source)
    .extract({ left, top, width: sideC, height: sideC })
    .resize(outSize, outSize, { kernel: sharp.kernel.lanczos3 })
    .png()
    .toBuffer()
}

export type BuiltHologramGrid = {
  grid: Buffer
  /** Which part cells actually had a MediaPipe centre. */
  filledParts: HologramPartId[]
  side: 'LEFT' | 'RIGHT'
}

/**
 * Compose the Nano Banana input board.
 * `fullBody` is the existing 1024 (or any square) player crop — fitted into cell 0.
 */
export async function buildHologramGrid(opts: {
  sourceFrame: Buffer
  fullBody: Buffer
  landmarks: Landmarks
  fullBodyCrop: FullBodyCropRect
  racketSide?: 'LEFT' | 'RIGHT' | null
}): Promise<BuiltHologramGrid> {
  const meta = await sharp(opts.sourceFrame).metadata()
  const srcW = meta.width ?? opts.fullBodyCrop.srcW
  const srcH = meta.height ?? opts.fullBodyCrop.srcH
  if (!srcW || !srcH) throw new Error('Source frame has no dimensions')

  const side = inferHologramSide(opts.landmarks, opts.racketSide)
  const fullCell = await sharp(opts.fullBody)
    .resize(HOLOGRAM_GRID_CELL, HOLOGRAM_GRID_CELL, { fit: 'cover' })
    .png()
    .toBuffer()

  const cells: Buffer[] = [fullCell]
  const filledParts: HologramPartId[] = []

  for (const part of HOLOGRAM_PART_IDS) {
    const center = partCenter(opts.landmarks, part, side)
    if (!center) {
      cells.push(await blackCell())
      continue
    }
    const cropSide = partCropSide(opts.landmarks, part, side, opts.fullBodyCrop.side, srcW, srcH)
    cells.push(await zoomCell(opts.sourceFrame, srcW, srcH, center.x, center.y, cropSide))
    filledParts.push(part)
  }

  const composites = cells.map((input, i) => ({
    input,
    left: (i % HOLOGRAM_GRID_COLS) * HOLOGRAM_GRID_CELL,
    top: Math.floor(i / HOLOGRAM_GRID_COLS) * HOLOGRAM_GRID_CELL,
  }))

  const grid = await sharp({
    create: {
      width: HOLOGRAM_GRID_SIZE,
      height: HOLOGRAM_GRID_SIZE,
      channels: 3,
      background: { r: 0, g: 0, b: 0 },
    },
  })
    .composite(composites)
    .png()
    .toBuffer()

  return { grid, filledParts, side }
}

export type SlicedHologramGrid = {
  full: Buffer
  parts: Partial<Record<HologramPartId, Buffer>>
  /** Normalised to the expected board size before slicing. */
  normalizedGrid: Buffer
}

/** Force the model output onto the 1440 board, then cut nine cells. */
export async function sliceHologramGrid(
  edited: Buffer,
  fullOutSize: number
): Promise<SlicedHologramGrid> {
  const normalizedGrid = await sharp(edited)
    .resize(HOLOGRAM_GRID_SIZE, HOLOGRAM_GRID_SIZE, { fit: 'fill' })
    .png()
    .toBuffer()

  const extractCell = async (index: number) => {
    const left = (index % HOLOGRAM_GRID_COLS) * HOLOGRAM_GRID_CELL
    const top = Math.floor(index / HOLOGRAM_GRID_COLS) * HOLOGRAM_GRID_CELL
    return sharp(normalizedGrid)
      .extract({ left, top, width: HOLOGRAM_GRID_CELL, height: HOLOGRAM_GRID_CELL })
      .resize(fullOutSize, fullOutSize, { fit: 'fill' })
      .png()
      .toBuffer()
  }

  const full = await extractCell(0)
  const parts: Partial<Record<HologramPartId, Buffer>> = {}
  for (let i = 0; i < HOLOGRAM_PART_IDS.length; i++) {
    parts[HOLOGRAM_PART_IDS[i]] = await extractCell(i + 1)
  }
  return { full, parts, normalizedGrid }
}

type HoloKp = { x: number; y: number; score?: number }

function holoPoint(
  keypoints: Record<string, HoloKp | undefined>,
  name: string
): { x: number; y: number } | null {
  const p = keypoints[name]
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null
  if ((p.score ?? 1) < 0.2) return null
  return { x: p.x, y: p.y }
}

function holoMid(
  a: { x: number; y: number } | null,
  b: { x: number; y: number } | null
): { x: number; y: number } | null {
  if (a && b) return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
  return a ?? b
}

/**
 * Centre of a body-part crop in the *full-body hologram* (0..1), using posed joints.
 * Racket aims mid wrist↔tip so the full pala is in frame — not a wrist macro or the shin.
 */
export function hologramPartFocus(
  keypoints: Record<string, HoloKp | undefined>,
  part: HologramPartId,
  side: 'LEFT' | 'RIGHT'
): { x: number; y: number } | null {
  const hit = side === 'LEFT' ? 'left' : 'right'
  const P = (n: string) => holoPoint(keypoints, n)
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v))
  switch (part) {
    case 'head':
      return P('nose') ?? holoMid(P('left_eye'), P('right_eye')) ?? holoMid(P('left_ear'), P('right_ear'))
    case 'shoulder':
      // Identical pattern to head→nose: land on the joint itself.
      return P(`${hit}_shoulder`) ?? holoMid(P('left_shoulder'), P('right_shoulder'))
    case 'elbow':
      return P(`${hit}_elbow`)
    case 'wrist':
      return P(`${hit}_wrist`)
    case 'torso': {
      // Centre on mid-shoulders (chest). Window size reaches hips — never centre on hips/legs.
      return (
        holoMid(P('left_shoulder'), P('right_shoulder')) ??
        P('neck') ??
        holoMid(P('left_hip'), P('right_hip'))
      )
    }
    case 'knee':
      // Prefer striking-side knee — mid(left,right) lands in the gap between legs.
      return P(`${hit}_knee`) ?? holoMid(P('left_knee'), P('right_knee'))
    case 'feet':
      return (
        holoMid(P('left_ankle'), P('right_ankle')) ??
        holoMid(P('left_big_toe'), P('right_big_toe')) ??
        holoMid(P('left_heel'), P('right_heel')) ??
        P(`${hit}_ankle`)
      )
    case 'racket': {
      const wrist = P(`${hit}_wrist`)
      const elbow = P(`${hit}_elbow`)
      const hips = holoMid(P('left_hip'), P('right_hip'))
      if (!wrist) return P(`${hit}_elbow`)
      let tip = wrist
      if (elbow) {
        tip = {
          x: clamp01(wrist.x + (wrist.x - elbow.x) * 1.05),
          y: clamp01(wrist.y + (wrist.y - elbow.y) * 1.05),
        }
      }
      // Tip estimate into the lower body → pull back so feet stay out of the pala tile.
      if (hips && tip.y > hips.y + 0.06) {
        tip = {
          x: tip.x,
          y: clamp01(Math.min(tip.y, wrist.y + Math.max(0, hips.y - wrist.y) * 0.4)),
        }
      }
      return { x: (wrist.x + tip.x) / 2, y: (wrist.y + tip.y) / 2 }
    }
    default:
      return null
  }
}

/**
 * Re-crop every part from the full-body hologram using posed keypoints.
 * Prefer this over Nano Banana board cells — the model often swaps feet/racket panels.
 */
/** Pixel side length for a part crop — torso/shoulder hug the joint span so legs stay out. */
function keypointCropSidePx(
  keypoints: Record<string, HoloKp | undefined>,
  part: HologramPartId,
  side: 'LEFT' | 'RIGHT',
  srcW: number,
  srcH: number
): number {
  const fromZoom = Math.round(Math.min(srcW, srcH) / Math.max(1.2, PART_ZOOM[part]))
  const hit = side === 'LEFT' ? 'left' : 'right'
  const P = (n: string) => holoPoint(keypoints, n)
  const maxSide = Math.min(srcW, srcH)
  // Keep enough source pixels that a 1024 output is not a soft 3–5× blow-up.
  const qualityFloor = Math.round(maxSide * 0.22)

  if (part === 'torso') {
    const shoulders = holoMid(P('left_shoulder'), P('right_shoulder'))
    const hips = holoMid(P('left_hip'), P('right_hip'))
    if (shoulders) {
      // Shoulders at crop centre → side ≈ 2× distance down to hips (hips near bottom edge).
      const hipY = hips ? Math.min(hips.y, shoulders.y + 0.22) : shoulders.y + 0.16
      const half = Math.max(Math.abs(hipY - shoulders.y) * srcH, 0.08 * srcH)
      const spanX =
        Math.abs((P('left_shoulder')?.x ?? 0.4) - (P('right_shoulder')?.x ?? 0.6)) * srcW
      const sidePx = Math.max(Math.round(half * 2.15), Math.round(spanX * 1.35), 48)
      const capped = Math.min(sidePx, Math.round(maxSide * 0.4))
      return Math.max(40, Math.min(capped, maxSide))
    }
  }
  if (part === 'shoulder') {
    // Match head: fixed tight zoom on the joint (no elbow / opposite-shoulder span).
    return Math.max(40, Math.min(Math.max(fromZoom, qualityFloor), maxSide))
  }
  if (part === 'racket') {
    const wrist = P(`${hit}_wrist`)
    const elbow = P(`${hit}_elbow`)
    if (wrist && elbow) {
      const forearm = Math.hypot((wrist.x - elbow.x) * srcW, (wrist.y - elbow.y) * srcH)
      // ~3.2× forearm ≈ handle + head of a padel pala in image space.
      const fromSpan = Math.round(Math.max(forearm * 3.2, qualityFloor))
      return Math.max(40, Math.min(Math.max(fromZoom, fromSpan), Math.round(maxSide * 0.55), maxSide))
    }
  }
  if (part === 'knee') {
    const knee = P(`${hit}_knee`)
    const hip = P(`${hit}_hip`)
    const ankle = P(`${hit}_ankle`)
    if (knee && (hip || ankle)) {
      const pts = [knee, hip, ankle].filter(Boolean) as { x: number; y: number }[]
      const xs = pts.map((p) => p.x * srcW)
      const ys = pts.map((p) => p.y * srcH)
      const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys))
      const fromSpan = Math.round(Math.max(span * 2.1, qualityFloor))
      return Math.max(40, Math.min(Math.max(fromZoom, fromSpan), Math.round(maxSide * 0.45), maxSide))
    }
  }
  if (part === 'feet') {
    const la = P('left_ankle')
    const ra = P('right_ankle')
    if (la && ra) {
      const span = Math.max(Math.abs(la.x - ra.x) * srcW, Math.abs(la.y - ra.y) * srcH)
      const fromSpan = Math.round(Math.max(span * 2.8, qualityFloor))
      return Math.max(40, Math.min(Math.max(fromZoom, fromSpan), Math.round(maxSide * 0.5), maxSide))
    }
  }
  return Math.max(40, Math.min(Math.max(fromZoom, qualityFloor), maxSide))
}

export async function cropPartsFromHologramKeypoints(opts: {
  fullBody: Buffer
  keypoints: Record<string, HoloKp | undefined>
  side: 'LEFT' | 'RIGHT'
  outSize: number
}): Promise<Partial<Record<HologramPartId, Buffer>>> {
  const meta = await sharp(opts.fullBody).metadata()
  const srcW = meta.width ?? opts.outSize
  const srcH = meta.height ?? opts.outSize
  if (!srcW || !srcH) return {}

  const parts: Partial<Record<HologramPartId, Buffer>> = {}
  for (const part of HOLOGRAM_PART_IDS) {
    const center = hologramPartFocus(opts.keypoints, part, opts.side)
    if (!center) continue
    const sidePx = keypointCropSidePx(opts.keypoints, part, opts.side, srcW, srcH)
    parts[part] = await zoomCell(opts.fullBody, srcW, srcH, center.x, center.y, sidePx, opts.outSize)
  }
  return parts
}

/** Extra instructions so Nano Banana keeps the board layout while applying the hologram look. */
export function hologramGridPromptSuffix(): string {
  return (
    ' The input is a 3x3 contact board. Top-left is the full body; the other eight cells are close-ups ' +
    'of the same player at the same instant (head, shoulders, elbows, wrists, torso, knees, feet, racket), ' +
    'left-to-right, top-to-bottom after the full-body cell. Apply the holographic look to every cell. ' +
    'Keep the exact 3x3 layout, cell order, framing and proportions of each panel. Do not merge cells, ' +
    'swap panels (especially do not put legs or feet into the racket cell), add labels or change the black gaps between cells.'
  )
}
