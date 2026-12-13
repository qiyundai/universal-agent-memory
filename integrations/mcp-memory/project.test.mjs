import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { link, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { KnowledgeGraphManager } from '@modelcontextprotocol/server-memory/dist/index.js'
import { priorMarkdownFingerprint } from '../../scripts/portable-signed-interop-receiver.mjs'
import { openMarkdownHistory, withMarkdownHistory } from './plain.mjs'
import { openProjection, saveChanges, updateGraph } from './project.mjs'
import { searchCurrent } from './search.mjs'

const prefix = 'uam:test:'
const note = (id, revision = 1) => ({ id, revision, title: 'Note ' + id, markdown: 'Guidance ' + revision })
const copies = (nodes) => nodes.flatMap((node) => node.observations.filter((value) => value.startsWith('UAM/1 '))
  .map((value) => JSON.parse(value.slice(6))))
const publicKey = () => generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')

async function fixture(t) {
  const storeRoot = await mkdtemp(join(tmpdir(), 'uam-graph-'))
  t.after(() => rm(storeRoot, { recursive: true, force: true }))
  const graphFile = join(storeRoot, 'graph.jsonl')
  const file = join(storeRoot, 'receiver.sqlite')
  new DatabaseSync(file).close()
  const issuer = { name: 'local', public_key: publicKey(), pull: true, endpoint: 'http://127.0.0.1:1', bearer: 'issuer-grant' }
  const request = { api_version: 1, operation: 'recall', file, issuer, record_ids: ['a'], publishers: [],
    revision_witness: { public_key: publicKey(), endpoint: 'http://127.0.0.1:2/check', bearer: 'witness-read' } }
  return { graphFile, storeRoot, request, manager: new KnowledgeGraphManager(graphFile) }
}

test('replace 100 copies in one save, preserve unrelated data and skip unchanged writes', async (t) => {
  const { graphFile, manager } = await fixture(t)
  const neighbor = { type: 'entity', name: 'kitchen', entityType: 'recipe', observations: ['local'], extra: 'retain' }
  await writeFile(graphFile, JSON.stringify(neighbor) + '\n')
  const first = Array.from({ length: 100 }, (_, index) => note(String(index)))
  assert.equal(await updateGraph(manager, prefix, first), 100)
  const { name } = (await manager.readGraph()).entities[1]
  await manager.createRelations([{ from: name, to: neighbor.name, relationType: 'links' }])
  await manager.addObservations([{ entityName: name, contents: ['local detail'] }])
  const saves = t.mock.method(manager, 'saveGraph')
  const next = first.slice(1).map(({ id }) => note(id, 2))
  assert.equal(await updateGraph(manager, prefix, next), 100)
  assert.equal(await updateGraph(manager, prefix, next), 0)
  assert.equal(saves.mock.callCount(), 1)
  const graph = await new KnowledgeGraphManager(graphFile).readGraph()
  assert.equal(copies(graph.entities).length, 99)
  assert.ok(copies(graph.entities).every(({ revision }) => revision === 2))
  assert.deepEqual(graph.entities[1].observations, ['local detail'])
  assert.deepEqual(graph.relations, [{ from: name, to: neighbor.name, relationType: 'links' }])
  assert.deepEqual(JSON.parse((await readFile(graphFile, 'utf8')).split('\n')[0]), neighbor)
})

test('a replacement over quota withdraws only stale guidance and a later retry repairs it', async (t) => {
  const { manager, graphFile } = await fixture(t)
  await updateGraph(manager, prefix, [note('a'), note('b')])
  const limited = new KnowledgeGraphManager(graphFile, {}, { maxFileBytes: (await stat(graphFile)).size })
  const next = [{ ...note('a', 2), markdown: 'expanded '.repeat(128) }, note('b')]
  await assert.rejects(updateGraph(limited, prefix, next), /MEMORY_MAX_FILE_BYTES/u)
  assert.deepEqual(copies((await manager.readGraph()).entities).map((row) => row.title), ['Note b'])
  assert.equal(await updateGraph(manager, prefix, next), 1)
  assert.deepEqual(copies((await manager.readGraph()).entities).map((row) => row.revision), [2, 1])
})

test('an unrecognized JSONL file or a colliding entity is left untouched', async (t) => {
  const { graphFile, manager } = await fixture(t)
  for (const existing of [{ type: 'custom', data: 1 },
    { type: 'entity', name: prefix + 'mine', entityType: 'private', observations: ['local'] }]) {
    const raw = JSON.stringify(existing) + '\n'
    await writeFile(graphFile, raw)
    await assert.rejects(updateGraph(manager, prefix, [note('a')]))
    assert.equal(await readFile(graphFile, 'utf8'), raw)
  }
})

test('projection refuses another issuer, an escaped database and a linked graph', async (t) => {
  const config = await fixture(t)
  const { graphFile, storeRoot, request } = config
  const owner = await openProjection(config)
  owner.close()
  await assert.rejects(openProjection({ ...config, request: { ...request, issuer: { ...request.issuer, public_key: publicKey() } } }))
  await assert.rejects(openProjection({ ...config, request: { ...request, file: fileURLToPath(import.meta.url) } }))
  await writeFile(graphFile, '')
  await link(graphFile, join(storeRoot, 'alias.jsonl'))
  await assert.rejects(openProjection(config))
})

test('a killed refresher releases its write reservation before another process recomputes the graph', async (t) => {
  const config = await fixture(t)
  const { graphFile, storeRoot, manager, request } = config
  const key = createHash('sha256').update(JSON.stringify([request.issuer.name, request.issuer.public_key])).digest('hex')
  await updateGraph(manager, 'uam:' + key + ':', [note('a')])
  const replacement = await openProjection(config)
  const db = new DatabaseSync(graphFile + '.uam.sqlite')
  try {
    await manager.withLock(async () => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('./project.mjs', import.meta.url)),
        '--graph', graphFile, '--store-root', storeRoot], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] })
      const closed = once(child, 'close')
      child.stdin.end(JSON.stringify(request))
      try {
        const end = Date.now() + 10_000
        while (true) {
          try {
            db.exec('BEGIN IMMEDIATE; ROLLBACK')
          } catch (error) {
            assert.match(error.message, /locked/u)
            break
          }
          assert.ok(Date.now() < end && child.exitCode === null)
          await delay(20)
        }
        assert.equal(copies((await manager.readGraph()).entities).length, 1)
      } finally {
        child.kill('SIGKILL')
        await closed
      }
    })
    const result = await replacement.refresh()
    assert.equal(result.withheld, 1)
    assert.equal(result.changed, 1)
    assert.deepEqual(copies((await manager.readGraph()).entities), [])
  } finally {
    db.close()
    replacement.close()
  }
})

