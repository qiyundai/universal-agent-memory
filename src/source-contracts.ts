import { z } from 'zod'
import { markdown, recordId, recordPath, title, VaultError } from './contracts'

export const sourceKinds = z.enum(['notion', 'obsidian'])
export type SourceKind = z.infer<typeof sourceKinds>
export const sourceLabel = z.string().trim().min(1).max(80)
export const maxSourceNotes = 80
export const maxSourceUpload = 2_500_000
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const fileIdentity = z.string().regex(/^\d+:\d+:-?\d+$/).max(85)
const updatedAt = z.iso.datetime()
const noteLabels = z.array(z.string().trim().min(1).max(160)).max(32).default([])
const noteInput = z.object({
  id: recordId,
  title,
  markdown,
  upstream_updated_at: updatedAt,
})

const notionNote = noteInput.extend({ url: z.url({ protocol: /^https$/ }).max(2048) })
const obsidianNote = noteInput.extend({
  path: recordPath.max(190),
  aliases: noteLabels,
  tags: noteLabels,
  digest,
  file_identity: fileIdentity.nullable(),
})
export type NotionNote = z.infer<typeof notionNote>
export type ObsidianNote = z.infer<typeof obsidianNote>

export const sourceErrors = z.enum(['notion_unavailable', 'folder_unavailable', 'source_limits'])
export const sourceRefresh = z.discriminatedUnion('result', [
  z.strictObject({ result: z.literal('notion'), revision: z.int().nonnegative(), notes: z.array(notionNote).max(maxSourceNotes) }),
  z.strictObject({ result: z.literal('obsidian'), revision: z.int().nonnegative(), notes: z.array(obsidianNote).max(maxSourceNotes), folder_identity: digest }),
  z.strictObject({ result: z.literal('revoked'), revision: z.int().nonnegative() }),
  z.strictObject({ result: z.literal('error'), revision: z.int().nonnegative(), error_code: sourceErrors,
    withdrawn_pages: z.array(recordId).max(maxSourceNotes).default([]) }),
])
export type SourceRefresh = z.infer<typeof sourceRefresh>

export type ConnectedOrigin = {
  source_id: string
  kind: SourceKind
  label: string
  upstream_id: string
  upstream_updated_at: string
  url?: string
  path?: string
  aliases?: string[]
  tags?: string[]
}

export type StoredOrigin = ConnectedOrigin & {
  digest?: string
  file_identity?: string | null
  previous_paths?: string[]
}

export function publicOrigin(origin: string): ConnectedOrigin {
  const { digest: _digest, file_identity: _identity, previous_paths: _paths, ...publicFields } = JSON.parse(origin) as StoredOrigin
  return publicFields
}

export function notionPageId(value: string) {
  const url = URL.parse(value)
  if (url && (url.protocol !== 'https:' || url.username || url.password ||
      !/(?:^|\.)(notion\.so|notion\.site)$/.test(url.hostname))) return undefined
  const path = url ? (url.pathname.split('/').filter(Boolean).at(-1) ?? '') : value
  const suffix = path.match(/[\da-f]{8}-?[\da-f]{4}-?[\da-f]{4}-?[\da-f]{4}-?[\da-f]{12}$/i)?.[0]
  if (!suffix || (!url && suffix !== path)) return undefined
  const compact = suffix.toLowerCase().replaceAll('-', '')
  return compact.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5')
}

export function selectedNotionPages(input: string) {
  const values = input.trim().split(/[\s,]+/).filter(Boolean)
  const ids = values.map(notionPageId)
  if (!ids.length || ids.length > maxSourceNotes || ids.some((id) => !id || !recordId.safeParse(id).success)) {
    throw new VaultError('invalid_source', 'Enter up to 80 Notion page links or page IDs.')
  }
  return [...new Set(ids as string[])]
}

export function requireNativePath(path: string) {
  if (path.toLowerCase().startsWith('connected/')) {
    throw new VaultError('read_only', 'Choose a path outside the connected folder.')
  }
}
