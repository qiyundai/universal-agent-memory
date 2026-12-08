import { z } from 'zod'
import { createRecord, markdown, sources, title, VaultError } from './contracts'
import { readBytes } from './http'
import { comparableMarkdown, hashToken } from './vault'

export const maxImportEntries = 12
const maxImportUpload = 512 * 1024
const maxImportReview = 2 * 1024 * 1024

const nonemptyMarkdown = markdown.refine((text) => Boolean(text.trim()), 'Enter the note content.')
const format = z.enum(['markdown', 'text', 'memory_export'])
const importOrigin = z.object({
  name: z.string().trim().min(1).max(255),
  format,
  entry: z.int().min(1).max(maxImportEntries),
})
const originEntry = z.object({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  origin: importOrigin,
  sources,
})
const savedMemories = z.array(z.union([
  nonemptyMarkdown,
  z.object({ title, markdown: nonemptyMarkdown, sources: sources.default([]) }),
])).min(1).max(maxImportEntries)
const memoryExport = z.union([savedMemories, z.object({ memories: savedMemories })])

export type ImportOrigin = z.infer<typeof importOrigin> & { imported_at: string }
export type ImportPreview = z.infer<typeof originEntry> & { title: string; markdown: string }
export type ReviewedImport = z.infer<typeof originEntry> & { record: z.infer<typeof createRecord> }

function importError(message: string) {
  return new VaultError('invalid_import', message)
}

export async function readImportForm(request: Request, step: 'upload' | 'review') {
  const type = request.headers.get('Content-Type') ?? ''
  if (!/^multipart\/form-data(?:\s*;|$)/i.test(type)) {
    throw importError('Submit the import using the vault form.')
  }
  const bytes = await readBytes(request, step === 'upload' ? maxImportUpload : maxImportReview)
  try {
    return await new Response(bytes, { headers: { 'Content-Type': type } }).formData()
  } catch {
    throw importError('The import could not be read. Choose the files again.')
  }
}

function titleFrom(text: string, fallback: string) {
  const heading = text.match(/^#[ \t]+([^\r\n]+)$/m)?.[1]?.trim()
  return (heading || fallback).slice(0, 160)
}

async function importFile(file: File): Promise<ImportPreview[]> {
  const filename = (file.name.split(/[/\\]/).at(-1) ?? '').trim()
  const extension = filename.match(/\.[^.]+$/)?.[0].toLowerCase()
  if (!extension || !['.md', '.markdown', '.txt', '.json'].includes(extension)) {
    throw importError('Choose Markdown, text, or a supported JSON memory export.')
  }
  const name = filename.length <= 255 ? filename : filename.slice(0, 255 - extension.length) + extension
  const sourceFormat = extension === '.json' ? 'memory_export' : extension === '.txt' ? 'text' : 'markdown'
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()).replace(/\r\n?/g, '\n')
  } catch {
    throw importError('Choose files encoded as UTF-8 text.')
  }
  const base = name.slice(0, -extension.length).trim() || 'Imported note'
  let entries: z.infer<typeof savedMemories>
  if (sourceFormat === 'memory_export') {
    let parsed: unknown
    try {
      parsed = JSON.parse(content)
    } catch {
      throw importError('The memory export is not valid JSON.')
    }
    const result = memoryExport.safeParse(parsed)
    if (!result.success) throw importError('Use a supported memory export with up to 12 text or Markdown entries.')
    entries = Array.isArray(result.data) ? result.data : result.data.memories
  } else {
    const result = nonemptyMarkdown.safeParse(content)
    if (!result.success) throw importError('Each file needs text and can contain up to 24,000 characters.')
    entries = [{ title: titleFrom(content, base), markdown: content, sources: [] }]
  }
  return Promise.all(entries.map(async (entry, index) => {
    const note = typeof entry === 'string'
      ? { title: titleFrom(entry, `${base} ${index + 1}`), markdown: entry, sources: [] }
      : entry
    const origin = { name, format: sourceFormat, entry: index + 1 } satisfies z.infer<typeof importOrigin>
    const fingerprint = await hashToken(JSON.stringify([origin, comparableMarkdown(note.markdown)]))
    return { ...note, origin, fingerprint }
  }))
}

export async function previewImports(files: (File | string)[]) {
  if (!files.length || files.length > maxImportEntries) throw importError('Choose one to 12 files to review.')
  if (!files.every((file): file is File => file instanceof File && file.size > 0)) {
    throw importError('Choose text files with content.')
  }
  const entries = (await Promise.all(files.map(importFile))).flat()
  if (entries.length > maxImportEntries) throw importError('Review up to 12 notes in one import.')
  return entries
}

export function reviewedImports(space: string, fields: FormData): ReviewedImport[] {
  const manifest = fields.get('entries')
  let metadata: unknown
  if (typeof manifest !== 'string') throw importError('Open a new import preview before saving.')
  try {
    metadata = JSON.parse(manifest)
  } catch {
    throw importError('Open a new import preview before saving.')
  }
  const entries = z.array(originEntry).min(1).max(maxImportEntries).parse(metadata)
  const included = new Set(fields.getAll('include'))
  const reviewed = entries.flatMap((entry, index) => {
    if (!included.has(String(index))) return []
    const label = title.parse(fields.get(`title_${index}`))
    const body = nonemptyMarkdown.parse(fields.get(`markdown_${index}`)).replace(/\r\n?/g, '\n')
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64) || 'note'
    const record = createRecord.parse({
      space_id: space, path: `imports/${slug}-${entry.fingerprint.slice(0, 16)}.md`,
      title: label, type: 'note', markdown: body, sources: entry.sources,
    })
    return [{ ...entry, record }]
  })
  if (!reviewed.length || reviewed.length !== included.size) throw importError('Select the notes you want to save.')
  return reviewed
}