const plainType = 'Imported'
const node = (name, ...observations) => ({ name, entityType: plainType, observations })

test('later imports of older Markdown can be corrected across restarts without changing local edits or archives', async (t) => {
  const { storeRoot, manager } = await fixture(t)
  const file = join(storeRoot, 'history.sqlite')
  const old = note('a')
  const current = note('a', 2)
  const first = new DatabaseSync(file)
  try {
    const history = openMarkdownHistory(first, plainType)
    const empty = await saveChanges(manager, history.match([old]))
    assert.deepEqual(empty, { changed: 0, matched: 0, ambiguous: 0, held: 0 })
  } finally {
    first.close()
  }
  const edited = node('edited', old.markdown + ' with caveat')
  const archive = { ...node('same text', old.markdown), entityType: 'History' }
  const local = node('other', 'no matches here')
  await manager.createEntities([node('late', old.markdown, 'local'), edited, archive, local])
  const db = new DatabaseSync(file)
  try {
    const history = openMarkdownHistory(db, plainType)
    const save = (records) => saveChanges(manager, history.match(records))
    assert.deepEqual(await save([current]), { changed: 1, matched: 1, ambiguous: 0, held: 0 })
    const expected = [node('late', current.markdown, 'local'), edited, archive, local]
    assert.deepEqual((await manager.readGraph()).entities, expected)
    assert.equal((await save([current])).changed, 0)
    await manager.addObservations([{ entityName: 'late', contents: [old.markdown] }])
    assert.equal((await save([current])).changed, 1)
    assert.deepEqual((await manager.readGraph()).entities, expected)
    const receipts = JSON.stringify(db.prepare('SELECT * FROM markdown_history').all())
    assert.ok(!receipts.includes(old.markdown) && !receipts.includes(current.markdown))
  } finally {
    db.close()
  }
})

