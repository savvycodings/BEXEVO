/**
 * Mirrors FAXevo/app/.../smart3dWarp.ts — keep contact-warp math in sync.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

function warpPlayTime(
  playerT: number,
  player: { contactAt: number; startAt?: number; endAt?: number },
  ideal: { contactAt: number; startAt?: number; endAt?: number }
): number {
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
  const t = clamp(playerT, 0, 1)
  const p0 = player.startAt ?? 0
  const pC = clamp(player.contactAt, 0.05, 0.95)
  const p1 = player.endAt ?? 1
  const i0 = ideal.startAt ?? 0
  const iC = clamp(ideal.contactAt, 0.05, 0.95)
  const i1 = ideal.endAt ?? 1
  const seg = (x: number, a0: number, a1: number, b0: number, b1: number) =>
    a1 - a0 > 1e-6 ? b0 + ((x - a0) * (b1 - b0)) / (a1 - a0) : b0
  if (t <= pC) return clamp(seg(t, p0, pC, i0, iC), 0, 1)
  return clamp(seg(t, pC, p1, iC, i1), 0, 1)
}

test('smart3d warpPlayTime maps contact to contact', () => {
  assert.ok(Math.abs(warpPlayTime(0.6, { contactAt: 0.6 }, { contactAt: 0.7 }) - 0.7) < 1e-9)
})

test('smart3d warpPlayTime maps prep linearly', () => {
  assert.ok(Math.abs(warpPlayTime(0.25, { contactAt: 0.5 }, { contactAt: 0.8 }) - 0.4) < 1e-9)
})
