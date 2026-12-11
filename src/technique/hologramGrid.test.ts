import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import {
  HOLOGRAM_GRID_CELL,
  HOLOGRAM_GRID_SIZE,
  buildHologramGrid,
  cropPartsFromHologramKeypoints,
  hologramPartFocus,
  partCenter,
  sliceHologramGrid,
} from './hologramGrid'

test('partCenter uses MediaPipe landmarks for torso and racket side', () => {
  const landmarks = {
    LEFT_SHOULDER: { x: 0.4, y: 0.3, visibility: 0.9 },
    RIGHT_SHOULDER: { x: 0.6, y: 0.3, visibility: 0.9 },
    LEFT_HIP: { x: 0.42, y: 0.55, visibility: 0.9 },
    RIGHT_HIP: { x: 0.58, y: 0.55, visibility: 0.9 },
    RIGHT_WRIST: { x: 0.7, y: 0.45, visibility: 0.95 },
    LEFT_WRIST: { x: 0.3, y: 0.45, visibility: 0.2 },
  }
  const torso = partCenter(landmarks, 'torso', 'RIGHT')!
  assert.ok(Math.abs(torso.x - 0.5) < 0.01)
  // Centred on mid-shoulders (same idea as head→nose).
  assert.equal(torso.y, 0.3)
  assert.deepEqual(partCenter(landmarks, 'racket', 'RIGHT'), { x: 0.7, y: 0.45 })
  assert.equal(partCenter(landmarks, 'head', 'RIGHT'), null)
})

test('partCenter frames the racket-side shoulder on the joint', () => {
  const landmarks = {
    NOSE: { x: 0.5, y: 0.18, visibility: 0.9 },
    LEFT_SHOULDER: { x: 0.35, y: 0.32, visibility: 0.9 },
    RIGHT_SHOULDER: { x: 0.65, y: 0.3, visibility: 0.9 },
  }
  assert.deepEqual(partCenter(landmarks, 'shoulder', 'RIGHT'), { x: 0.65, y: 0.3 })
  assert.deepEqual(partCenter(landmarks, 'shoulder', 'LEFT'), { x: 0.35, y: 0.32 })
})

test('partCenter torso stays on shoulders even with ankle-like hips', () => {
  const landmarks = {
    LEFT_SHOULDER: { x: 0.4, y: 0.28, visibility: 0.9 },
    RIGHT_SHOULDER: { x: 0.6, y: 0.28, visibility: 0.9 },
    LEFT_HIP: { x: 0.42, y: 0.92, visibility: 0.9 },
    RIGHT_HIP: { x: 0.58, y: 0.92, visibility: 0.9 },
  }
  const torso = partCenter(landmarks, 'torso', 'RIGHT')!
  assert.equal(torso.y, 0.28)
})