test('two verified sources of the same Markdown remain ambiguous even after one leaves the selection', async (t) => {
  const { manager } = await fixture(t)
  const db = new DatabaseSync(':memory:')
  try {
    const history = openMarkdownHistory(db, plainType)
    const shared = node('shared', note('a').markdown)
    const unique = node('other', 'distinct')
    await manager.createEntities([shared, unique])
    const save = (records) => saveChanges(manager, history.match(records))
    const all = [note('a'), note('b'), { ...note('c'), markdown: 'distinct' }]
    assert.deepEqual(await save(all), { changed: 0, matched: 1, ambiguous: 1, held: 0 })
    const corrected = [note('a', 2), { ...note('c', 2), markdown: 'independent' }]
    assert.deepEqual(await save(corrected), { changed: 1, matched: 1, ambiguous: 1, held: 0 })
    assert.deepEqual((await manager.readGraph()).entities, [shared, node('other', 'independent')])
  } finally {
    db.close()
  }
})

test('withheld text restores only to its own unchanged slot after a restart', async (t) => {
  const { storeRoot, manager } = await fixture(t)
  const file = join(storeRoot, 'history.sqlite')
  const old = note('a')
  const db = new DatabaseSync(file)
  try {
    await manager.createEntities([node('source', old.markdown), node('custom', old.markdown)])
    const history = openMarkdownHistory(db, plainType)
    await saveChanges(manager, history.match([old]))
    assert.deepEqual(await saveChanges(manager, history.match([])), { changed: 2, matched: 2, ambiguous: 0, held: 2 })
  } finally {
    db.close()
  }
  const [source, custom] = (await manager.readGraph()).entities
  assert.ok(!JSON.stringify([source, custom]).includes(old.markdown))
  const moved = node('unrelated', source.observations[0])
  await manager.createEntities([moved])
  await manager.deleteObservations([{ entityName: custom.name, observations: custom.observations }])
  await manager.addObservations([{ entityName: custom.name, contents: ['local replacement'] }])
  const next = new DatabaseSync(file)
  try {
    const history = openMarkdownHistory(next, plainType)
    assert.deepEqual(await saveChanges(manager, history.match([note('a', 2)])), { changed: 1, matched: 1, ambiguous: 0, held: 0 })
    assert.deepEqual((await manager.readGraph()).entities,
      [node('source', note('a', 2).markdown), node('custom', 'local replacement'), moved])
  } finally {
    next.close()
  }
})

test('only the explicitly authorized plain type can be used with its sidecar', async (t) => {
  const config = await fixture(t)
  const owner = await openProjection({ ...config, plainType })
  owner.close()
  await assert.rejects(openProjection({ ...config, plainType: 'Archive' }))
  await assert.rejects(openProjection(config))
  await assert.rejects(openProjection({ ...config, plainType: 'uam.signed-copy.v1' }))
})

