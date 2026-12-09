import { depthLineAt, depthPoint, visibleDepthLines } from '/vault/graph-depth.js'

const goldenAngle = Math.PI * (3 - Math.sqrt(5))
const minZoom = .18
const maxZoom = 3.4
const panKeys = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', '+': 'zoom-in', '=': 'zoom-in', '-': 'zoom-out', Home: 'fit' }
const panOffsets = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] }
const ink = { line: '#a0acb3', arrow: '#647681', active: '#19756c', selected: '#15544f' }
const entranceDuration = 570
const signalDuration = 720
const dimensionDuration = 560
const cameraFields = ['x', 'y', 'z', 'zoom', 'yaw', 'pitch', 'perspective']
const flatCamera = { x: 0, y: 0, z: 0, zoom: 1, yaw: 0, pitch: 0, perspective: 0 }
const spatialCamera = { ...flatCamera, yaw: .36, pitch: -.27, perspective: 1 }

const distance = (first, second) => Math.hypot(first.x - second.x, first.y - second.y)
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const pairKey = (first, second) => first < second ? `${first}:${second}` : `${second}:${first}`
const easeOut = (progress) => 1 - (1 - progress) ** 3
const easeInOut = (progress) => progress * progress * (3 - 2 * progress)
const wrapAngle = (angle) => Math.atan2(Math.sin(angle), Math.cos(angle))
const pointAlong = (from, to, progress) => ({
  x: from.x + (to.x - from.x) * progress,
  y: from.y + (to.y - from.y) * progress,
})

function graphPairs(edges, nodeIds) {
  const pairs = new Map()
  const neighbors = new Map([...nodeIds].map((id) => [id, new Set()]))
  for (const edge of edges) {
    if (edge.source === edge.target || !neighbors.has(edge.source) || !neighbors.has(edge.target)) continue
    const key = pairKey(edge.source, edge.target)
    const pair = pairs.get(key)
    if (pair) {
      pair.count++
      if (edge.source !== pair.edge.source) pair.both = true
      continue
    }
    pairs.set(key, { key, edge, both: false, count: 1 })
    neighbors.get(edge.source).add(edge.target)
    neighbors.get(edge.target).add(edge.source)
  }
  return { pairs: [...pairs.values()], neighbors }
}

function connectedComponents(neighbors) {
  const pending = new Set(neighbors.keys())
  const components = []
  for (const id of pending) {
    const connected = [id]
    pending.delete(id)
    for (const member of connected) {
      for (const neighbor of neighbors.get(member)) {
        if (!pending.delete(neighbor)) continue
        connected.push(neighbor)
      }
    }
    components.push(connected)
  }
  return components.sort((first, second) => second.length - first.length)
}

function bounds(points) {
  const xs = points.map(({ x }) => x)
  const ys = points.map(({ y }) => y)
  const left = Math.min(...xs)
  const top = Math.min(...ys)
  return { left, top, width: Math.max(...xs) - left, height: Math.max(...ys) - top }
}

function noteDepth(id) {
  let hash = 2166136261
  for (let index = 0; index < id.length; index++) hash = Math.imul(hash ^ id.charCodeAt(index), 16777619)
  return ((hash >>> 0) / 4294967295 - .5) * 340
}

function cameraAxes({ yaw, pitch }) {
  return { cy: Math.cos(yaw), sy: Math.sin(yaw), cp: Math.cos(pitch), sp: Math.sin(pitch) }
}

function toCamera(point, pose, { cy, sy, cp, sp }) {
  const x = point.x - pose.x
  const y = point.y - pose.y
  const z = (point.z ?? 0) - pose.z
  const forward = sy * x + cy * z
  return { x: cy * x - sy * z, y: cp * y - sp * forward, z: sp * y + cp * forward }
}

function toWorld(point, pose, { cy, sy, cp, sp }) {
  const forward = cp * point.z - sp * point.y
  return {
    x: pose.x + cy * point.x + sy * forward,
    y: pose.y + cp * point.y + sp * point.z,
    z: pose.z + cy * forward - sy * point.x,
  }
}

function perspectiveScale(depth, perspective, distance) {
  return distance / Math.max(distance * .5, distance + depth * perspective)
}

function settleComponent(component, neighbors) {
  const ordered = [...component].sort((left, right) => neighbors.get(right).size - neighbors.get(left).size)
  const points = ordered.map((id, index) => ({
    id, x: Math.cos(index * goldenAngle) * Math.sqrt(index) * 74,
    y: Math.sin(index * goldenAngle) * Math.sqrt(index) * 66,
    vx: 0, vy: 0,
  }))
  const joins = points.flatMap((from, index) => points.slice(index + 1)
    .filter((to) => neighbors.get(from.id).has(to.id)).map((to) => [from, to]))
  for (let iteration = 0; iteration < 105; iteration++) {
    for (const [index, first] of points.entries()) {
      for (let next = index + 1; next < points.length; next++) {
        const second = points[next]
        const dx = second.x - first.x
        const dy = second.y - first.y
        const length = Math.max(1, Math.hypot(dx, dy))
        const repel = (18000 / (length * length) + Math.max(0, 90 - length) * .11) / length
        first.vx -= dx * repel
        first.vy -= dy * repel
        second.vx += dx * repel
        second.vy += dy * repel
      }
    }
    for (const [first, second] of joins) {
      const dx = second.x - first.x
      const dy = second.y - first.y
      const length = Math.max(1, Math.hypot(dx, dy))
      const pull = clamp((length - 145) * .024, -1.8, 6) / length
      first.vx += dx * pull
      first.vy += dy * pull
      second.vx -= dx * pull
      second.vy -= dy * pull
    }
    const speed = 1 - iteration / 143
    for (const point of points) {
      point.vx = (point.vx - point.x * .003) * .68
      point.vy = (point.vy - point.y * .003) * .68
      point.x += clamp(point.vx, -20, 20) * speed
      point.y += clamp(point.vy, -20, 20) * speed
    }
  }
  return points
}

