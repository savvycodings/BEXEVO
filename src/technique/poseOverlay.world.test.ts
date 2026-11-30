import assert from 'node:assert/strict'
import { test } from 'node:test'
import { slimPoseRowForOverlay } from './poseOverlay'

test('slimPoseRowForOverlay keeps MediaPipe world joints for Smart 3D', () => {
  const row = {
    frame: 12,
    landmarks: { LEFT_HIP: { x: 0.4, y: 0.5, z: 0 } },
    world: { LEFT_HIP: { x: 0.01, y: 0.02, z: 0.03 } },
  }
  const slim = slimPoseRowForOverlay(row)
  assert.ok(slim)
  assert.equal(slim!.frame, 12)
  assert.deepEqual(slim!.world, row.world)
})
