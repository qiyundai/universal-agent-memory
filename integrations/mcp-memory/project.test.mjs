import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { link, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { KnowledgeGraphManager } from '@modelcontextprotocol/server-memory/dist/index.js'
import { openProjection, updateGraph } from './project.mjs'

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
