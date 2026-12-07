import { parseArgs } from 'node:util'
import { z } from 'zod'
import { readNotion, readObsidian } from './note-readers.mjs'

const digest = z.string().regex(/^[0-9a-f]{64}$/)
const manifest = z.object({
  kind: z.enum(['notion', 'obsidian']),
  revision: z.int().nonnegative(),
  pages: z.array(z.uuid()).max(80),
  files: z.array(z.object({ id: z.uuid(), path: z.string().max(190), digest,
    file_identity: z.string().max(85).nullable() })).max(80),
  folder_identity: digest.nullable(),
  limits: z.object({
    notes: z.int().min(1).max(80), markdown: z.int().min(1).max(24_000), payload: z.int().min(1).max(2_500_000),
  }),
})

function endpoint(vault, source) {
  const url = URL.parse(vault ?? '')
  const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!url || (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('Use the vault HTTPS origin or a local HTTP loopback address.')
  }
  if (!z.uuid().safeParse(source).success) throw new Error('Supply the source ID with --source.')
  return url.origin + '/sources/' + source.toLowerCase()
}

export async function refreshNoteSource({ vault, source, folder, key, notionToken }, request = fetch, pause) {
  const url = endpoint(vault, source)
  if (!/^uas_[A-Za-z0-9_-]{43}$/.test(key ?? '')) throw new Error('Set UAM_SOURCE_KEY to the source’s refresh key.')
  const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }
  async function vaultRequest(method, body) {
    const reply = await request(url, { method, body, headers, redirect: 'error', signal: AbortSignal.timeout(30_000) })
    if (reply.status === 401) throw new Error('The refresh key expired or this source is disconnected. Check Note sources.')
    if (reply.status === 409) throw new Error('The source changed during refresh. Run the command again with the current key.')
    if (!reply.ok) throw new Error('The vault rejected this refresh (' + reply.status + '). Check the source selection.')
    return reply.json()
  }
  const parsed = manifest.safeParse(await vaultRequest('GET'))
  if (!parsed.success) throw new Error('The vault returned an incompatible source configuration.')
  const state = parsed.data
  if (state.kind === 'obsidian' && !folder) throw new Error('Supply the selected note folder with --folder.')
  if (state.kind === 'notion' && (!notionToken || folder)) {
    throw new Error('Set UAM_NOTION_TOKEN for the Notion connection and run without --folder.')
  }
  const input = state.kind === 'notion' ? await readNotion(notionToken, state, request, pause)
    : await readObsidian(folder, source.toLowerCase(), state)
  let body = JSON.stringify({ ...input, revision: state.revision })
  if (Buffer.byteLength(body) > state.limits.payload) {
    const mirrored = new Set(input.result === 'notion' ? input.notes.map(({ id }) => id) : state.pages)
    const withdrawn_pages = state.pages.filter((id) => !mirrored.has(id))
    body = JSON.stringify({ result: 'error', error_code: 'source_limits', revision: state.revision, withdrawn_pages })
  }
  return vaultRequest('POST', body)
}

async function main() {
  const { values } = parseArgs({ options: {
    vault: { type: 'string' }, source: { type: 'string' }, folder: { type: 'string' },
  } })
  const result = await refreshNoteSource({
    ...values, key: process.env.UAM_SOURCE_KEY, notionToken: process.env.UAM_NOTION_TOKEN,
  })
  if (result.status === 'error') throw new Error('Refresh failed. See the details under Note sources.')
  if (result.status === 'revoked') throw new Error('Notion access was revoked. The vault removed the mirrored notes.')
  console.log(`Refreshed ${result.notes} ${result.notes === 1 ? 'note' : 'notes'}.` +
    (result.status === 'partial' ? ' Some selected pages were unavailable. See Note sources.' : ''))
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
