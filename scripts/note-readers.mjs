import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { CORE_SCHEMA, load } from 'js-yaml'

class SourceLimits extends Error {}

function digest(data) {
  return createHash('sha256').update(data).digest('hex')
}

function fileIdentity(stat) {
  return stat.ino ? [stat.dev, stat.ino, stat.birthtimeNs].join(':') : null
}

function below(root, path) {
  const part = relative(root, path)
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)
}

function labels(value) {
  const values = Array.isArray(value) ? value : [value]
  return [...new Set(values.filter((item) => typeof item === 'string').map((item) => item.trim())
    .filter((item) => item.length > 0 && item.length <= 160))].slice(0, 32)
}

function frontmatter(markdown) {
  const header = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/)
  if (!header) return {}
  try {
    const data = load(header[1], { schema: CORE_SCHEMA, maxDepth: 15 })
    if (!data || typeof data !== 'object') return {}
    return { title: typeof data.title === 'string' ? data.title.trim() : undefined,
      aliases: labels(data.aliases), tags: labels(data.tags) }
  } catch {
    return {}
  }
}

function portablePath(root, filename) {
  const path = relative(root, filename).split(sep).join('/')
  if (path.length > 190 || path.split('/').some((part) =>
    part.startsWith('.') || /[ .]$/.test(part) || /[<>:"\\|?*\x00-\x1f]/.test(part) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new SourceLimits()
  }
  return path
}

async function readNote(root, filename, limits) {
  const before = await lstat(filename, { bigint: true })
  if (!before.isFile() || !below(root, await realpath(filename))) throw new Error('Folder changed during refresh.')
  const maxBytes = limits.markdown * 4
  if (before.size > maxBytes) throw new SourceLimits()
  const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await file.stat({ bigint: true })
    if (stat.dev !== before.dev || stat.ino !== before.ino || !stat.isFile()) {
      throw new Error('Folder changed during refresh.')
    }
    const buffer = Buffer.alloc(Number(before.size) + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const after = await file.stat({ bigint: true })
    if (offset !== Number(before.size) || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error('Folder changed during refresh.')
    }
    const raw = buffer.subarray(0, offset)
    const markdown = new TextDecoder('utf-8', { fatal: true }).decode(raw)
    if (markdown.length > limits.markdown) throw new SourceLimits()
    const { title, aliases = [], tags = [] } = frontmatter(markdown)
    return {
      path: portablePath(root, filename),
      title: (title || basename(filename).replace(/\.md$/i, '')).trim().slice(0, 160) || 'Untitled note',
      markdown, aliases, tags, digest: digest(raw), file_identity: fileIdentity(stat),
      upstream_updated_at: new Date(Number(stat.mtimeMs)).toISOString(),
    }
  } finally {
    await file.close()
  }
}

function reuseIdentities(notes, previous) {
  const assigned = new Map()
  const used = new Set()
  for (const key of [({ file_identity }) => file_identity, ({ path }) => path.toLowerCase(), ({ digest }) => digest]) {
    const unmatched = notes.filter((note) => !assigned.has(note))
    const old = new Map()
    const counts = new Map()
    for (const note of previous.filter(({ id }) => !used.has(id))) {
      const value = key(note)
      if (value) old.set(value, old.has(value) ? null : note.id)
    }
    for (const note of unmatched) {
      const value = key(note)
      counts.set(value, (counts.get(value) ?? 0) + 1)
    }
    for (const note of unmatched) {
      const value = key(note)
      const id = old.get(value)
      if (id && counts.get(value) === 1) {
        assigned.set(note, id)
        used.add(id)
      }
    }
  }
  return notes.map((note) => ({ ...note, id: assigned.get(note) ?? randomUUID() }))
}

export async function readObsidian(folder, sourceId, state) {
  try {
    const selected = resolve(folder)
    const selection = await lstat(selected, { bigint: true })
    if (!selection.isDirectory() || selection.isSymbolicLink()) throw new Error('Choose a note folder.')
    const root = await realpath(selected)
    const folderIdentity = digest(sourceId + ':' + (fileIdentity(selection) ?? root))
    if (state.folder_identity && state.folder_identity !== folderIdentity) {
      throw new Error('Use the original selected folder.')
    }
    const notes = []
    const folders = [root]
    const paths = new Set()
    while (folders.length) {
      const current = folders.pop()
      if (!below(root, await realpath(current))) throw new Error('Folder changed during refresh.')
      const entries = await readdir(current, { withFileTypes: true })
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
        const path = join(current, entry.name)
        if (entry.isDirectory()) folders.push(path)
        if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue
        if (notes.length >= state.limits.notes) throw new SourceLimits()
        const note = await readNote(root, path, state.limits)
        if (paths.has(note.path.toLowerCase())) throw new SourceLimits()
        paths.add(note.path.toLowerCase())
        notes.push(note)
      }
    }
    return { result: 'obsidian', folder_identity: folderIdentity, notes: reuseIdentities(notes, state.files) }
  } catch (error) {
    return { result: 'error', error_code: error instanceof SourceLimits ? 'source_limits' : 'folder_unavailable' }
  }
}

async function boundedJson(response) {
  const reader = response.body?.getReader()
  const chunks = []
  let length = 0
  if (!reader) throw new Error('Notion response was empty.')
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      length += chunk.value.byteLength
      if (length > 640_000) {
        await reader.cancel()
        throw new SourceLimits()
      }
      chunks.push(chunk.value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } finally {
    reader.releaseLock()
  }
}

export async function readNotion(token, state, request = fetch, pause = delay) {
  const notes = []
  const withdrawn = []
  const headers = { Authorization: 'Bearer ' + token, 'Notion-Version': '2026-12-01', Accept: 'application/json' }
  async function getPage(path) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await pause(350)
      const response = await request('https://api.notion.com/v1/pages/' + path, {
        headers, method: 'GET', redirect: 'error', signal: AbortSignal.timeout(12_000),
      })
      if (response.ok) return { value: await boundedJson(response) }
      await response.body?.cancel()
      if (response.status !== 429 || attempt === 1) return { status: response.status }
      const retry = Number(response.headers.get('Retry-After') ?? 1)
      if (retry > 5) return { status: response.status }
      await pause(1000 * (Number.isFinite(retry) ? Math.max(1, retry) : 1))
    }
  }
  const unavailable = (status) => status === 404 || status === 403
  const error = (error_code = 'notion_unavailable') => ({ result: 'error', error_code, withdrawn_pages: withdrawn })
  for (const id of state.pages) {
    try {
      const details = await getPage(id)
      if (details.status === 401) return { result: 'revoked' }
      if (unavailable(details.status) || details.value?.in_trash || details.value?.archived) {
        withdrawn.push(id)
        continue
      }
      if (details.status || details.value?.id?.toLowerCase() !== id || !details.value.url ||
          !Number.isFinite(Date.parse(details.value.last_edited_time))) return error()
      const content = await getPage(id + '/markdown')
      if (content.status === 401) return { result: 'revoked' }
      if (unavailable(content.status) || content.value?.truncated ||
          content.value?.unknown_block_ids?.length || content.value?.markdown?.length > state.limits.markdown) {
        withdrawn.push(id)
        continue
      }
      if (content.status || content.value?.id?.toLowerCase() !== id || typeof content.value.markdown !== 'string') return error()
      const title = Object.values(details.value.properties ?? {}).find((property) => property?.type === 'title')
      const name = Array.isArray(title?.title) ? title.title.map((part) => part.plain_text ?? '').join('').trim() : ''
      notes.push({ id, title: name.slice(0, 160) || 'Untitled page', markdown: content.value.markdown,
        url: details.value.url, upstream_updated_at: new Date(details.value.last_edited_time).toISOString() })
    } catch (failure) {
      if (!(failure instanceof SourceLimits)) return error()
      withdrawn.push(id)
    }
  }
  return { result: 'notion', notes }
}
