import assert from 'node:assert/strict'
import { test } from 'node:test'
import { depthLineAt, depthPoint, visibleDepthLines } from '../src/ui/graph-depth.client.js'

function projectedPoint(x, y, z) {
  return { x, y, z, scale: 100 / (100 + z) }
}

function segment(group, from, to) {
  return { group, from, to, width: 2 }
}

test('crossing links use local perspective depth and leave the rest of the rear link visible', () => {
  const horizontal = segment('horizontal', projectedPoint(0, 50, 0), projectedPoint(100, 50, 100))
  const vertical = segment('vertical', projectedPoint(80, 0, 53), projectedPoint(80, 100, 53))
  const crossing = { x: 80, y: 50 }
  assert.ok((horizontal.from.z + horizontal.to.z) / 2 < vertical.from.z)
  assert.ok(depthPoint(horizontal.from, horizontal.to, 0.5).z < vertical.from.z)
  const localDepth = depthPoint(horizontal.from, horizontal.to, 0.8)
  assert.deepEqual({ x: localDepth.x, y: localDepth.y }, crossing)
  assert.ok(Math.abs(localDepth.z - 200 / 3) < 1e-9)
  assert.ok(localDepth.z > vertical.from.z)

  const lines = visibleDepthLines([horizontal, vertical], [])
  const [rear, front] = lines
  assert.deepEqual(front.spans, [[0, 1]])
  assert.equal(rear.spans.length, 2)
  assert.ok(rear.spans[0][1] < 0.8 && rear.spans[1][0] > 0.8)
  assert.equal(depthLineAt(crossing, lines, 9, true), front)
  assert.equal(depthLineAt({ x: 60, y: 50 }, lines, 9, true), rear)
  assert.equal(depthLineAt({ x: 96, y: 50 }, lines, 9, true), rear)
})

test('an opaque node hides a rear line but leaves a nearer line clickable', () => {
  const behind = segment('behind', projectedPoint(0, 45, 40), projectedPoint(100, 45, 40))
  const inFront = segment('in front', projectedPoint(0, 55, 10), projectedPoint(100, 55, 10))
  const lines = visibleDepthLines([behind, inFront], [{ x: 50, y: 50, z: 20, radius: 14 }])
  const [rear, front] = lines
  assert.equal(rear.spans.length, 2)
  assert.ok(rear.spans[0][1] < 0.5 && rear.spans[1][0] > 0.5)
  assert.deepEqual(front.spans, [[0, 1]])
  assert.equal(depthLineAt({ x: 50, y: 45 }, lines), null)
  assert.equal(depthLineAt({ x: 50, y: 55 }, lines), front)
  assert.equal(depthLineAt({ x: 75, y: 45 }, lines), rear)
})

test('an opaque node hides the rim of a rear stroke whose centerline clears the node', () => {
  const rear = { ...segment('rear', projectedPoint(0, 64.5, 40), projectedPoint(100, 64.5, 40)), width: 4 }
  const dot = { x: 50, y: 50, z: 20, radius: 14 }
  const [clipped] = visibleDepthLines([rear], [dot])
  assert.equal(clipped.spans.length, 2)
  assert.ok(clipped.spans[0][1] < 0.5 && clipped.spans[1][0] > 0.5)
  assert.equal(depthLineAt({ x: 50, y: 63.5 }, [clipped], 9, true), null)
  assert.equal(depthLineAt({ x: 75, y: 64.5 }, [clipped], 9, true), clipped)
})

test('picking prioritizes depth inside overlapping strokes and proximity beside them', () => {
  const near = { ...segment('near', projectedPoint(0, 0, 0), projectedPoint(100, 0, 0)), width: 4 }
  const far = { ...segment('far', projectedPoint(0, 3, 25), projectedPoint(100, 3, 25)), width: 4 }
  const lines = visibleDepthLines([far, near], [])
  assert.equal(depthLineAt({ x: 50, y: 1.75 }, lines, 9, true), lines[1])
  const beside = { x: 50, y: 7 }
  assert.equal(depthLineAt(beside, lines, 9, true), null)
  assert.equal(depthLineAt(beside, lines), lines[0])
})
