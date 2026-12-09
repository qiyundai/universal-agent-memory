import { Unzip, UnzipInflate } from 'fflate'
import { z } from 'zod'
import { markdown, recordPath, VaultError } from './contracts'

export const portableFormat = z.enum(['notion', 'obsidian', 'markdown'])
export type PortableFormat = z.infer<typeof portableFormat>
export type PortableFile = { path: string; bytes: Uint8Array }
export type PortableNote = { sourcePath: string; path: string; title: string; markdown: string }
export type PortableAsset = PortableFile & { sourcePath: string; hash: string; name: string }

export const archiveLimit = 24 * 1024 * 1024
export const expandedLimit = 32 * 1024 * 1024
const entryLimit = 2000
const fileLimit = 12 * 1024 * 1024
const assetFolder = '_uam-assets/'
const assetPattern = /^_uam-assets\/[a-f0-9]{64}-[a-z0-9._-]{1,100}$/
const noteFile = /\.(?:md|markdown|txt)$/i
const decode = new TextDecoder('utf-8', { fatal: true })
const encode = new TextEncoder()

function badArchive(message: string) {
  return new VaultError('invalid_import', message)
}

function safePath(path: string) {
  if (path.length > 1024 || /[\\:\x00-\x1f\x7f]/.test(path) || path.split('/').some((part) => !part || part === '..' || part === '.')) {
    throw badArchive('The import contains an unsafe file path.')
  }
  return path.normalize('NFC')
}

function excluded(path: string) {
  return path.split('/').some((part) => part.startsWith('.') || part === '__MACOSX')
}

export function unpackPortableZip(bytes: Uint8Array, budget = { entries: entryLimit, bytes: expandedLimit }): PortableFile[] {
  if (bytes.length > archiveLimit || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw badArchive('Choose a valid ZIP archive up to 24 MiB.')
  }
  const files: PortableFile[] = []
  const unzip = new Unzip((file) => {
    if (--budget.entries < 0) throw badArchive('A single import can contain up to 2,000 files and folders.')
    const path = safePath(file.name.replace(/\/$/, ''))
    if (file.name.endsWith('/') || excluded(path)) return
    if (file.originalSize !== undefined && file.originalSize > fileLimit) {
      throw badArchive(`Split the import or remove files larger than 12 MiB, including ${path}.`)
    }
    const chunks: Uint8Array[] = []
    let size = 0
    file.ondata = (error, chunk, final) => {
      if (error) throw error
      size += chunk.length
      budget.bytes -= chunk.length
      if (size > fileLimit || budget.bytes < 0) throw badArchive('The expanded archive exceeds the import size limit.')
      chunks.push(chunk)
      if (final) {
        const merged = new Uint8Array(size)
        let offset = 0
        for (const part of chunks) {
          merged.set(part, offset)
          offset += part.length
        }
        files.push({ path, bytes: merged })
      }
    }
    file.start()
  })
  unzip.register(UnzipInflate)
  try {
    for (let i = 0; i < bytes.length; i += 4096) unzip.push(bytes.subarray(i, i + 4096), i + 4096 >= bytes.length)
  } catch (error) {
    if (error instanceof VaultError) throw error
    throw badArchive('The ZIP archive is damaged or uses an unsupported compression format.')
  }
  if (!files.length) throw badArchive('The archive contains no importable files.')
  return files
}

export function unpackPortableImport(bytes: Uint8Array, format: PortableFormat) {
  const budget = { entries: entryLimit, bytes: expandedLimit }
  const outer = unpackPortableZip(bytes, budget)
  if (format === 'notion' && outer.every((file) => /(?:^|\/)Export[^/]*\.zip$/i.test(file.path))) {
    return outer.flatMap((file) => unpackPortableZip(file.bytes, budget))
  }
  return outer
}

