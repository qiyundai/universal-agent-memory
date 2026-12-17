import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { KnowledgeGraphManager } from '@modelcontextprotocol/server-memory/dist/index.js'
import { derivedCommitment, inspectDerived } from '../../scripts/portable-attestations.mjs'
import { runClaudeMemorySearch } from '../../scripts/portable-live-clients.mjs'
import { PortableReceiver } from '../../scripts/portable-receiver.mjs'
import { PortableRevisionWitness } from '../../scripts/portable-revision-witness.mjs'
import { receiveSignedCopies } from '../../scripts/portable-signed-interop-receiver.mjs'
import { publishPortableNote } from '../../scripts/portable-signed-publisher.mjs'
import { openSignedIssuerService } from '../../scripts/portable-signed-service.mjs'
import { openSignedReceiptRelay, openRevisionWitnessEndpoint } from '../../scripts/portable-signed-trial-fixture.mjs'
import { callPortablePublisher, openPortablePublisher } from '../../scripts/portable-trial-fixture.mjs'
import { cookiesCorrectionPhases, cookiesPrompt } from '../../scripts/portable-trial-guidance.mjs'
import { openProjection } from './project.mjs'
import { searchCurrent } from './search.mjs'

const directory = await mkdtemp(resolve('.generated/portable-pages-'))
const publisher = await openPortablePublisher('.generated/build', undefined, { requestLimit: 5000 })
const resources = [publisher]
const { owner, reader, claude } = publisher.fixture.clients
const spaceId = publisher.fixture.space
const wire = (key) => key.export({ format: 'der', type: 'spki' }).toString('base64url')
const token = () => randomBytes(32).toString('base64url')
const [original, migration, corrected] = cookiesCorrectionPhases()
const text = (i) => i === 43 ? original.markdown : i === 300 ? migration.markdown :
  i === 301 ? corrected.markdown : 'Internal reference edition ' + i + '.'
const phases = []
const sessions = new Set()