test('a failed first write retains the prior signed fingerprint without releasing the writer lock early', async (t) => {
  const { storeRoot, manager } = await fixture(t)
  const file = join(storeRoot, 'ledger.sqlite')
  const contender = new DatabaseSync(file)
  const identity = 'bound'
  contender.exec("CREATE TABLE projection(slot INTEGER PRIMARY KEY, identity TEXT); INSERT INTO projection VALUES (1, 'bound')")
  const stale = note('a')
  const fresh = note('a', 2)
  const latest = note('a', 3)
  await manager.createEntities([node('copy', stale.markdown), node('other', fresh.markdown)])
  try {
    await assert.rejects(withMarkdownHistory(file, identity, plainType, async (remember) => {
      remember([{ id: stale.id, digest: createHash('sha256').update(stale.markdown).digest('hex') }])
      assert.throws(() => contender.exec('BEGIN IMMEDIATE'), /locked/u)
      return { records: [fresh] }
    }, async () => {
      assert.throws(() => contender.exec('BEGIN IMMEDIATE'), /locked/u)
      throw new Error('graph unavailable')
    }), /graph unavailable/u)
    const { changes } = await withMarkdownHistory(file, identity, plainType, async () => ({ records: [latest] }),
      (replace) => saveChanges(manager, replace))
    assert.equal(changes.changed, 2)
    assert.deepEqual((await manager.readGraph()).entities, [node('copy', latest.markdown), node('other', latest.markdown)])
  } finally {
    contender.close()
  }
})

const portable = { portableText: true }

function formats(text) {
  const variants = []
  for (const prefix of ['', '\uFEFF']) {
    for (const end of ['\n', '\r\n']) {
      for (const suffix of ['', end]) variants.push(prefix + text.replaceAll('\n', end) + suffix)
    }
  }
  return variants
}

test('portable matching keeps every destination format through a hold, restart and source format change', async (t) => {
  const { storeRoot, manager } = await fixture(t)
  const file = join(storeRoot, 'formats.sqlite')
  const original = 'Version 1\n\nKeep this command.'
  const revised = 'Version 2\n\nReplace this command.'
  const copies = (body) => formats(body).map((text, i) => node('copy-' + i, text))
  await manager.createEntities(copies(original))
  const first = new DatabaseSync(file)
  try {
    const history = openMarkdownHistory(first, plainType, portable)
    const save = (records) => saveChanges(manager, history.match(records))
    assert.deepEqual(await save([{ id: 'a', markdown: original }]), { matched: 8, changed: 0, ambiguous: 0, held: 0 })
    assert.deepEqual(await save([]), { matched: 8, changed: 8, ambiguous: 0, held: 8 })
  } finally {
    first.close()
  }
  const marker = (await manager.readGraph()).entities.at(-1).observations[0]
  assert.match(marker, /^UAM\/withheld\/2 [\w-]{43}\.bom-crlf-final\.[\w-]{43}$/u)
  const altered = marker.replace('bom-crlf-final', 'lf')
  await manager.addObservations([{ entityName: 'copy-7', contents: [altered] }])
  await manager.createEntities([node('other', marker)])
  const next = new DatabaseSync(file)
  try {
    const history = openMarkdownHistory(next, plainType, portable)
    const save = (markdown) => saveChanges(manager, history.match([{ id: 'a', markdown }]))
    assert.deepEqual(await save(formats(revised).at(-1)), { matched: 8, changed: 8, ambiguous: 0, held: 0 })
    assert.deepEqual(await save(revised), { matched: 8, changed: 0, ambiguous: 0, held: 0 })
    const expected = copies(revised)
    expected.at(-1).observations.push(altered)
    assert.deepEqual((await manager.readGraph()).entities, [...expected, node('other', marker)])
  } finally {
    next.close()
  }
})

test('only portable mode follows format variants, and neither mode rewrites edits', () => {
  const old = 'Café 15\nUse the command.\nLine \uFFFD'
  const edits = [old.normalize('NFD'), old.replace('15', '16'), old.replace('Use', 'Never use'),
    old.replace('Use', 'use'), old.replace('\n', '  \n'), old.replace('\n', '\r\n'), old.replace('\n', '\r'),
    old.replace('\uFFFD', '\uD800'), old + '\n\n', old + ' ', old + '\nLocal caveat', old.slice(0, 7),
    '# Added heading\n' + old, '\uFEFF\uFEFF' + old]
  for (const portableText of [false, true]) {
    const db = new DatabaseSync(':memory:')
    try {
      const history = openMarkdownHistory(db, plainType, { portableText })
      history.match([{ id: 'a', markdown: old }])
      const graph = { entities: [node('copies', ...formats(old), ...edits)] }
      const result = history.match([{ id: 'a', markdown: 'Corrected\nGuide' }])(graph)
      const count = portableText ? 8 : 1
      assert.deepEqual(result, { matched: count, changed: count, ambiguous: 0, held: 0 })
      const expected = portableText ? formats('Corrected\nGuide') : ['Corrected\nGuide', ...formats(old).slice(1)]
      assert.deepEqual(graph.entities, [node('copies', ...expected, ...edits)])
    } finally {
      db.close()
    }
  }
})