function arrangeGraph(neighbors, aspect) {
  const groups = connectedComponents(neighbors).map((component) => {
    const points = settleComponent(component, neighbors)
    return { points, ...bounds(points) }
  })
  const area = groups.reduce((sum, { width, height }) => sum + (width + 170) * (height + 130), 0)
  const rowTarget = Math.sqrt(area * aspect)
  const placed = new Map()
  let x = 0
  let y = 0
  let rowHeight = 0
  for (const group of groups) {
    if (x && x + group.width > rowTarget) {
      x = 0
      y += rowHeight + 130
      rowHeight = 0
    }
    for (const point of group.points) {
      placed.set(point.id, { x: point.x - group.left + x, y: point.y - group.top + y, z: noteDepth(point.id) })
    }
    x += group.width + 170
    rowHeight = Math.max(rowHeight, group.height)
  }
  return placed
}

function extendLayout(positions, neighbors, aspect) {
  const fresh = arrangeGraph(neighbors, aspect)
  const next = new Map([...positions].filter(([id]) => neighbors.has(id)))
  for (const [id, point] of fresh) {
    if (next.has(id)) continue
    const existing = [...neighbors.get(id)].map((neighbor) => next.get(neighbor)).find(Boolean)
    if (!next.size) {
      next.set(id, point)
      continue
    }
    const anchor = existing ?? { x: Math.max(...[...next.values()].map((item) => item.x)) + 145, y: point.y }
    for (let attempt = 0; ; attempt++) {
      const angle = attempt * goldenAngle + point.x * .011 + point.y * .009
      const offset = existing ? 130 + Math.floor(attempt / 12) * 45 : Math.floor(attempt / 9) * 70
      const candidate = { x: anchor.x + Math.cos(angle) * offset, y: anchor.y + Math.sin(angle) * offset, z: point.z }
      if ([...next.values()].every((other) => distance(candidate, other) > 75)) {
        next.set(id, candidate)
        break
      }
    }
  }
  return next
}

function arrowWings(from, to, size) {
  const direction = Math.atan2(to.y - from.y, to.x - from.x)
  return [-.58, .58].map((offset) => ({
    ...to,
    x: to.x - Math.cos(direction + offset) * size,
    y: to.y - Math.sin(direction + offset) * size,
  }))
}

function arrow(context, from, to, color, size) {
  const [left, right] = arrowWings(from, to, size)
  context.beginPath()
  context.moveTo(left.x, left.y)
  context.lineTo(to.x, to.y)
  context.lineTo(right.x, right.y)
  context.strokeStyle = color
  context.stroke()
}

function lineBetween(first, second) {
  const length = distance(first, second)
  if (length < first.radius + second.radius + 12) return null
  return {
    from: depthPoint(first, second, (first.radius + 3) / length),
    to: depthPoint(first, second, 1 - (second.radius + 3) / length),
  }
}

function lineProgress(point, from, to) {
  const dx = to.x - from.x
  const dy = to.y - from.y
  return clamp(((point.x - from.x) * dx + (point.y - from.y) * dy) / (dx * dx + dy * dy), 0, 1)
}

function edgeWidth(pair, active) {
  return (active ? 1.7 : 1.05) + Math.min(1.8, Math.sqrt(pair.count - 1) * .63)
}

function midpoint(first, second) {
  return { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 }
}

function setPixel(element, name, number) {
  const value = `${number.toFixed(1)}px`
  if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value)
}

function setNodeScale(element, scale) {
  const value = scale === 1 ? '' : scale.toFixed(3)
  if (element.style.getPropertyValue('--node-scale') !== value) element.style.setProperty('--node-scale', value)
}

function noteRadius({ connectionCount, bodyLength = 0 }, visibleDegree, zoom) {
  const degree = connectionCount ?? visibleDegree
  const radius = 4.1 + Math.sqrt(degree) * 2.45 + Math.log1p(bodyLength / 220) * 1.45
  return clamp(clamp(radius, 4.1, 16) * Math.sqrt(zoom), 3.5, 19)
}

function labelMetrics(element) {
  const label = element.querySelector('.graph-node-label')
  const dot = element.querySelector('.graph-node-dot')
  const anchor = label?.offsetParent
  if (!anchor || !dot) return null
  return { label, width: label.offsetWidth, height: label.offsetHeight,
    gap: Math.max(4, label.offsetTop - (anchor.offsetHeight + dot.offsetHeight) / 2) }
}

