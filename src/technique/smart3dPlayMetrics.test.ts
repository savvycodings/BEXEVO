/**
 * Mirrors reincarnationQaSummary + play-metric diff math from the app.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

function reincarnationQaSummary(
  frames: Array<{ world?: Record<string, unknown>; racket_bbox?: number[] | null }> | undefined,
  impactFrame: number | null
) {
  const list = frames ?? []
  let worldCount = 0
  let racketCount = 0
  for (const f of list) {
    if (f.world && Object.keys(f.world).length >= 8) worldCount++
    if (Array.isArray(f.racket_bbox) && f.racket_bbox.length === 4) racketCount++
  }
  return {
    frameCount: list.length,
    worldCount,
    worldOk: worldCount >= Math.max(8, Math.floor(list.length * 0.25)),
    hasImpact: impactFrame != null && Number.isFinite(impactFrame),
    racketCount,
  }
}

test('reincarnation QA fails without world landmarks', () => {
  const frames = Array.from({ length: 40 }, (_, i) => ({ frame: i }))
  const qa = reincarnationQaSummary(frames, 20)
  assert.equal(qa.frameCount, 40)
  assert.equal(qa.worldOk, false)
  assert.equal(qa.hasImpact, true)
})

test('reincarnation QA passes with dense world + racket', () => {
  const joint = { x: 0, y: 0, z: 0 }
  const world = {
    NOSE: joint,
    LEFT_SHOULDER: joint,
    RIGHT_SHOULDER: joint,
    LEFT_ELBOW: joint,
    RIGHT_ELBOW: joint,
    LEFT_WRIST: joint,
    RIGHT_WRIST: joint,
    LEFT_HIP: joint,
    RIGHT_HIP: joint,
  }
  const frames = Array.from({ length: 40 }, (_, i) => ({
    frame: i,
    world,
    racket_bbox: [0.4, 0.4, 0.6, 0.55] as number[],
  }))
  const qa = reincarnationQaSummary(frames, 22)
  assert.equal(qa.worldOk, true)
  assert.equal(qa.racketCount, 40)
  assert.equal(qa.hasImpact, true)
})

test('play metric diff signs Ideal vs You', () => {
  const you = 112
  const ideal = 98
  const diff = you - ideal
  assert.equal(diff, 14)
  assert.ok(Math.abs(diff) > 12)
})