test('a collision between formats defeats even a byte-identical match across later selections', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const history = openMarkdownHistory(db, plainType, portable)
    const variants = formats('Shared\nText')
    history.match([{ id: 'a', markdown: variants[0] }, { id: 'b', markdown: variants.at(-1) }])
    const graph = { entities: [node('copies', ...variants)] }
    const changes = history.match([{ id: 'a', markdown: 'New' }])(graph)
    assert.deepEqual(changes, { matched: 0, changed: 0, ambiguous: 8, held: 0 })
    assert.deepEqual(graph.entities, [node('copies', ...variants)])
  } finally {
    db.close()
  }
})

test('portable matching requires a dedicated plain type and pins its mode', async (t) => {
  const config = await fixture(t)
  await assert.rejects(openProjection({ ...config, ...portable }))
  const projection = await openProjection({ ...config, ...portable, plainType })
  projection.close()
  await assert.rejects(openProjection({ ...config, plainType }))
})

test('a signed guide describing the placeholder prefix remains trackable', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const history = openMarkdownHistory(db, plainType, portable)
    const guide = 'UAM/withheld/2 describes a pending observation.'
    history.match([{ id: 'a', markdown: guide }])
    const graph = { entities: [node('guide', guide + '\r\n')] }
    assert.equal(history.match([])(graph).held, 1)
    assert.equal(history.match([{ id: 'a', markdown: 'New guide' }])(graph).changed, 1)
    assert.deepEqual(graph.entities, [node('guide', 'New guide\r\n')])
  } finally {
    db.close()
  }
})

function historyForSearch(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  return openMarkdownHistory(db, plainType, portable)
}

test('a query for retired terminology reaches the approved body even if only an archive has the old wording', (t) => {
  const history = historyForSearch(t)
  const original = 'Install with npm'
  const current = 'Install with pnpm'
  history.match([{ id: 'guide', markdown: original }])
  const { resolve } = history.prepare([{ id: 'guide', markdown: current }])
  const archive = { ...node('snapshot', original), entityType: 'Archive' }
  const local = node('local', 'a personal note', 'Install with npm for legacy demos')
  const active = node('live', 'personal annotation', current + '\r\n')
  const relation = { from: 'live', to: 'local', relationType: 'mentions' }
  const graph = { entities: [local, active, archive], relations: [relation] }
  const before = structuredClone(graph)
  const result = searchCurrent(graph, resolve, { query: 'with npm', limit: 1, observationLimit: 1 })
  assert.deepEqual(result, { entities: [{ ...node('live', current + '\r\n'), observationCount: 2 }], relations: [relation] })
  const all = searchCurrent(graph, resolve, { query: 'Install' })
  assert.deepEqual(all.entities.map((row) => row.name), ['live', 'local'])
  assert.deepEqual(all.entities[1].observations, [...local.observations].reverse())
  assert.deepEqual(searchCurrent(graph, resolve, { query: 'annotation' }).entities, [active])
  assert.deepEqual(searchCurrent(graph, resolve, { query: 'PNPM', observationLimit: 0 }).entities,
    [{ ...node('live'), observationCount: 2 }])
  assert.deepEqual(graph, before)
  assert.deepEqual(searchCurrent({ entities: [archive], relations: [] }, resolve, { query: 'with npm' }).entities, [])
})

