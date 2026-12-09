import { createGraphLayout } from '/vault/graph-layout.js?v=7'

const rootSelector = '[data-graph-map]'
const travelSelector = 'a[data-graph-travel], a[data-graph-overview]'
const refreshedSections = ['[data-graph-navigation]', '[data-graph-meta]', '[data-graph-inspector]', '[data-graph-link-browser]']

function readView(root) {
  const data = root.querySelector('[data-graph-topology]')
  const list = root.querySelector('[data-graph-nodes]')
  const { nodes, edges } = JSON.parse(data.dataset.graphTopology)
  const elements = new Map(Array.from(list.querySelectorAll('[data-graph-node]'), (element) => [element.dataset.graphNode, element]))
  return {
    data,
    list,
    selected: root.dataset.graphSelected ?? '',
    meta: root.querySelector('[data-graph-meta]')?.textContent,
    nodes: nodes.filter(({ id }) => elements.has(id)).map((node) => ({ ...node, element: elements.get(node.id) })),
    edges,
  }
}

function matchPair(edge, { source, target }) {
  return (edge.source === source && edge.target === target) || (edge.source === target && edge.target === source)
}

function createElement(tag, content = '', className = '') {
  const element = document.createElement(tag)
  element.textContent = content
  if (className) element.className = className
  return element
}

function noteLink(node) {
  const link = node.element.querySelector(travelSelector)
  const anchor = createElement('a', node.title)
  anchor.href = link.href
  anchor.dataset.graphTravel = ''
  return anchor
}

function edgeInspector(view, edge) {
  const nodes = new Map(view.nodes.map((node) => [node.id, node]))
  const connections = view.edges.filter((item) => matchPair(item, edge))
  const source = nodes.get(edge.source)
  const target = nodes.get(edge.target)
  const heading = createElement('h2', 'Connection')
  heading.id = 'graph-edge-title'
  heading.tabIndex = -1
  const close = createElement('button', 'Close connection', 'button graph-action')
  close.type = 'button'
  close.dataset.graphEdgeClose = ''
  const header = createElement('header', '', 'graph-inspector-header')
  header.append(heading, close)

  const endpoints = createElement('div', '', 'graph-edge-endpoints')
  const direction = connections.some((item) => item.source === target.id) ? '⇄' : '→'
  endpoints.append(noteLink(source), createElement('span', direction), noteLink(target))
  const evidence = createElement('ul', '', 'graph-edge-evidence')
  for (const item of connections) {
    const { title: from } = nodes.get(item.source)
    const { title: to } = nodes.get(item.target)
    const entry = createElement('li')
    entry.append(createElement('strong', item.kind.replaceAll('_', ' ')), createElement('p', `${from} → ${to}`))
    if (item.evidence) entry.append(createElement('p', item.evidence))
    evidence.append(entry)
  }
  const context = createElement('div', '', 'graph-context')
  context.append(endpoints, evidence)
  return { header, context, heading, description: `${source.title} ${direction} ${target.title}` }
}

function isPlainClick(event, link) {
  return link && !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey &&
    !event.shiftKey && !event.altKey && !link.hasAttribute('download') && (!link.target || link.target === '_self')
}

function queryFor(url) {
  return url.searchParams.get('q') ?? ''
}

function verticalViewport() {
  const top = window.visualViewport?.offsetTop ?? 0
  return { top, bottom: top + (window.visualViewport?.height ?? window.innerHeight) }
}

function isInViewport(element) {
  if (!element) return false
  const { top, bottom } = element.getBoundingClientRect()
  const visible = verticalViewport()
  return top < visible.bottom && bottom > visible.top
}

function revealStackedHeading(heading, stage) {
  if (!heading) return
  const { top, bottom } = heading.getBoundingClientRect()
  if (bottom > verticalViewport().bottom && top >= stage.getBoundingClientRect().bottom) {
    heading.scrollIntoView({ block: 'nearest' })
  }
}

