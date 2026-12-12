import assert from 'node:assert/strict'
import { test } from 'node:test'
import { callPortablePublisher, openPortablePublisher } from '../scripts/portable-trial-fixture.mjs'

const endpoint = 'https://memory.test/mcp'

function result({ error, result: response }) {
  assert.equal(error, undefined)
  assert.equal(response?.isError, false)
  return response.structuredContent
}

test('selected source feed freezes exact scoped pages and preserves the legacy unfiltered shape', async (t) => {
  const publisher = await openPortablePublisher('.generated/build')
  t.after(() => publisher.close())
  const { fixture, worker, db } = publisher
  const owner = (tool, args) => callPortablePublisher(worker, fixture.clients.owner, tool, args)
  const create = (name, client = fixture.clients.owner) => callPortablePublisher(worker, client, 'create_memory',
    { space_id: client.scope, path: `selected-feed/${name}.md`, title: name, type: 'note', markdown: name })
  const edit = ({ id, revision }, markdown) => owner('update_memory', { record_id: id, expected_revision: revision, patch: { markdown } })
  const page = async (args = {}, client = fixture.clients.reader) => {
    const reply = await worker.fetch(endpoint, { method: 'POST',
      headers: { Authorization: `Bearer ${client.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_memory_changes',
        arguments: { space_id: fixture.space, ...args } } }) })
    assert.equal(reply.status, 200)
    const body = await reply.text()
    const wire = reply.headers.get('content-type')?.includes('text/event-stream')
      ? body.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : body
    const envelope = JSON.parse(wire)
    assert.equal(envelope.id, 1)
    return envelope
  }
  const a = await create('selected-a')
  const b = await create('selected-b')
  const noise = await create('unrelated')
  const foreign = await create('foreign', fixture.clients.outsider)
  const ids = [a.id, b.id].sort()
  const requestIds = [ids[1], ids[0], ids[1]]
  const anchor = result(await page())
  assert.deepEqual(anchor, { changes: [], cursor: anchor.cursor, through: anchor.cursor, has_more: false })
  assert.deepEqual(result(await page({ record_ids: requestIds })), { ...anchor, record_ids: ids })
  assert.deepEqual(result(await page({ record_ids: Array(256).fill(a.id) })), { ...anchor, record_ids: [a.id] })

  const noiseFirst = await edit(noise, 'Before the selected changes.')
  const changedA = await edit(a, 'First selected revision.')
  const noiseSecond = await edit({ ...noise, revision: noiseFirst.revision }, 'Between selected changes.')
  const changedB = await edit(b, 'Second selected revision.')
  const destination = 'http://localhost'
  const deleted = await worker.fetch(destination + '/vault/action', { method: 'POST', redirect: 'manual',
    headers: { Origin: destination, Cookie: `uam_trial=${fixture.clients.owner.token}` },
    body: new URLSearchParams({ intent: 'delete', record: a.id, space: fixture.space,
      revision: String(changedA.revision), confirmed: 'yes' }) })
  assert.equal(deleted.status, 303)
  await edit({ ...noise, revision: noiseSecond.revision }, 'After the selected deletion.')
  const through = result(await page()).cursor

  const first = result(await page({ after: anchor.cursor, record_ids: requestIds, limit: 1, witness: anchor.cursor }))
  const selectedPosition = await db.prepare('SELECT portable_cursor FROM changes WHERE space_id = ? AND record_id = ? AND revision = ?')
    .bind(fixture.space, a.id, changedA.revision).first()
  assert.deepEqual(first, { changes: [{ record_id: a.id, revision: changedA.revision }], cursor: selectedPosition.portable_cursor,
    through, has_more: true, record_ids: ids })
  const later = await edit({ ...b, revision: changedB.revision }, 'This edit belongs to the next window.')

  const second = result(await page({ after: first.cursor, through, record_ids: ids, limit: 1 }))
  assert.deepEqual(second.changes, [{ record_id: b.id, revision: changedB.revision }])
  assert.equal(second.through, through)
  assert.equal(second.has_more, true)
  const last = result(await page({ after: second.cursor, through, record_ids: ids, limit: 1 }))
  assert.deepEqual(last, { changes: [{ record_id: a.id, revision: changedA.revision + 1 }], cursor: through, through,
    has_more: false, record_ids: ids })
  const next = result(await page({ after: last.cursor, record_ids: ids }))
  assert.deepEqual(next.changes, [{ record_id: b.id, revision: later.revision }])
  assert.equal(next.cursor, next.through)

  const noMatches = result(await page({ after: anchor.cursor, through, record_ids: [foreign.id], limit: 1 }))
  assert.deepEqual(noMatches, { changes: [], cursor: through, through, has_more: false, record_ids: [foreign.id] })
  const retained = result(await page({ after: null, through, record_ids: [a.id] }))
  assert.deepEqual(retained.changes, [1, changedA.revision, changedA.revision + 1].map((revision) => ({ record_id: a.id, revision })))
  assert.equal(retained.cursor, through)
  const unfiltered = result(await page({ after: anchor.cursor, through }))
  assert.equal(unfiltered.changes.length, 6)
  assert.equal(Object.hasOwn(unfiltered, 'record_ids'), false)

  const foreignCursor = result(await page({ space_id: fixture.privateSpace }, fixture.clients.outsider)).cursor
  for (const args of [{ after: foreignCursor }, { after: anchor.cursor, through: foreignCursor }, { witness: foreignCursor }]) {
    const { result: failure } = await page({ ...args, record_ids: ids })
    assert.equal(failure?.isError, true)
    assert.equal(failure.structuredContent.code, 'cursor_reset_required')
    assert.equal(Object.hasOwn(failure.structuredContent, 'record_ids'), false)
  }
  const { result: denied } = await page({ space_id: fixture.privateSpace, record_ids: ids })
  assert.equal(denied?.isError, true)
  assert.equal(denied.structuredContent.code, 'not_found')

  for (const record_ids of [[], ['invalid'], Array(257).fill(a.id)]) {
    const invalid = await page({ after: anchor.cursor, record_ids })
    assert.ok(invalid.error || invalid.result?.isError)
    assert.equal(invalid.result?.structuredContent?.changes, undefined)
  }
  const incompatible = await page({ after: anchor.cursor, record_ids: ids, pipeline: { record_ids: [a.id], known_revisions: [] } })
  assert.ok(incompatible.error || incompatible.result?.isError)
  assert.equal(incompatible.result?.structuredContent?.changes, undefined)
})
