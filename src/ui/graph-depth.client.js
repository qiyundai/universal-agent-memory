const epsilon = 1e-6
const hitSlack = 1
const interpolate = (from, to, t) => from + (to - from) * t
const cross = (ax, ay, bx, by) => ax * by - ay * bx
const clamp = (value, low, high) => Math.max(low, Math.min(high, value))

function depthAt(from, to, t) {
  return interpolate(from.z * from.scale, to.z * to.scale, t) / interpolate(from.scale, to.scale, t)
}

export function depthPoint(from, to, t) {
  return {
    x: interpolate(from.x, to.x, t),
    y: interpolate(from.y, to.y, t),
    z: depthAt(from, to, t),
    scale: interpolate(from.scale, to.scale, t),
  }
}

function segment({ from, to }) {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const lengthSquared = dx * dx + dy * dy
  return {
    dx, dy, lengthSquared, length: Math.sqrt(lengthSquared),
    left: Math.min(from.x, to.x), right: Math.max(from.x, to.x),
    top: Math.min(from.y, to.y), bottom: Math.max(from.y, to.y),
  }
}

function nearerDiscCut(line, geometry, dot) {
  const { from, to } = line
  const { x, y, z } = dot
  const radius = dot.radius + line.width / 2
  if (z >= Math.max(from.z, to.z) || x + radius <= geometry.left || x - radius >= geometry.right ||
    y + radius <= geometry.top || y - radius >= geometry.bottom) return null

  const dx = x - from.x
  const dy = y - from.y
  const center = (geometry.dx * dx + geometry.dy * dy) / geometry.lengthSquared
  const perpendicular = cross(geometry.dx, geometry.dy, dx, dy)
  const inside = radius * radius - perpendicular * perpendicular / geometry.lengthSquared
  if (inside <= 0) return null

  const half = Math.sqrt(inside / geometry.lengthSquared)
  const start = Math.max(0, center - half)
  const end = Math.min(1, center + half)
  if (end - start <= epsilon) return null

  const fromDifference = (from.z - z) * from.scale
  const toDifference = (to.z - z) * to.scale
  const startBehind = interpolate(fromDifference, toDifference, start) > 0
  const endBehind = interpolate(fromDifference, toDifference, end) > 0
  if (startBehind && endBehind) return [start, end]
  if (!startBehind && !endBehind) return null

  const boundary = clamp(fromDifference / (fromDifference - toDifference), start, end)
  return startBehind ? [start, boundary] : [boundary, end]
}

function visibleSpans(cuts) {
  if (!cuts.length) return [[0, 1]]
  const spans = []
  let start = 0
  for (const [left, right] of cuts.sort((first, second) => first[0] - second[0])) {
    if (left - start > epsilon) spans.push([start, left])
    start = Math.max(start, right)
  }
  if (1 - start > epsilon) spans.push([start, 1])
  return spans
}

function containsT(spans, t) {
  for (const [start, end] of spans) {
    if (t < start) return false
    if (t <= end) return true
  }
  return false
}

function cutCrossing(first, second) {
  const a = first.geometry
  const b = second.geometry
  if (a.top > b.bottom || b.top > a.bottom ||
    (first.line.group !== undefined && first.line.group === second.line.group)) return

  const determinant = cross(a.dx, a.dy, b.dx, b.dy)
  const sine = Math.abs(determinant) / (a.length * b.length)
  if (sine <= epsilon) return
  const dx = second.line.from.x - first.line.from.x
  const dy = second.line.from.y - first.line.from.y
  const firstT = cross(dx, dy, b.dx, b.dy) / determinant
  if (firstT < 0 || firstT > 1) return
  const secondT = cross(dx, dy, a.dx, a.dy) / determinant
  if (secondT < 0 || secondT > 1 || !containsT(first.dotSpans, firstT) || !containsT(second.dotSpans, secondT)) return

  const firstDepth = depthAt(first.line.from, first.line.to, firstT)
  const secondDepth = depthAt(second.line.from, second.line.to, secondT)
  if (Math.abs(firstDepth - secondDepth) <= epsilon) return

  const rear = firstDepth > secondDepth ? first : second
  const rearT = rear === first ? firstT : secondT
  const halfGap = Math.min(12, ((first.line.width + second.line.width) / 2 + 1) / Math.max(.25, sine)) / rear.geometry.length
  rear.crossingCuts.push([Math.max(0, rearT - halfGap), Math.min(1, rearT + halfGap)])
}

export function visibleDepthLines(lines, dots) {
  const records = lines.map((line) => {
    const geometry = segment(line)
    if (geometry.lengthSquared <= epsilon) return { line, geometry, dotSpans: [], crossingCuts: [] }
    const dotCuts = []
    for (const dot of dots) {
      const cut = nearerDiscCut(line, geometry, dot)
      if (cut) dotCuts.push(cut)
    }
    return { line, geometry, dotCuts, dotSpans: visibleSpans(dotCuts), crossingCuts: [] }
  })

  const candidates = records.filter(({ line, dotSpans }) => line.crossing !== false && dotSpans.length)
    .sort((left, right) => left.geometry.left - right.geometry.left)
  for (let i = 0; i < candidates.length; i++) {
    const first = candidates[i]
    for (let j = i + 1; j < candidates.length && candidates[j].geometry.left <= first.geometry.right; j++) {
      cutCrossing(first, candidates[j])
    }
  }

  return records.map(({ line, dotCuts, dotSpans, crossingCuts }) => ({
    ...line, spans: crossingCuts.length ? visibleSpans([...dotCuts, ...crossingCuts]) : dotSpans,
  }))
}

function preferHit(hit, nearest) {
  if (!nearest) return true
  if (hit.onStroke !== nearest.onStroke) return hit.onStroke
  if (hit.onStroke && Math.abs(hit.depth - nearest.depth) > epsilon) return hit.depth < nearest.depth
  if (Math.abs(hit.distanceSquared - nearest.distanceSquared) > epsilon) return hit.distanceSquared < nearest.distanceSquared
  return hit.depth < nearest.depth
}

export function depthLineAt(point, lines, radius = 9, precise = false) {
  let nearest = null
  for (const line of lines) {
    if (!line.spans.length) continue
    const geometry = segment(line)
    const halfWidth = line.width / 2
    const limit = precise ? halfWidth + hitSlack : Math.max(halfWidth, radius)
    const clipped = line.spans.length !== 1 || line.spans[0][0] !== 0 || line.spans[0][1] !== 1
    if (point.x < geometry.left - limit || point.x > geometry.right + limit ||
      point.y < geometry.top - limit || point.y > geometry.bottom + limit) continue

    const dx = point.x - line.from.x
    const dy = point.y - line.from.y
    const projectedT = (dx * geometry.dx + dy * geometry.dy) / geometry.lengthSquared
    for (const [start, end] of line.spans) {
      const t = clamp(projectedT, start, end)
      const alongX = dx - geometry.dx * t
      const alongY = dy - geometry.dy * t
      const distanceSquared = alongX * alongX + alongY * alongY
      const pastCap = clipped ? Math.abs(t - projectedT) * geometry.length : 0
      if (distanceSquared > limit * limit || (precise && pastCap > hitSlack)) continue

      const hit = {
        line, distanceSquared, onStroke: pastCap <= epsilon && distanceSquared <= halfWidth * halfWidth,
        depth: depthAt(line.from, line.to, t),
      }
      if (preferHit(hit, nearest)) nearest = hit
    }
  }
  return nearest?.line ?? null
}