function boxesOverlap(first, second) {
  return first.left < second.right + 4 && first.right > second.left - 4 && first.top < second.bottom + 4 && first.bottom > second.top - 4
}

function boxCoversDot(box, point) {
  const nearest = { x: clamp(point.x, box.left, box.right), y: clamp(point.y, box.top, box.bottom) }
  return distance(nearest, point) < point.radius + 3
}

function labelPlacement(point, metrics, occupied, dots, width, height, important) {
  const { width: labelWidth, height: labelHeight, gap } = metrics
  const below = point.radius + gap
  const left = point.x - labelWidth / 2
  const top = point.y + below
  const side = labelWidth / 2 + below
  const rise = -labelHeight / 2 - below
  const options = important
    ? [[0, 0], [0, rise * 2], [side, rise], [-side, rise], [side, 0], [-side, 0], [side, rise * 2], [-side, rise * 2]]
    : [[0, 0]]
  for (const [dx, dy] of options) {
    const x = important ? clamp(dx, 3 - left, width - 3 - left - labelWidth) : dx
    const box = { left: left + x, top: top + dy, right: left + x + labelWidth, bottom: top + dy + labelHeight }
    if (box.left < 2 || box.right > width - 2 || box.top < 2 || box.bottom > height - 2) continue
    if (occupied.some((other) => boxesOverlap(box, other))) continue
    if (dots.some((dot) => dot !== point && boxCoversDot(box, dot))) continue
    return { box, x, y: dy }
  }
  return null
}