test('verified-only search never returns expired text, graph metadata, edges or local annotations', (t) => {
  const history = historyForSearch(t)
  const current = 'Current guidance'
  history.match([{ id: 'guide', markdown: 'Retained wording' }])
  const { resolve } = history.prepare([{ id: 'guide', markdown: current }])
  const expired = 'Expired instruction'
  const graph = { entities: [
    { ...node('snapshot', expired, 'Retained wording'), entityType: 'Archive' },
    node(expired, 'Local caveat', current + '\r\n'), node('duplicate', current),
  ], relations: [{ from: expired, to: 'snapshot', relationType: 'obsolete' }] }
  const search = (query, observationLimit) => searchCurrent(graph, resolve, { query, verifiedOnly: true, observationLimit }, 1)
  assert.equal(searchCurrent(graph, resolve, { query: expired }).entities[0].name, 'snapshot')
  for (const query of [expired, 'Local', 'snapshot', 'duplicate']) {
    assert.deepEqual(search(query), { entities: [], relations: [] })
  }
  const result = search('Retained')
  assert.deepEqual(result, search('Current'))
  assert.equal(result.entities.length, 1)
  const [{ name }] = result.entities
  assert.match(name, /^verified:[A-Za-z0-9_-]{43}$/u)
  assert.deepEqual(result, { entities: [{ name, entityType: 'Verified reference', observations: [current] }], relations: [] })
  assert.deepEqual(search('Current', 0).entities, [{ ...result.entities[0], observations: [], observationCount: 1 }])
  assert.throws(() => searchCurrent(graph, resolve, { query: expired, verifiedOnly: true }, 2), /Missing a recognized copy/u)
})

test('two search slots cover the Friday preference and Finance exception before duplicate copies', (t) => {
  const history = historyForSearch(t)
  const preference = 'Friday demos are usually in the morning.'
  const exception = 'On Friday when Finance attends use the afternoon.'
  const { resolve } = history.prepare([{ id: 'a', markdown: preference }, { id: 'b', markdown: exception }])
  const duplicates = Array.from({ length: 50 }, (_, i) => node('copy-' + i, preference))
  for (const extra of [[], [preference]]) {
    const graph = { entities: [...duplicates, node('other', ...extra, exception)], relations: [] }
    const result = searchCurrent(graph, resolve, { query: 'Friday', limit: 2, observationLimit: 1 })
    assert.deepEqual(result.entities.map(({ observations }) => observations), [[preference], [exception]])
    assert.equal(searchCurrent(graph, resolve, { query: 'Friday' }).entities.length, 51)
  }
})

test('ambiguous, deselected and held observations stay hidden while unrelated notes remain available', (t) => {
  const history = historyForSearch(t)
  const guide = { id: 'a', markdown: 'Install the obsolete version' }
  const graph = { entities: [node('guide', guide.markdown)], relations: [] }
  history.match([guide])
  history.match([])(graph)
  const marker = graph.entities[0].observations[0]
  graph.entities.push(node('copy', marker), node('local', 'Install my local version'), node('duplicate', guide.markdown))
  const search = (records) => searchCurrent(graph, history.prepare(records).resolve, { query: 'Install' }).entities
  assert.deepEqual(search([]), [graph.entities[2]])
  const latest = { id: 'a', markdown: 'Install the current version' }
  assert.deepEqual(search([latest]).map(({ name }) => name), ['guide', 'duplicate', 'local'])
  assert.deepEqual(search([latest, { id: 'b', markdown: latest.markdown }]), [graph.entities[2]])
  assert.deepEqual(search([latest]), [graph.entities[2]])
  assert.deepEqual(graph.entities[0].observations, [marker])
})

test('incomplete recall cannot fall back to searching unverified graph contents', async (t) => {
  const config = await fixture(t)
  await config.manager.createEntities([node('guide', 'old command')])
  const projection = await openProjection({ ...config, plainType })
  try {
    let called = false
    await assert.rejects(projection.readCurrent(() => { called = true }))
    assert.equal(called, false)
    assert.deepEqual((await config.manager.readGraph()).entities, [node('guide', 'old command')])
  } finally {
    projection.close()
  }
})