function portableSegment(segment: string) {
  const name = segment.replace(/[<>:"\\|?*\x00-\x1f]/g, '-').replace(/^\.+|[ .]+$/g, '').trim().slice(0, 100)
  return !name || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? `_${name}` : name
}

function notionName(name: string) {
  return name.replace(/ [0-9a-f]{32}(?=\.|$)/gi, '')
}

function basename(path: string) {
  return path.split('/').at(-1) ?? path
}

export async function portableDigest(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes))
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function noteDestination(path: string, format: PortableFormat) {
  const segments = path.split('/').map((part) => portableSegment(format === 'notion' ? notionName(part) : part))
  const name = basename(segments.join('/')).replace(/\.(?:md|markdown|txt|csv)$/i, '')
  return [...segments.slice(0, -1), `${name || 'Note'}.md`].join('/')
}

function localReference(reference: string, from: string) {
  if (!reference || reference.startsWith('#') || reference.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(reference)) return undefined
  const startOfSuffix = reference.search(/[?#]/)
  const raw = startOfSuffix < 0 ? reference : reference.slice(0, startOfSuffix)
  const suffix = startOfSuffix < 0 ? '' : reference.slice(startOfSuffix)
  try {
    const decoded = decodeURIComponent(raw).normalize('NFC')
    const parts = decoded.startsWith('/') ? [] : from.split('/').slice(0, -1)
    for (const part of decoded.replace(/^\//, '').split('/')) {
      if (part === '..') {
        if (!parts.length) return undefined
        parts.pop()
      } else if (part && part !== '.') parts.push(part)
    }
    return { decoded, relative: parts.join('/'), suffix }
  } catch {
    return undefined
  }
}

function hrefBetween(from: string, to: string) {
  const source = from.split('/').slice(0, -1)
  const target = to.split('/')
  let depth = 0
  while (depth < source.length && depth < target.length - 1 && source[depth] === target[depth]) depth++
  const safe = target.slice(depth).map((part) => encodeURIComponent(part).replace(/[()]/g,
    (character) => `%${character.charCodeAt(0).toString(16)}`))
  return [...Array<string>(source.length - depth).fill('..'), ...safe].join('/')
}

export function portableAssetPath(href: string, from: string) {
  const path = localReference(href, from)?.relative
  return path && assetPattern.test(path) ? path : undefined
}

export function portableAttachmentUrl(space: string, from: string, href: string) {
  const path = portableAssetPath(href, from)
  return path ? `/vault/attachment?${new URLSearchParams({ space, path })}` : undefined
}

function rewriteLinks(text: string, resolve: (href: string, wiki: boolean) => string | undefined) {
  let fence: { marker: string; length: number } | undefined
  let inProperties = text.startsWith('---\n')
  return text.split('\n').map((line, index) => {
    if (inProperties) {
      if (index > 0 && /^(?:---|\.\.\.)\s*$/.test(line)) inProperties = false
      return line
    }
    const barrier = line.match(/^ {0,3}(`{3,}|~{3,})/)
    if (barrier?.[1]) {
      const character = barrier[1][0] ?? ''
      if (!fence) fence = { marker: character, length: barrier[1].length }
      else if (character === fence.marker && barrier[1].length >= fence.length) fence = undefined
      return line
    }
    if (fence || /^(?: {4}|\t)/.test(line)) return line
    const definition = line.match(/^( {0,3}\[[^\]^][^\]]*\]:\s*)(?:<([^<>\n]+)>|([^\s]+))(.*)$/)
    if (definition) {
      const href = resolve(definition[2] ?? definition[3] ?? '', false)
      return href ? `${definition[1]}${href}${definition[4]}` : line
    }
    return line.replace(/(`+).*?\1|(?<!\\)!?\[\[([^\[\]\n]+)\]\]|(?<!\\)(!?)\[([^\[\]\n]*)\]\(\s*(?:<([^<>\n]+)>|([^\s)]+))([^)]*)\)/g,
      (original: string, code?: string, wiki?: string, embed?: string, label?: string, angle?: string, bare?: string, trailing?: string) => {
        if (code) return original
        if (wiki !== undefined) {
          const [reference = '', title] = wiki.split('|', 2)
          const href = resolve(reference, true)
          const embedded = original.startsWith('!') && /\.(?:png|jpe?g|gif|webp|avif|bmp)(?:[?#]|$)/i.test(href ?? '')
          return href ? `${embedded ? '!' : ''}[${(title ?? basename(reference)).replace(/[\[\]]/g, '')}](${href})` : original
        }
        const href = resolve(angle ?? bare ?? '', false)
        return href ? `${embed}[${label}](${href}${trailing ?? ''})` : original
      })
  }).join('\n')
}

export async function preparePortableFiles(files: PortableFile[], format: PortableFormat) {
  if (files.length > entryLimit || files.reduce((sum, file) => sum + file.bytes.length, 0) > expandedLimit) {
    throw badArchive('A single import can contain up to 2,000 entries and 32 MiB of expanded files.')
  }
  const notes: PortableNote[] = []
  const assets: PortableAsset[] = []
  const diagnostics = new Set<string>()
  const source = new Map<string, string>()
  const used = new Set<string>()
  const names = new Map<string, string[]>()
  for (const file of files) {
    const path = safePath(file.path)
    if (excluded(path)) continue
    if (file.bytes.length > fileLimit) throw badArchive(`Files must be 12 MiB or smaller, including ${path}.`)
    const key = path.toLowerCase()
    if (source.has(key)) throw badArchive(`The import contains a repeated file path, ${path}.`)
    if (noteFile.test(path) || format === 'notion' && /\.csv$/i.test(path)) {
      let text: string
      try {
        text = decode.decode(file.bytes).replace(/\r\n?/g, '\n')
      } catch {
        diagnostics.add(`Skipped ${path} because it is not UTF-8.`)
        continue
      }
      if (!markdown.safeParse(text).success || !text.trim()) {
        diagnostics.add(`Skipped ${path} because it is empty or exceeds 24,000 characters.`)
        continue
      }
      if (/\.csv$/i.test(path)) {
        const fence = '`'.repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length + 1)))
        text = `${fence}csv\n${text.trimEnd()}\n${fence}\n`
      }
      let destination = noteDestination(path, format)
      if (used.has(destination.toLowerCase()) || !recordPath.safeParse(destination).success || destination.startsWith(assetFolder)) {
        const short = (await portableDigest(encode.encode(path))).slice(0, 12)
        destination = `${basename(destination).slice(0, -3)}-${short}.md`
        diagnostics.add(`Mapped ${path} to ${destination} to keep its path portable and distinct.`)
      }
      if (!markdown.safeParse(text).success) {
        diagnostics.add(`Skipped ${path} because its formatted content exceeds 24,000 characters.`)
        continue
      }
      const label = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() || basename(destination).slice(0, -3)
      notes.push({ sourcePath: path, path: destination, title: label.slice(0, 160), markdown: text })
      source.set(key, destination)
      used.add(destination.toLowerCase())
    } else {
      const hash = await portableDigest(file.bytes)
      const name = basename(path).slice(0, 255)
      const ascii = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(-100) || 'attachment'
      const destination = assetPattern.test(path) && path.startsWith(`${assetFolder}${hash}-`) ? path : `${assetFolder}${hash}-${ascii}`
      if (!used.has(destination)) assets.push({ path: destination, bytes: file.bytes, sourcePath: path, hash, name })
      source.set(key, destination)
      used.add(destination)
    }
    const short = basename(key).replace(/\.(?:md|markdown|txt|csv)$/i, '')
    names.set(short, [...(names.get(short) ?? []), key])
  }
  const rewritten = notes.flatMap((note) => {
    const content = rewriteLinks(note.markdown, (href, wiki) => {
      const reference = localReference(href, note.sourcePath)
      if (!reference) return undefined
      const relative = reference.relative.toLowerCase()
      const absolute = reference.decoded.replace(/^\//, '').toLowerCase()
      const candidates = names.get(basename(absolute)) ?? []
      const target = source.get(relative) ?? source.get(`${relative}.md`) ?? (wiki
        ? source.get(absolute) ?? source.get(`${absolute}.md`) ?? (candidates.length === 1 ? source.get(candidates[0] ?? '') : undefined)
        : undefined)
      if (!target) {
        diagnostics.add(`Unresolved link in ${note.sourcePath} to ${href.slice(0, 180)}.`)
        return undefined
      }
      return hrefBetween(note.path, target) + reference.suffix
    })
    if (markdown.safeParse(content).success) return [{ ...note, markdown: content }]
    diagnostics.add(`Skipped ${note.sourcePath} because its remapped links exceed the note size limit.`)
    return []
  })
  return { notes: rewritten, assets, diagnostics: [...diagnostics].slice(0, 200) }
}