export function createGraphLayout(viewport, { onEdge, onEdgeHover } = {}) {
  const canvas = viewport?.querySelector('canvas[data-graph-canvas]')
  const context = canvas?.getContext('2d')
  if (!context) return null

  const listeners = new AbortController()
  const { signal } = listeners
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  const pointers = new Map()
  const savedPositions = new Map()
  const camera = { ...flatCamera }
  const rememberedCameras = new Map()
  let dimension = '2d'
  let positions = new Map()
  let nodes = new Map()
  let metrics = new Map()
  let neighbors = new Map()
  let pairs = []
  let drawnLines = []
  let drawnDots = []
  let depthPalette
  let selected = null
  let selectedEdge = null
  let hoveredNode = null
  let focusedNode = null
  let hoveredEdge = null
  let gesture = null
  let suppressClick = false
  let width = Math.max(1, viewport.clientWidth)
  let height = Math.max(1, viewport.clientHeight)
  let frame = 0
  let motion = null
  let entrance = null
  let signalStart = null
  let worldBounds = null

  function requestDraw() {
    if (!frame) frame = requestAnimationFrame(draw)
  }

  function focalDistance() {
    return Math.max(600, Math.min(width, height) * 1.65, (worldBounds?.width ?? 0) * .58, (worldBounds?.height ?? 0) * .58)
  }

  function project(world, axes = cameraAxes(camera), focal = focalDistance()) {
    const point = toCamera(world, camera, axes)
    const scale = perspectiveScale(point.z, camera.perspective, focal)
    return { x: point.x * camera.zoom * scale + width / 2, y: point.y * camera.zoom * scale + height / 2, z: point.z, scale }
  }

  function worldAt(point, depth = 0) {
    const scale = camera.zoom * perspectiveScale(depth, camera.perspective, focalDistance())
    return toWorld({ x: (point.x - width / 2) / scale, y: (point.y - height / 2) / scale, z: depth }, camera, cameraAxes(camera))
  }

  function finishCameraMotion() {
    if (!motion) return
    Object.assign(camera, motion.to)
    camera.yaw = wrapAngle(camera.yaw)
    motion = null
    viewport.removeAttribute('data-graph-morphing')
  }

  function settleDimension() {
    if (motion?.dimensional) finishCameraMotion()
  }

  function focusCamera(target, animate = true, dimensional = false) {
    if (!dimensional) settleDimension()
    if (!animate || reducedMotion.matches) {
      motion = null
      Object.assign(camera, target)
      camera.yaw = wrapAngle(camera.yaw)
    } else {
      const to = { ...camera, ...target }
      to.yaw = camera.yaw + wrapAngle(to.yaw - camera.yaw)
      motion = { from: { ...camera }, to, start: performance.now(), dimensional }
    }
    viewport.toggleAttribute('data-graph-morphing', Boolean(motion?.dimensional))
    requestDraw()
  }

  function fittedCamera(pose) {
    const area = worldBounds
    if (!area) return { ...pose, x: 0, y: 0, z: 0, zoom: 1 }
    const center = { ...pose, x: area.left + area.width / 2, y: area.top + area.height / 2, z: 0 }
    const horizontal = Math.max(1, width - Math.min(160, width * .32))
    const vertical = Math.max(1, height - Math.min(116, height * .32))
    let projectedWidth = area.width
    let projectedHeight = area.height
    if (pose.perspective) {
      const axes = cameraAxes(center)
      const focal = focalDistance()
      projectedWidth = 0
      projectedHeight = 0
      for (const world of positions.values()) {
        const point = toCamera(world, center, axes)
        const scale = perspectiveScale(point.z, pose.perspective, focal)
        projectedWidth = Math.max(projectedWidth, 2 * Math.abs(point.x) * scale)
        projectedHeight = Math.max(projectedHeight, 2 * Math.abs(point.y) * scale)
      }
    }
    return { ...center, zoom: clamp(Math.min(horizontal / Math.max(1, projectedWidth), vertical / Math.max(1, projectedHeight)), minZoom, 1.1) }
  }

  function fitGraph(animate = true) {
    focusCamera(fittedCamera(motion?.to ?? camera), animate)
  }

  function setDimension(next) {
    if ((next !== '2d' && next !== '3d') || next === dimension) return
    rememberedCameras.set(dimension, { ...(motion?.to ?? camera) })
    dimension = next
    const target = rememberedCameras.get(next) ?? fittedCamera(next === '3d' ? spatialCamera : flatCamera)
    focusCamera(target, true, true)
  }

  function resize() {
    const previousWidth = width
    const previousHeight = height
    width = Math.max(1, viewport.clientWidth)
    height = Math.max(1, viewport.clientHeight)
    const ratio = Math.min(devicePixelRatio || 1, 2)
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
    context.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0)
    measureLabels()
    if (previousWidth <= 1 || previousHeight <= 1) fitGraph(false)
    requestDraw()
  }

  function measureLabels() {
    metrics = new Map([...nodes].map(([id, { element }]) => [id, labelMetrics(element)]))
  }

  function arrangeLabels(projected, relatedNotes) {
    const ordered = [...projected].map(([id, point]) => ({ id, point,
      priority: id === hoveredNode || id === focusedNode ? 3 : id === selected ? 2 : relatedNotes?.has(id) ? 1 : 0,
      degree: nodes.get(id).connectionCount ?? neighbors.get(id).size,
    })).sort((left, right) => right.priority - left.priority || right.degree - left.degree)
    const dots = [...projected.values()]
    const occupied = []
    for (const { id, point, priority } of ordered) {
      const item = metrics.get(id)
      if (!item) continue
      const placement = labelPlacement(point, item, occupied, dots, width, height, priority >= 2)
      nodes.get(id).element.toggleAttribute('data-node-condensed', !placement)
      if (!placement) continue
      occupied.push(placement.box)
      const translate = placement.x || placement.y ? `calc(-50% ${placement.x < 0 ? '-' : '+'} ${Math.abs(placement.x).toFixed(1)}px) ${placement.y.toFixed(1)}px` : ''
      if (item.translate !== translate) {
        item.label.style.translate = translate
        item.translate = translate
      }
    }
  }

  function draw(now) {
    frame = 0
    if (motion) {
      const spent = clamp((now - motion.start) / (motion.dimensional ? dimensionDuration : 220), 0, 1)
      const progress = motion.dimensional ? easeInOut(spent) : easeOut(spent)
      for (const key of cameraFields) camera[key] = motion.from[key] + (motion.to[key] - motion.from[key]) * progress
      if (spent === 1) finishCameraMotion()
    }
    if (entrance && now - entrance.started >= entranceDuration) entrance = null
    if (signalStart !== null && now - signalStart >= signalDuration) signalStart = null
    context.clearRect(0, 0, width, height)
    const spatial = camera.perspective > 0
    viewport.toggleAttribute('data-graph-depth-scene', spatial)
    const inspectedPair = hoveredEdge ?? selectedEdge
    const activeNote = hoveredNode ?? focusedNode ?? selected
    const connected = neighbors.get(activeNote)
    const pairEnds = inspectedPair ? new Set([inspectedPair.edge.source, inspectedPair.edge.target]) : null
    const projected = new Map()
    const axes = cameraAxes(camera)
    const focal = focalDistance()
    for (const [id, entry] of nodes) {
      const { element } = entry
      const position = project(positions.get(id), axes, focal)
      const radius = noteRadius(entry, neighbors.get(id).size, camera.zoom * position.scale ** 2)
      const related = pairEnds ? pairEnds.has(id) : connected?.has(id)
      const delay = entrance?.delays.get(id)
      const revealed = delay === undefined ? 1 : easeOut(clamp((now - entrance.started - delay) / 290, 0, 1))
      const dragScale = !reducedMotion.matches && gesture?.moved && gesture.node === id ? 1.12 : 1
      const visualScale = (.38 + .62 * revealed) * dragScale
      const isSelected = id === selected
      const muted = Boolean((pairEnds || activeNote) && !related && id !== activeNote && !isSelected)
      projected.set(id, { ...position, radius, visualScale, related, selected: isSelected, muted })
      setPixel(element, '--node-x', position.x)
      setPixel(element, '--node-y', position.y)
      setPixel(element, '--node-size', radius * 2)
      setNodeScale(element, visualScale)
      element.toggleAttribute('data-node-selected', isSelected)
      element.toggleAttribute('data-node-related', Boolean(related))
      element.toggleAttribute('data-node-muted', muted)
    }
    const orderedNodes = orderNodesByDepth(projected, spatial)
    arrangeLabels(projected, pairEnds ?? connected)
    const signalProgress = signalStart === null ? null : clamp((now - signalStart) / signalDuration, 0, 1)
    const selectedPoint = projected.get(selected)
    if (selectedPoint && signalProgress !== null && !selectedEdge) drawSelectionRing(selectedPoint, signalProgress)
    drawnDots = spatial ? drawDepthDots(orderedNodes) : []
    const edgePoints = spatial ? new Map(drawnDots.map((point) => [point.id, point])) : projected
    const lines = []
    const emphasized = []
    for (const pair of pairs) {
      const geometry = lineBetween(edgePoints.get(pair.edge.source), edgePoints.get(pair.edge.target))
      if (!geometry) continue
      const active = inspectedPair ? pair.key === inspectedPair.key : [pair.edge.source, pair.edge.target].includes(activeNote)
      const delay = entrance ? Math.max(entrance.delays.get(pair.edge.source) ?? -1, entrance.delays.get(pair.edge.target) ?? -1) : -1
      const reveal = delay < 0 ? 1 : easeOut(clamp((now - entrance.started - delay * .65 - 65) / 360, 0, 1))
      const line = { ...geometry, pair, group: pair.key, width: edgeWidth(pair, active), active, reveal }
      lines.push(line)
      if (active) emphasized.push(line)
      else if (!spatial) drawLine(line, Boolean(inspectedPair || activeNote))
    }
    if (spatial) {
      drawnLines = drawDepthEdges(lines, Boolean(inspectedPair || activeNote), signalProgress)
    } else {
      for (const line of emphasized) {
        drawLine(line, false)
        if (signalProgress !== null && isSelectedLine(line)) {
          drawSignal(line.from, line.to, signalProgress, line.reveal)
          if (line.pair.both) drawSignal(line.to, line.from, signalProgress, line.reveal)
        }
      }
      drawnLines = lines
    }
    if (motion || entrance || signalStart !== null) requestDraw()
  }

  function orderNodesByDepth(projected, spatial) {
    if (!spatial) {
      for (const { element } of nodes.values()) {
        if (element.style.getPropertyValue('--node-depth-order')) element.style.removeProperty('--node-depth-order')
      }
      return []
    }
    const backToFront = [...projected].sort((left, right) => right[1].z - left[1].z)
    for (const [index, [id]] of backToFront.entries()) {
      const { style } = nodes.get(id).element
      const order = String(index + 1)
      if (style.getPropertyValue('--node-depth-order') !== order) style.setProperty('--node-depth-order', order)
    }
    return backToFront
  }

  function drawDepthDots(orderedNodes) {
    if (!depthPalette) {
      const style = getComputedStyle(viewport)
      depthPalette = {
        paper: style.getPropertyValue('--graph-paper').trim() || '#f7f8f5',
        dot: style.getPropertyValue('--graph-dot').trim() || '#647681',
        decision: style.getPropertyValue('--graph-decision').trim() || '#9a572b',
        accent: style.getPropertyValue('--graph-accent').trim() || ink.active,
      }
    }
    return orderedNodes.map(([id, point]) => {
      const { element } = nodes.get(id)
      const emphasized = id === hoveredNode || id === focusedNode
      const hoverScale = !reducedMotion.matches && !gesture?.moved && emphasized ? 1.08 : 1
      const radius = point.radius * point.visualScale * hoverScale
      const color = point.selected || point.related ? depthPalette.accent
        : element.dataset.noteType === 'decision' ? depthPalette.decision : depthPalette.dot
      if (point.selected) drawDisc(point, radius + 4, depthPalette.accent)
      drawDisc(point, radius + (point.selected ? 3 : 2), depthPalette.paper)
      context.globalAlpha = point.muted ? .5 : 1
      drawDisc(point, radius, color)
      context.globalAlpha = 1
      return { ...point, id, radius: radius + (point.selected ? 4 : 2) }
    })
  }

  function drawDisc(point, radius, fill) {
    context.beginPath()
    context.arc(point.x, point.y, radius, 0, 2 * Math.PI)
    context.fillStyle = fill
    context.fill()
  }

  function isSelectedLine({ pair }) {
    return selectedEdge ? selectedEdge.key === pair.key : pair.edge.source === selected || pair.edge.target === selected
  }

  function drawDepthEdges(lines, muted, signalProgress) {
    const strokes = []
    for (const line of lines) {
      if (line.reveal === 0) continue
      const { from, to, active, pair, reveal } = line
      const alpha = (!active && muted ? .55 : 1) * (.35 + .65 * reveal)
      strokes.push({
        ...line,
        to: depthPoint(from, to, reveal),
        color: active ? ink.active : ink.line,
        alpha,
      })
      const arrowAlpha = alpha * clamp((reveal - .76) / .24, 0, 1)
      if (arrowAlpha > 0) {
        const addArrow = (start, tip, endpoint) => {
          for (const wing of arrowWings(start, tip, active ? 7 : 5.5)) {
            strokes.push({
              ...line, from: wing, to: tip, color: active ? ink.selected : ink.arrow, alpha: arrowAlpha, crossing: false, endpoint,
            })
          }
        }
        addArrow(from, to, 1)
        if (pair.both) addArrow(to, from, 0)
      }
    }
    const clipped = visibleDepthLines(strokes, drawnDots)
    const shafts = new Map(clipped.filter((line) => line.crossing !== false).map((line) => [line.group, line.spans]))
    const visible = clipped.filter(({ group, endpoint }) => endpoint === undefined ||
      shafts.get(group).some(([start, end]) => endpoint >= start && endpoint <= end))
    const backToFront = visible.map((line) => ({ line, z: depthPoint(line.from, line.to, .5).z }))
      .sort((first, second) => second.z - first.z)
    context.lineJoin = 'round'
    for (const { line } of backToFront) {
      drawDepthStroke(line)
      if (line.crossing !== false && line.active && signalProgress !== null && isSelectedLine(line)) {
        drawDepthSignal(line, signalProgress)
      }
    }
    context.globalAlpha = 1
    return visible
  }

  function drawDepthStroke({ from, to, spans, color, width, alpha }, min = 0, max = 1) {
    if (!spans.length) return
    context.globalAlpha = alpha
    context.strokeStyle = color
    context.lineWidth = width
    context.lineCap = min === 0 && max === 1 && spans.length === 1 && spans[0][0] === 0 && spans[0][1] === 1 ? 'round' : 'butt'
    context.beginPath()
    for (const [start, end] of spans) {
      if (end <= min || start >= max) continue
      const first = pointAlong(from, to, Math.max(start, min))
      const last = pointAlong(from, to, Math.min(end, max))
      context.moveTo(first.x, first.y)
      context.lineTo(last.x, last.y)
    }
    context.stroke()
  }

  function drawDepthSignal(line, progress) {
    const streak = { ...line, width: 3, color: ink.selected, alpha: .96 * Math.sin(progress * Math.PI) }
    const tail = Math.max(0, progress - .17)
    drawDepthStroke(streak, tail / line.reveal, progress / line.reveal)
    if (line.pair.both) drawDepthStroke(streak, (1 - progress) / line.reveal, (1 - tail) / line.reveal)
  }

  function drawLine({ from, to, pair, width, active, reveal }, muted) {
    if (reveal === 0) return
    const alpha = (muted ? .55 : 1) * (0.35 + .65 * reveal)
    context.globalAlpha = alpha
    context.lineCap = 'round'
    context.lineJoin = 'round'
    context.lineWidth = width
    context.strokeStyle = active ? ink.active : ink.line
    context.beginPath()
    context.moveTo(from.x, from.y)
    const end = pointAlong(from, to, reveal)
    context.lineTo(end.x, end.y)
    context.stroke()
    context.globalAlpha = alpha * clamp((reveal - .76) / .24, 0, 1)
    const tip = active ? ink.selected : ink.arrow
    arrow(context, from, to, tip, active ? 7 : 5.5)
    if (pair.both) arrow(context, to, from, tip, active ? 7 : 5.5)
    context.globalAlpha = 1
  }

  function drawSelectionRing(point, progress) {
    context.globalAlpha = .42 * (1 - progress)
    context.strokeStyle = ink.active
    context.lineWidth = 1.25
    context.beginPath()
    context.arc(point.x, point.y, point.radius + 4 + 13 * easeOut(progress), 0, 2 * Math.PI)
    context.stroke()
    context.globalAlpha = 1
  }

  function drawSignal(from, to, progress, reveal) {
    if (progress === 0 || progress > reveal) return
    const tail = pointAlong(from, to, Math.max(0, progress - .17))
    const head = pointAlong(from, to, progress)
    context.globalAlpha = .96 * Math.sin(progress * Math.PI)
    context.strokeStyle = ink.selected
    context.lineWidth = 3
    context.beginPath()
    context.moveTo(tail.x, tail.y)
    context.lineTo(head.x, head.y)
    context.stroke()
    context.globalAlpha = 1
  }

  function screenPoint(event) {
    const rect = viewport.getBoundingClientRect()
    return { x: event.clientX - rect.left - viewport.clientLeft, y: event.clientY - rect.top - viewport.clientTop }
  }

  function translateInView(point, deltaX, deltaY, depth = 0) {
    const scale = camera.zoom * perspectiveScale(depth, camera.perspective, focalDistance())
    const offset = { x: deltaX / scale, y: deltaY / scale, z: 0 }
    Object.assign(point, toWorld(offset, point, cameraAxes(camera)))
  }

  function pan(deltaX, deltaY) {
    settleDimension()
    motion = null
    translateInView(camera, -deltaX, -deltaY)
    requestDraw()
  }

  function zoomAt(factor, point = { x: width / 2, y: height / 2 }) {
    settleDimension()
    motion = null
    const anchor = worldAt(point)
    camera.zoom = clamp(camera.zoom * factor, minZoom, maxZoom)
    const after = worldAt(point)
    for (const key of ['x', 'y', 'z']) camera[key] += anchor[key] - after[key]
    requestDraw()
  }

  function orbit(deltaX, deltaY, animate = false) {
    settleDimension()
    const current = motion?.to ?? camera
    focusCamera({
      yaw: current.yaw - deltaX * .008,
      pitch: clamp(current.pitch + deltaY * .008, -1.25, 1.25),
    }, animate)
  }

  function focusPoint(point, zoom) {
    focusCamera({ x: point.x, y: point.y, z: dimension === '3d' ? point.z : 0, zoom })
  }

  function edgeAt(point, radius = 9) {
    let closest = null
    let nearest = radius
    for (const line of drawnLines) {
      const proximity = distance(point, pointAlong(line.from, line.to, lineProgress(point, line.from, line.to)))
      if (proximity > nearest) continue
      nearest = proximity
      closest = line.pair
    }
    return closest
  }

  function pointerTarget(target, point, radius) {
    const node = targetNode(target)
    if (!viewport.hasAttribute('data-graph-depth-scene')) return { node, edge: target === canvas ? edgeAt(point, radius) : null }
    if (target instanceof Element && target.closest('.graph-node-label')) return { node, edge: null }
    const dot = drawnDots.findLast((item) => distance(point, item) <= item.radius)
    const stroke = depthLineAt(point, drawnLines, radius, Boolean(dot || node))
    if (stroke && (!dot || depthPoint(stroke.from, stroke.to, lineProgress(point, stroke.from, stroke.to)).z < dot.z)) {
      return { node: null, edge: stroke.pair }
    }
    return { node: dot?.id ?? node, edge: null }
  }

  function setHover(node, edge) {
    if (node === hoveredNode && edge === hoveredEdge) return
    if (edge !== hoveredEdge) onEdgeHover?.(edge?.edge ?? null)
    hoveredNode = node
    hoveredEdge = edge
    canvas.style.cursor = edge ? 'pointer' : ''
    viewport.toggleAttribute('data-graph-edge-hover', Boolean(edge))
    requestDraw()
  }

  function targetNode(target) {
    return target instanceof Element ? target.closest('[data-graph-node]')?.dataset.graphNode ?? null : null
  }

  function setDragging(active) {
    viewport.toggleAttribute('data-graph-dragging', active)
    requestDraw()
  }

  viewport.addEventListener('pointerdown', (event) => {
    const nativeNode = targetNode(event.target)
    if (event.button !== 0 || (!nativeNode && event.target !== canvas) || pointers.size >= 2) return
    suppressClick = false
    if (nativeNode && (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)) return
    if (!motion?.dimensional) motion = null
    const point = screenPoint(event)
    pointers.set(event.pointerId, point)
    if (pointers.size === 1) {
      const { node } = pointerTarget(event.target, point, event.pointerType === 'touch' ? 15 : 9)
      gesture = { node, nativeNode, origin: point, last: point, moved: false }
      event.target.setPointerCapture(event.pointerId)
      return
    }
    const [first, second] = pointers.values()
    gesture = { center: midpoint(first, second), span: distance(first, second), moved: true }
    event.target.setPointerCapture(event.pointerId)
    setHover(null, null)
    setDragging(true)
  }, { signal })

  viewport.addEventListener('pointermove', (event) => {
    const point = screenPoint(event)
    if (!pointers.has(event.pointerId)) {
      if (event.pointerType === 'mouse') {
        const { node, edge } = pointerTarget(event.target, point, 9)
        setHover(node, edge)
      }
      return
    }
    pointers.set(event.pointerId, point)
    if (pointers.size === 2) {
      const [first, second] = pointers.values()
      const center = midpoint(first, second)
      const span = Math.max(1, distance(first, second))
      zoomAt(span / Math.max(1, gesture.span), gesture.center)
      pan(center.x - gesture.center.x, center.y - gesture.center.y)
      gesture.center = center
      gesture.span = span
      return
    }
    if (!gesture.moved && distance(point, gesture.origin) < 5) return
    if (!gesture.moved) {
      setHover(gesture.node, null)
      setDragging(true)
    }
    gesture.moved = true
    const dx = point.x - gesture.last.x
    const dy = point.y - gesture.last.y
    const node = positions.get(gesture.node)
    if (node) {
      settleDimension()
      const depth = project(node).z
      translateInView(node, dx, dy, depth)
      worldBounds = bounds([...positions.values()])
      requestDraw()
    } else if (dimension === '3d' && !event.shiftKey && !gesture.panning) {
      orbit(dx, dy)
    } else {
      pan(dx, dy)
    }
    gesture.last = point
  }, { signal })

  function finishPointer(event) {
    if (!pointers.delete(event.pointerId)) return
    const retargeted = gesture.nativeNode !== gesture.node
    suppressClick = gesture.moved || retargeted
    if (!gesture.moved && event.type === 'pointerup') {
      if (!gesture.node) {
        const { edge } = pointerTarget(event.target, screenPoint(event), event.pointerType === 'touch' ? 15 : 9)
        if (edge) onEdge?.(edge.edge)
      } else if (retargeted) {
        nodes.get(gesture.node)?.element.querySelector('a[data-graph-travel]')?.click()
      }
    }
    if (pointers.size) {
      const [point] = pointers.values()
      gesture = { node: null, origin: point, last: point, moved: true, panning: true }
    } else {
      gesture = null
      setDragging(false)
    }
  }

  viewport.addEventListener('pointerup', finishPointer, { signal })
  viewport.addEventListener('pointercancel', finishPointer, { signal })
  viewport.addEventListener('lostpointercapture', finishPointer, { signal })
  viewport.addEventListener('pointerleave', () => {
    if (!gesture) setHover(null, null)
  }, { signal })

  viewport.addEventListener('dragstart', (event) => {
    if (targetNode(event.target)) event.preventDefault()
  }, { signal })

  viewport.addEventListener('click', (event) => {
    if (!suppressClick || !event.detail) return
    suppressClick = false
    event.preventDefault()
    event.stopImmediatePropagation()
  }, { capture: true, signal })

  viewport.addEventListener('wheel', (event) => {
    if (event.target !== canvas && !targetNode(event.target)) return
    event.preventDefault()
    const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1
    zoomAt(Math.exp(clamp(-event.deltaY * multiplier * .002, -.7, .7)), screenPoint(event))
  }, { passive: false, signal })

  viewport.addEventListener('focusin', (event) => {
    focusedNode = targetNode(event.target)
    const point = positions.get(focusedNode)
    if (point) {
      const projected = project(point)
      if (projected.x < 24 || projected.x > width - 24 || projected.y < 24 || projected.y > height - 26) focusPoint(point, camera.zoom)
    }
    requestDraw()
  }, { signal })

  viewport.addEventListener('focusout', () => {
    focusedNode = null
    requestDraw()
  }, { signal })

  function control(action) {
    const offset = panOffsets[action]
    if (offset) {
      settleDimension()
      const current = motion?.to ?? camera
      const step = 62 / current.zoom
      focusCamera(toWorld({ x: offset[0] * step, y: offset[1] * step, z: 0 }, current, cameraAxes(current)))
    } else if (action === 'zoom-in' || action === 'zoom-out') {
      focusCamera({ zoom: clamp((motion?.to.zoom ?? camera.zoom) * (action === 'zoom-in' ? 1.23 : 1 / 1.23), minZoom, maxZoom) })
    } else if (action === 'fit' || action === 'reset') {
      fitGraph()
    }
  }

  viewport.addEventListener('keydown', (event) => {
    if (event.target !== viewport || !panKeys[event.key] || event.ctrlKey || event.metaKey || event.altKey) return
    event.preventDefault()
    const action = panKeys[event.key]
    const offset = panOffsets[action]
    if (dimension === '3d' && offset && !event.shiftKey) orbit(offset[0] * 25, offset[1] * 25, true)
    else control(action)
  }, { signal })

  reducedMotion.addEventListener('change', () => {
    if (!reducedMotion.matches) return
    finishCameraMotion()
    entrance = null
    signalStart = null
    requestDraw()
  }, { signal })

  const observer = new ResizeObserver(resize)
  observer.observe(viewport)
  resize()
  document.fonts?.ready.then(() => {
    if (signal.aborted) return
    measureLabels()
    requestDraw()
  })

  return {
    setData(entries, edges, { selected: selectedId = null, fit = false } = {}) {
      if (width !== viewport.clientWidth || height !== viewport.clientHeight) resize()
      const hadPositions = positions.size > 0
      const entering = fit ? entries : entries.filter(({ id }) => !nodes.has(id))
      if (entering.length && !reducedMotion.matches) {
        entrance = { started: performance.now(), delays: new Map(entering.map(({ id }, index) => [id, Math.min(index * 14, 185)])) }
      }
      if (selectedId !== selected) signalStart = selectedId && !reducedMotion.matches ? performance.now() : null
      nodes = new Map(entries.map((entry) => [entry.id, entry]))
      measureLabels()
      selected = selectedId
      hoveredNode = null
      hoveredEdge = null
      viewport.removeAttribute('data-graph-edge-hover')
      focusedNode = targetNode(document.activeElement)
      const graph = graphPairs(edges, nodes.keys())
      pairs = graph.pairs
      neighbors = graph.neighbors
      selectedEdge = pairs.find((pair) => pair.key === selectedEdge?.key) ?? null
      const aspect = clamp(width / height, .8, 2)
      const known = new Map([...nodes.keys()].filter((id) => savedPositions.has(id)).map((id) => [id, savedPositions.get(id)]))
      if (!known.size) positions = arrangeGraph(neighbors, aspect)
      else positions = known.size === nodes.size ? known : extendLayout(known, neighbors, aspect)
      worldBounds = positions.size ? bounds([...positions.values()]) : null
      for (const [id, point] of positions) {
        savedPositions.delete(id)
        savedPositions.set(id, point)
      }
      while (savedPositions.size > 256) savedPositions.delete(savedPositions.keys().next().value)
      if (!hadPositions || fit) {
        for (const [mode, pose] of rememberedCameras) rememberedCameras.set(mode, fittedCamera(pose))
        fitGraph(false)
      } else requestDraw()
    },
    focus(id) {
      const point = positions.get(id)
      if (point) focusPoint(point, Math.max(motion?.to.zoom ?? camera.zoom, .82))
    },
    selectEdge(edge) {
      const pair = edge ? pairs.find((item) => item.key === pairKey(edge.source, edge.target)) ?? null : null
      if (pair !== selectedEdge) signalStart = pair && !reducedMotion.matches ? performance.now() : null
      selectedEdge = pair
      requestDraw()
    },
    setDimension,
    control,
    destroy() {
      listeners.abort()
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
    },
  }
}