test('buildHologramGrid and sliceHologramGrid round-trip cell 0', async () => {
  const source = await sharp({
    create: { width: 900, height: 1200, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .png()
    .toBuffer()
  const fullBody = await sharp({
    create: { width: 1024, height: 1024, channels: 3, background: { r: 200, g: 40, b: 40 } },
  })
    .png()
    .toBuffer()
  const landmarks = {
    NOSE: { x: 0.5, y: 0.2, visibility: 0.9 },
    LEFT_SHOULDER: { x: 0.4, y: 0.35, visibility: 0.9 },
    RIGHT_SHOULDER: { x: 0.6, y: 0.35, visibility: 0.9 },
    LEFT_ELBOW: { x: 0.35, y: 0.45, visibility: 0.9 },
    RIGHT_ELBOW: { x: 0.65, y: 0.45, visibility: 0.9 },
    LEFT_WRIST: { x: 0.3, y: 0.5, visibility: 0.9 },
    RIGHT_WRIST: { x: 0.7, y: 0.5, visibility: 0.9 },
    LEFT_HIP: { x: 0.42, y: 0.55, visibility: 0.9 },
    RIGHT_HIP: { x: 0.58, y: 0.55, visibility: 0.9 },
    LEFT_KNEE: { x: 0.44, y: 0.7, visibility: 0.9 },
    RIGHT_KNEE: { x: 0.56, y: 0.7, visibility: 0.9 },
    LEFT_ANKLE: { x: 0.45, y: 0.85, visibility: 0.9 },
    RIGHT_ANKLE: { x: 0.55, y: 0.85, visibility: 0.9 },
  }
  const built = await buildHologramGrid({
    sourceFrame: source,
    fullBody,
    landmarks,
    fullBodyCrop: { left: 150, top: 200, side: 600, srcW: 900, srcH: 1200 },
    racketSide: 'RIGHT',
  })
  const meta = await sharp(built.grid).metadata()
  assert.equal(meta.width, HOLOGRAM_GRID_SIZE)
  assert.equal(meta.height, HOLOGRAM_GRID_SIZE)
  assert.ok(built.filledParts.includes('head'))
  assert.ok(built.filledParts.includes('racket'))

  const sliced = await sliceHologramGrid(built.grid, HOLOGRAM_GRID_CELL)
  const fullMeta = await sharp(sliced.full).metadata()
  assert.equal(fullMeta.width, HOLOGRAM_GRID_CELL)
  assert.ok(sliced.parts.head)
  assert.ok(sliced.parts.torso)
})

test('hologramPartFocus frames the pala past the wrist, not the ankles', () => {
  const keypoints = {
    right_wrist: { x: 0.72, y: 0.42, score: 0.9 },
    right_elbow: { x: 0.6, y: 0.4, score: 0.9 },
    left_hip: { x: 0.42, y: 0.55, score: 0.9 },
    right_hip: { x: 0.58, y: 0.55, score: 0.9 },
    left_ankle: { x: 0.45, y: 0.9, score: 0.9 },
    right_ankle: { x: 0.55, y: 0.9, score: 0.9 },
    nose: { x: 0.5, y: 0.18, score: 0.9 },
  }
  const racket = hologramPartFocus(keypoints, 'racket', 'RIGHT')!
  // Mid wrist↔tip: further out than the wrist, still nowhere near the feet.
  assert.ok(racket.x > 0.72)
  assert.ok(racket.x < 0.9)
  assert.ok(Math.abs(racket.y - 0.42) < 0.05)
  const feet = hologramPartFocus(keypoints, 'feet', 'RIGHT')!
  assert.ok(feet.y > 0.8)
  assert.ok(Math.abs(racket.y - feet.y) > 0.3)
})

test('hologramPartFocus prefers the striking-side knee, not the gap between legs', () => {
  const keypoints = {
    left_knee: { x: 0.35, y: 0.72, score: 0.9 },
    right_knee: { x: 0.65, y: 0.72, score: 0.9 },
  }
  assert.deepEqual(hologramPartFocus(keypoints, 'knee', 'RIGHT'), { x: 0.65, y: 0.72 })
  assert.deepEqual(hologramPartFocus(keypoints, 'knee', 'LEFT'), { x: 0.35, y: 0.72 })
})

test('cropPartsFromHologramKeypoints returns each part buffer', async () => {
  const fullBody = await sharp({
    create: { width: 512, height: 512, channels: 3, background: { r: 40, g: 80, b: 160 } },
  })
    .png()
    .toBuffer()
  const keypoints = {
    nose: { x: 0.5, y: 0.15, score: 0.9 },
    left_shoulder: { x: 0.4, y: 0.3, score: 0.9 },
    right_shoulder: { x: 0.6, y: 0.3, score: 0.9 },
    right_elbow: { x: 0.65, y: 0.42, score: 0.9 },
    right_wrist: { x: 0.7, y: 0.5, score: 0.9 },
    left_hip: { x: 0.42, y: 0.55, score: 0.9 },
    right_hip: { x: 0.58, y: 0.55, score: 0.9 },
    left_knee: { x: 0.44, y: 0.72, score: 0.9 },
    right_knee: { x: 0.56, y: 0.72, score: 0.9 },
    left_ankle: { x: 0.45, y: 0.88, score: 0.9 },
    right_ankle: { x: 0.55, y: 0.88, score: 0.9 },
  }
  const parts = await cropPartsFromHologramKeypoints({
    fullBody,
    keypoints,
    side: 'RIGHT',
    outSize: 256,
  })
  assert.ok(parts.head)
  assert.ok(parts.racket)
  assert.ok(parts.feet)
  assert.ok(parts.shoulder)
  const meta = await sharp(parts.racket!).metadata()
  assert.equal(meta.width, 256)
  assert.equal(meta.height, 256)
})