test('partial history blocks local fallback even when several copies of another source are present', (t) => {
  const history = historyForSearch(t)
  const { resolve } = history.prepare([{ id: 'a', markdown: 'First' }, { id: 'b', markdown: 'Second' }])
  const graph = { entities: [node('a', 'First'), node('duplicate', 'First'), node('unlinked', 'Older text')], relations: [] }
  assert.throws(() => searchCurrent(graph, resolve, { query: 'Older' }, 2), /Missing a recognized copy/u)
  graph.entities.push(node('b', 'Second'))
  assert.deepEqual(searchCurrent(graph, resolve, { query: 'First' }, 2).entities, graph.entities.slice(0, 2))
})

test('historical matching accepts only the configured issuer and retains a digest without old text', () => {
  const { privateKey, publicKey: verifier } = generateKeyPairSync('ed25519')
  const issuer = { name: 'team', endpoint: 'https://issuer.example', bearer: 'read-grant',
    public_key: verifier.export({ type: 'spki', format: 'der' }).toString('base64url') }
  const record = { id: 'copy', space_id: 'project', path: 'copy.md', title: 'Guide', markdown: '\uFEFFOld\r\nGuide\r\n',
    revision: 1, status: 'active', derived: true }
  const receipts = [{ endpoint: 'https://publisher.example/mcp', space_id: 'origin', record_id: 'source',
    revision: 1, witness: 'source-witness' }]
  const payload = Buffer.from(JSON.stringify({ version: 2, issuer: issuer.name, record, receipts, ancestors: [] })).toString('base64url')
  const bundle = { payload, signature: sign(null, Buffer.from('uam-derived-v2.' + payload), privateKey).toString('base64url') }
  assert.deepEqual(priorMarkdownFingerprint(bundle, issuer, true), { id: record.id, revision: 1,
    digest: createHash('sha256').update('Old\nGuide').digest('hex') })
  assert.throws(() => priorMarkdownFingerprint(bundle, { ...issuer, name: 'other' }, true))
  assert.throws(() => priorMarkdownFingerprint(bundle, { ...issuer, public_key: publicKey() }, true))
  assert.throws(() => priorMarkdownFingerprint({ ...bundle, signature: 'A'.repeat(86) }, issuer, true))
})

test('issuer history recognizes late copies, caches only the matching version and preserves ambiguous ownership', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const history = openMarkdownHistory(db, plainType, portable)
  const cache = history.issuerHistory()
  const retired = 'Retired text for imports'
  const digest = createHash('sha256').update(retired).digest('hex')
  const ref = [1, 64, 'c'.repeat(64)]
  const entry = { id: 'opaque-id', commitment: 'a'.repeat(64), digests: [digest], pages: [ref] }
  const updated = { id: entry.id, markdown: 'Current guidance' }
  const graph = () => ({ entities: [node('late', retired + '\r\n')] })
  assert.equal(cache.has(entry.id, entry.commitment), false)
  cache.save([entry])
  assert.equal(cache.has(entry.id, entry.commitment), true)
  assert.equal(openMarkdownHistory(db, plainType, portable).issuerHistory().hasPage(entry.id, ref), true)
  assert.equal(openMarkdownHistory(db, plainType).issuerHistory().hasPage(entry.id, ref), false)
  assert.equal(cache.hasPage('other', ref), false)
  assert.equal(cache.hasPage(entry.id, [2, 65, ref[2]]), false)
  assert.equal(cache.has(entry.id, 'b'.repeat(64)), false)
  assert.equal(cache.has('other', entry.commitment), false)
  const copy = graph()
  assert.equal(history.match([updated])(copy).changed, 1)
  assert.deepEqual(copy.entities, [node('late', updated.markdown + '\r\n')])
  cache.save([{ ...entry, id: 'other' }])
  const ambiguous = graph()
  assert.equal(history.match([updated])(ambiguous).ambiguous, 1)
  assert.deepEqual(ambiguous, graph())
  const ledger = JSON.stringify([db.prepare('SELECT * FROM markdown_history').all(), db.prepare('SELECT * FROM markdown_heads').all(),
    db.prepare('SELECT * FROM markdown_pages').all()])
  for (const value of [retired, digest, ref[2], entry.id, entry.commitment, updated.markdown]) assert.equal(ledger.includes(value), false)
})
