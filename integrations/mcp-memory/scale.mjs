import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { KnowledgeGraphManager } from '@modelcontextprotocol/server-memory/dist/index.js'
import { withMarkdownHistory } from './plain.mjs'
import { saveChanges, updateGraph } from './project.mjs'
import { searchCurrent } from './search.mjs'

const directory = await mkdtemp(join(tmpdir(), 'uam-graph-scale-'))
const graph = new KnowledgeGraphManager(join(directory, 'mixed.jsonl'))
const dedicated = new KnowledgeGraphManager(join(directory, 'dedicated.jsonl'))
const file = join(directory, 'history.sqlite')
const type = 'Synced reference'
const copies = 5000
const windows = (text) => '\uFEFF' + text.replaceAll('\n', '\r\n') + '\r\n'
const records = (revision) => Array.from({ length: 100 }, (_, i) => {
  const id = 'guide-' + String(i).padStart(3, '0')
  return { id, revision, title: id, markdown: id + '\n\nUse version ' + revision + ' for this project.' }
})

async function refresh(selection, expected) {
  const begin = performance.now()
  const { changes } = await withMarkdownHistory(file, 'local', type, async () => ({ records: selection }),
    (replace) => saveChanges(graph, replace), { portableText: true })
  const elapsedMs = Math.round(performance.now() - begin)
  assert.deepEqual(changes, { matched: copies, changed: expected, held: 0, ambiguous: 0 })
  return { ...changes, elapsedMs }
}

async function measure() {
  const db = new DatabaseSync(file)
  try {
    db.exec("CREATE TABLE projection (slot INTEGER, identity TEXT); INSERT INTO projection VALUES (1, 'local')")
  } finally {
    db.close()
  }
  const [original, corrected, latest] = [1, 2, 3].map(records)
  const entities = Array.from({ length: 50000 }, (_, i) => {
    const text = windows(original[i % original.length].markdown)
    if (i < copies) return { name: 'archive-' + i, entityType: 'Archive', observations: [text] }
    if (i < 2 * copies) return { name: 'import-' + i, entityType: type, observations: [text] }
    const local = i < 3 * copies ? text + 'Keep my local change.' : 'Unrelated note ' + i
    return { name: 'local-' + i, entityType: type, observations: [local] }
  })
  await graph.createEntities(entities)
  const initial = await refresh(original, 0)
  const first = await refresh(corrected, copies)
  const second = await refresh(latest, copies)
  const saved = await stat(graph.memoryFilePath, { bigint: true })
  const quiet = await refresh(latest, 0)
  assert.equal((await stat(graph.memoryFilePath, { bigint: true })).mtimeNs, saved.mtimeNs)
  const after = await graph.readGraph()
  assert.equal(after.entities.length, entities.length)
  for (const [i, entity] of after.entities.entries()) {
    const prior = entities[i]
    if (prior.name.startsWith('import-')) {
      assert.deepEqual(entity, { ...prior, observations: [windows(latest[i % latest.length].markdown)] })
    } else assert.deepEqual(entity, prior)
  }

  const target = latest[0]
  const rank = copies / latest.length + 1
  const hits = await graph.searchNodes(target.id, { limit: rank })
  assert.equal(hits.entities.length, rank)
  assert.ok(hits.entities.slice(0, -1).every((entity) => entity.entityType === 'Archive'))
  assert.deepEqual(hits.entities.at(-1).observations, [windows(target.markdown)])
  const begin = performance.now()
  const { changes: bounded } = await withMarkdownHistory(file, 'local', type, async () => ({ records: latest }),
    async (_, resolve) => searchCurrent(await graph.readGraph(), resolve, { query: target.id, limit: 1, observationLimit: 1 }),
    { portableText: true })
  const searchMs = Math.round(performance.now() - begin)
  assert.equal(bounded.entities.length, 1)
  assert.deepEqual(bounded.entities[0].observations, [windows(target.markdown)])
  assert.equal((await stat(graph.memoryFilePath, { bigint: true })).mtimeNs, saved.mtimeNs)
  for (const selection of [original, corrected, latest]) {
    assert.equal(await updateGraph(dedicated, 'uam:trial:', selection), selection.length)
  }
  const current = await dedicated.searchNodes(target.id, { limit: 1 })
  assert.equal(current.entities.length, 1)
  assert.equal(JSON.parse(current.entities[0].observations[0].slice(6)).markdown, target.markdown)
  return { scope: 'synthetic local writes, stock and bounded searches, excluding verification and network',
    entities: entities.length, sources: latest.length, archives: copies, edited: copies, eligibleCopies: copies,
    graphBytes: Number(saved.size), initial, first, second, quiet,
    archiveFirstSearch: { query: target.id, firstCorrectedRank: rank, dedicatedGraphRank: 1, boundedRank: 1, searchMs } }
}

try {
  console.log(JSON.stringify(await measure()))
} finally {
  await rm(directory, { recursive: true, force: true })
}