function startGraph(root) {
  const viewport = root.querySelector('[data-graph-viewport]')
  const details = root.querySelector('[data-graph-edge-inspector]')
  const status = root.querySelector('[data-graph-status]')
  const dimensionToggle = root.querySelector('[data-graph-dimension-toggle]')
  const viewportHint = root.querySelector('[data-graph-viewport-hint]')
  const flatHint = viewportHint.textContent
  const layout = createGraphLayout(viewport, { onEdge: (edge) => openEdge(edge) })
  if (!layout) return

  let view = readView(root)
  let currentUrl = new URL(location.href)
  let pending
  let local = false
  let activeEdgeTrigger
  let step = 0
  let steppingBack = false
  const journey = crypto.randomUUID()
  history.replaceState({ ...history.state, uamGraphJourney: { journey, step } }, '')
  root.setAttribute('data-graph-ready', '')
  viewport.tabIndex = 0

  function currentHeading() {
    return root.querySelector('[data-graph-inspector] [data-graph-focus]')
  }

  function restoreHistoryFocus(heading) {
    if (isInViewport(heading)) heading.focus({ preventScroll: true })
    else if (isInViewport(viewport)) viewport.focus({ preventScroll: true })
    else (heading ?? viewport).focus()
  }

  function updateStepButton() {
    const button = root.querySelector('[data-graph-step-back]')
    if (button) button.hidden = step === 0
  }

  function cancelNavigation() {
    pending?.abort()
    const heading = currentHeading()
    if (status) status.textContent = heading?.textContent.trim() || 'Graph updated'
    return heading
  }

  function render(fit) {
    const { nodes, edges, selected } = view
    const visible = local && selected ? new Set([selected]) : new Set(nodes.map(({ id }) => id))
    if (local && selected) {
      for (const { source, target } of edges) {
        if (source === selected) visible.add(target)
        if (target === selected) visible.add(source)
      }
    }
    const activeEdges = edges.filter(({ source, target }) => visible.has(source) && visible.has(target))
    for (const node of nodes) node.element.hidden = !visible.has(node.id)
    layout.setData(nodes.filter(({ id }) => visible.has(id)), activeEdges, { selected, fit })

    const filter = root.querySelector('[data-graph-local]')
    if (filter) {
      filter.disabled = !selected
      filter.setAttribute('aria-pressed', String(Boolean(local && selected)))
    }
    const center = root.querySelector('[data-graph-center]')
    if (center) center.disabled = !selected
    const picker = root.querySelector('[data-graph-edge-picker]')
    if (picker) {
      const available = new Set(activeEdges)
      for (const option of picker.options) {
        if (option.value !== '') option.disabled = !available.has(edges[Number(option.value)])
      }
      picker.disabled = !activeEdges.length
    }
    const meta = root.querySelector('[data-graph-meta]')
    if (meta && local && selected) {
      const pairs = new Set(activeEdges.map(({ source, target }) => [source, target].sort().join(' ')))
      meta.textContent = `${visible.size} ${visible.size === 1 ? 'note' : 'notes'} · ${pairs.size} ${pairs.size === 1 ? 'link' : 'links'}`
    } else if (meta && view.meta) meta.textContent = view.meta
    updateStepButton()
  }

  function openEdge(edge, trigger, focus = false) {
    if (!edge || !details) return
    const { header, context, heading, description } = edgeInspector(view, edge)
    activeEdgeTrigger = trigger
    details.replaceChildren(header, context)
    details.setAttribute('aria-labelledby', heading.id)
    details.hidden = false
    root.querySelector('[data-graph-inspector]').hidden = true
    layout.selectEdge(edge)
    if (status) status.textContent = `Showing connection ${description}`
    if (focus) heading.focus()
    else revealStackedHeading(heading, viewport)
  }

  function closeEdge({ restoreFocus = false } = {}) {
    if (!details || details.hidden) return
    details.hidden = true
    root.querySelector('[data-graph-inspector]').hidden = false
    layout.selectEdge(null)
    if (restoreFocus) {
      const destination = activeEdgeTrigger?.getClientRects().length ? activeEdgeTrigger : currentHeading() ?? viewport
      destination.focus()
    }
    activeEdgeTrigger = undefined
  }

  function applyView(nextRoot, next, fit) {
    closeEdge()
    for (const selector of refreshedSections) {
      const previous = root.querySelector(selector)
      const replacement = nextRoot.querySelector(selector)
      if (previous && replacement) previous.replaceWith(document.importNode(replacement, true))
    }
    view.data.dataset.graphTopology = next.data.dataset.graphTopology
    view.list.replaceChildren(...Array.from(next.list.children, (child) => document.importNode(child, true)))
    root.dataset.graphSelected = next.selected
    view = readView(root)
    render(fit)
  }

  async function navigate(url, { pop = false, focus = false, reveal = false } = {}) {
    pending?.abort()
    const request = new AbortController()
    pending = request
    const { signal } = request
    if (status) status.textContent = 'Loading graph'
    try {
      const response = await fetch(url, { signal, headers: { Accept: 'text/html' } })
      if (!response.ok) throw new Error('Unable to load the graph')
      const nextDocument = new DOMParser().parseFromString(await response.text(), 'text/html')
      const nextRoot = nextDocument.querySelector(rootSelector)
      if (!nextRoot) throw new Error('The destination has no graph')
      const next = readView(nextRoot)
      if (signal.aborted) return

      const destination = new URL(response.url || url)
      const queryChanged = queryFor(destination) !== queryFor(currentUrl)
      if (!next.selected || queryChanged) local = false
      applyView(nextRoot, next, queryChanged || local)
      if (!pop) {
        step += 1
        history.pushState({ ...history.state, uamGraphJourney: { journey, step } }, '', destination)
      }
      currentUrl = new URL(location.href)
      const search = root.querySelector('[data-graph-search] input[name="q"]')
      if (search) search.value = queryFor(currentUrl)
      document.title = nextDocument.title
      updateStepButton()
      const heading = currentHeading()
      if (status) status.textContent = heading?.textContent.trim() || 'Graph updated'
      if (pop) restoreHistoryFocus(heading)
      else if (focus) (heading ?? viewport).focus()
      else if (reveal) revealStackedHeading(heading, viewport)
    } catch {
      if (!signal.aborted) {
        if (pop) location.reload()
        else location.assign(url.href)
      }
    } finally {
      if (pending === request) pending = undefined
    }
  }

  root.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return
    if (dimensionToggle.contains(event.target)) {
      const dimension = root.dataset.graphDimension === '3d' ? '2d' : '3d'
      const spatial = dimension === '3d'
      root.dataset.graphDimension = dimension
      dimensionToggle.setAttribute('aria-pressed', String(spatial))
      viewportHint.textContent = spatial
        ? 'Drag the background or use the arrow keys to rotate. Hold Shift to pan. Use the plus and minus keys to zoom.'
        : flatHint
      layout.setDimension(dimension)
      if (status) status.textContent = spatial ? '3D view' : '2D view'
      return
    }
    const control = event.target.closest('[data-graph-control]')
    if (control) layout.control(control.dataset.graphControl)
    if (event.target.closest('[data-graph-center]') && view.selected) layout.focus(view.selected)
    if (event.target.closest('[data-graph-local]') && view.selected) {
      closeEdge()
      local = !local
      render(true)
    }
    if (event.target.closest('[data-graph-edge-close]')) closeEdge({ restoreFocus: true })
    const inspect = event.target.closest('[data-graph-inspect-edge]')
    if (inspect && view.selected) {
      const edge = view.edges.find((item) => matchPair(item, { source: view.selected, target: inspect.dataset.graphInspectEdge }))
      openEdge(edge, inspect, event.detail === 0)
    }
    if (step > 0 && !steppingBack && event.target.closest('[data-graph-step-back]')) {
      steppingBack = true
      history.back()
      return
    }
    const link = event.target.closest(travelSelector)
    if (!isPlainClick(event, link)) return
    const url = new URL(link.href)
    if (url.origin !== location.origin || url.pathname !== currentUrl.pathname || url.searchParams.get('view') !== 'graph') return
    event.preventDefault()
    if (url.href === location.href) {
      if (url.href !== currentUrl.href) return
      closeEdge()
      const heading = cancelNavigation()
      if (event.detail === 0) heading?.focus()
      return
    }
    navigate(url, { focus: event.detail === 0, reveal: link.hasAttribute('data-graph-travel') })
  })

  root.addEventListener('change', (event) => {
    const picker = event.target
    if (!picker.matches('[data-graph-edge-picker]') || picker.value === '') return
    const edge = view.edges[Number(picker.value)]
    picker.value = ''
    openEdge(edge, picker, true)
  })

  root.addEventListener('submit', (event) => {
    if (!event.target.matches('[data-graph-search]')) return
    const url = new URL(event.target.action)
    url.search = new URLSearchParams(new FormData(event.target))
    if (!queryFor(url).trim()) url.searchParams.delete('q')
    event.preventDefault()
    if (url.href !== location.href) navigate(url)
    else if (pending && url.href === currentUrl.href) cancelNavigation()
  })

  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && details && !details.hidden) closeEdge({ restoreFocus: true })
  })

  addEventListener('popstate', ({ state }) => {
    const entry = state?.uamGraphJourney
    step = entry?.journey === journey && Number.isSafeInteger(entry.step) && entry.step > 0 ? entry.step : 0
    steppingBack = false
    updateStepButton()
    const url = new URL(location.href)
    if (url.href !== currentUrl.href) navigate(url, { pop: true })
    else if (pending) cancelNavigation()
  })

  render(true)
}

const graph = document.querySelector(rootSelector)
if (graph) startGraph(graph)