try {
  const relay = await openSignedReceiptRelay(publisher, { destination: claude })
  resources.push(relay)
  const signing = { retainMarkdownHistory: 'paged', issuer: 'pages-trial', ...generateKeyPairSync('ed25519') }
  const issuer = new PortableReceiver({ file: join(directory, 'issuer.sqlite'), endpoint: relay.endpoint, spaceId,
    token: reader.token, fetch: (url, options) => publisher.worker.fetch(url, options) })
  const source = await callPortablePublisher(publisher.worker, owner, 'create_memory',
    { space_id: spaceId, path: 'reference.md', title: 'Reference', markdown: text(1), type: 'note' })
  let current = await publishPortableNote(issuer, source.id, signing)
  const advance = async (last) => {
    for (let i = current.revision + 1; i <= last; i++) {
      await callPortablePublisher(publisher.worker, owner, 'update_memory',
        { record_id: source.id, expected_revision: i - 1, patch: { markdown: text(i) } })
      current = await publishPortableNote(issuer, source.id, signing)
      assert.equal(current.revision, i)
    }
  }
  await advance(300)
  const ids = [current.record_id]
  const bearer = token()
  const limited = token()
  let fault
  const transfers = []
  const observed = new Proxy(issuer, {
    get(target, method) {
      if (!['readPublishedHistories', 'readPublishedHistoryPages'].includes(method)) return target[method].bind(target)
      return async (...args) => {
        const result = await target[method](...args)
        if (!result) return null
        const pages = method === 'readPublishedHistoryPages'
        const body = pages ? { pages: result } : { histories: result }
        transfers.push({ pages: pages ? result.length : 0, bytes: Buffer.byteLength(JSON.stringify(body)) })
        if (pages && fault === 'missing') return null
        if (pages && fault === 'swapped') result.reverse()
        if (pages && fault === 'tampered') result.at(-1)[0][1] = '0'.repeat(64)
        return result
      }
    },
  })
  const grants = { bundleRecordIds: ids, historyRecordIds: ids }
  const site = await openSignedIssuerService(observed, { issuer: signing.issuer, readers: [
    { ...grants, principal: 'deep', token: bearer, pagedHistoryRecordIds: ids },
    { ...grants, principal: 'limited', token: limited },
  ] })
  resources.push(site)
  const keys = generateKeyPairSync('ed25519')
  const witness = new PortableRevisionWitness({ file: join(directory, 'witness.sqlite'),
    issuers: { [signing.issuer]: signing.publicKey }, privateKey: keys.privateKey })
  witness.accept(current.checkpoint)
  const endpoint = await openRevisionWitnessEndpoint((body) => witness.check(body))
  resources.push(endpoint)
  const request = { api_version: 1, operation: 'recall', record_ids: ids, file: join(directory, 'recipient.sqlite'),
    issuer: { name: signing.issuer, endpoint: site.endpoint, bearer, public_key: wire(signing.publicKey), pull: true },
    publishers: [{ endpoint: relay.endpoint, space_id: spaceId, bearer: claude.token }],
    revision_witness: { endpoint: endpoint.endpoint, bearer: endpoint.token, public_key: wire(keys.publicKey) } }
  const imported = await receiveSignedCopies({ ...request, operation: 'import', bundle: current.bundle }, directory)
  assert.equal(imported.complete, true)
  const graphFile = join(directory, 'mixed.jsonl')
  const manager = new KnowledgeGraphManager(graphFile)
  const plainType = 'Synced reference'
  const query = 'In the Next.js 14 App Router'
  await manager.createEntities([
    { name: 'Old archive', entityType: 'Archive', observations: [original.markdown] },
    { name: 'Kitchen', entityType: 'Recipe', observations: ['Cookies with almonds'] },
    { name: 'Guide', entityType: plainType, observations: [migration.markdown] },
  ])
  const before = await readFile(graphFile)
  assert.equal((await manager.searchNodes(query)).entities[0].name, 'Old archive')

  async function check(label, expectedPages, expectedCalls, session) {
    transfers.length = 0
    const projection = session ?? await openProjection({ graphFile, storeRoot: directory, request, plainType, issuerHistory: true })
    try {
      const read = projection.readCurrent((graph, lookup, count) =>
        searchCurrent(graph, lookup, { query, limit: 1, observationLimit: 1 }, count))
      if (fault) await assert.rejects(read)
      else {
        const { entities } = await read
        assert.equal(entities[0].name, 'Guide')
        assert.deepEqual(entities[0].observations, [text(current.revision)])
      }
      assert.equal(transfers.length, expectedCalls)
      assert.equal(transfers.reduce((sum, row) => sum + row.pages, 0), expectedPages)
      phases.push({ label, revision: current.revision, withheld: Boolean(fault), transfers: transfers.slice() })
    } finally {
      if (!session) projection.close()
    }
  }

  async function agent(phase) {
    if (!process.argv.includes('--live-agent')) return
    const config = join(directory, 'request-' + current.revision + '.json')
    await writeFile(config, JSON.stringify(request), { flag: 'wx', mode: 0o600 })
    const copy = join(directory, 'agent-' + current.revision + '.jsonl')
    await copyFile(graphFile, copy)
    const graph = new KnowledgeGraphManager(copy)
    await graph.deleteEntities(['Guide'])
    await graph.createEntities([{ name: 'Guide', entityType: plainType, observations: [original.markdown] }])
    const search = fileURLToPath(new URL('./search.mjs', import.meta.url))
    const args = [search, '--graph', copy, '--store-root', directory, '--request', config, '--follow-plain-type', plainType,
      '--issuer-history', '--verified-only', '--max-results', '1', '--max-observations', '1']
    transfers.length = 0
    const result = await runClaudeMemorySearch({ directory, prompt: cookiesPrompt, searchServer: { args },
      responseFields: ['14', '15', '16', 'verification'] })
    assert.ok(result.session && !sessions.has(result.session))
    sessions.add(result.session)
    assert.deepEqual(result.structured, phase.answer)
    assert.equal(transfers.filter((row) => row.pages === 4).length, 1)
    phases.push({ label: 'fresh-agent', revision: current.revision, searches: result.searches, answer: result.structured })
  }

  const head = { record_id: current.record_id, revision: current.revision, commitment: derivedCommitment(inspectDerived(current.bundle)) }
  const [signed] = await issuer.readPublishedHistories(signing.issuer, [head])
  const { pages } = JSON.parse(Buffer.from(signed.payload, 'base64url'))
  const page = { ...head, digests: [pages[0][2]] }
  async function post(path, record, credential) {
    const reply = await fetch(site.endpoint + path, { method: 'POST',
      headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
      body: JSON.stringify({ records: [record] }) })
    assert.equal(reply.status, 200)
    return reply.json()
  }
  assert.deepEqual(await post('/history', head, limited), { histories: null })
  assert.deepEqual(await post('/history-pages', page, limited), { pages: null })
  assert.deepEqual(await post('/history-pages', { ...page, digests: ['0'.repeat(64)] }, bearer), { pages: null })
  for (fault of ['missing', 'swapped', 'tampered']) await check(fault, 4, 2)
  fault = undefined
  await check('cold', 4, 2)
  await check('restart', 0, 0)
  await agent(migration)
  const retryGraph = join(directory, 'retry.jsonl')
  await copyFile(graphFile, retryGraph)
  const retry = await openProjection({ graphFile: retryGraph, storeRoot: directory, request, plainType, issuerHistory: true })
  try {
    fault = 'tampered'
    await check('partial', 4, 2, retry)
    const db = new DatabaseSync(retryGraph + '.uam.sqlite', { readOnly: true })
    try {
      for (const table of ['markdown_heads', 'markdown_pages']) {
        assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0)
      }
      assert.equal(db.prepare('SELECT count(*) AS n FROM markdown_history').get().n, 1)
    } finally {
      db.close()
    }
    fault = undefined
    await advance(301)
    witness.accept(current.checkpoint)
    await check('resume-after-edit', 1, 2, retry)
  } finally {
    retry.close()
  }
  assert.deepEqual(await post('/history-pages', page, bearer), { pages: null })
  await check('next', 0, 1)
  await agent(corrected)
  await advance(321)
  witness.accept(current.checkpoint)
  await check('rollover', 1, 2)
  assert.deepEqual(await readFile(graphFile), before)
  const evidence = join(directory, 'evidence.json')
  await writeFile(evidence, JSON.stringify({ archivedRevision: 43, phases }, null, 2))
  console.log(JSON.stringify({ evidence, phases }))
} finally {
  await Promise.allSettled(resources.reverse().map((resource) => resource.close()))
}
