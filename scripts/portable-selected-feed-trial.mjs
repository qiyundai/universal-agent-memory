import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { derivedCommitment, issuerFingerprint, verifyDerived } from './portable-attestations.mjs'
import { verifyRevisionCheckpoint, verifyRevisionWitness } from './portable-revision-proof.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { openRevisionWitnessService } from './portable-signed-service.mjs'
import { callPortablePublisher, openPortablePublisher } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { bundle: { type: 'string', default: '.generated/build' },
  'legacy-bundle': { type: 'string' } } })
const invoke = promisify(execFile)
const host = fileURLToPath(new URL('./portable-signed-host.mjs', import.meta.url))
const noiseCount = 401
const missingIds = (count, prefix = '00000000-0000-4000-8000-') =>
  Array.from({ length: count }, (_, index) => prefix + index.toString(16).padStart(12, '0'))

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-selected-feed-'))

function readDatabase(file, action, readOnly = true) {
  const db = new DatabaseSync(file, { readOnly })
  try {
    return action(db)
  } finally {
    db.close()
  }
}

function feedResult(body, contentType) {
  const text = body.toString('utf8')
  const serialized = contentType?.includes('text/event-stream')
    ? text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : text
  return JSON.parse(serialized).result?.structuredContent
}

function isFeedRequest({ tool }) {
  return tool === 'read_memory_changes' || tool === 'read_memory_change_groups'
}

function feedPages(trace) {
  return trace.flatMap(({ tool, ids, groups, page }) => {
    if (tool === 'read_memory_changes') return Array.isArray(page?.changes) ? [{ ids, page }] : []
    if (tool !== 'read_memory_change_groups' || !Array.isArray(page?.groups)) return []
    assert.equal(page.groups.length, groups.length)
    return page.groups.flatMap((entry, index) =>
      Array.isArray(entry?.changes) ? [{ ids: groups[index].record_ids, page: entry }] : [])
  })
}

async function openTrial(bundle, name, requestLimit, { ordinaryFeed = false } = {}) {
  const layout = join(directory, name)
  await mkdir(layout, { recursive: true })
  const publisher = await openPortablePublisher(bundle, undefined, { requestLimit })
  const { fixture, worker } = publisher
  const signing = { issuer: 'selected-feed-trial', ...generateKeyPairSync('ed25519') }
  const witnessKeys = generateKeyPairSync('ed25519')
  const issuerKey = issuerFingerprint(signing.publicKey)
  const readToken = randomBytes(32).toString('base64url')
  const checkpointToken = randomBytes(32).toString('base64url')
  const issuerFile = join(layout, 'issuer.sqlite')
  const stateFile = join(layout, 'publication.sqlite')
  const config = join(layout, 'issuer.json')
  let bucket = 1
  let trace = []
  let service
  const proxy = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST')
      assert.equal(request.url, '/mcp')
      const parts = []
      for await (const part of request) parts.push(part)
      const body = Buffer.concat(parts)
      const input = JSON.parse(body)
      const { params: { name: tool, arguments: args } } = input
      let forwarded = body
      if (ordinaryFeed && tool === 'read_memory_changes' && Object.hasOwn(args, 'record_ids')) {
        const ordinary = { ...args }
        delete ordinary.record_ids
        forwarded = JSON.stringify({ ...input, params: { ...input.params, arguments: ordinary } })
      }
      const headers = new Headers({ 'CF-Connecting-IP': '192.0.2.' + bucket })
      for (const header of ['authorization', 'content-type', 'accept']) headers.set(header, request.headers[header])
      const remote = await worker.fetch(publisher.endpoint, { method: 'POST', headers, body: forwarded })
      const reply = Buffer.from(await remote.arrayBuffer())
      const contentType = remote.headers.get('content-type')
      const retryAfter = remote.headers.get('retry-after')
      const digestCheck = tool === 'check_memory_revisions' && args.include_body_digests === true && !Object.hasOwn(args, 'known_revisions')
      trace.push({ tool, status: remote.status, ids: args.record_ids, groups: args.groups, after: args.after,
        page: isFeedRequest({ tool }) && remote.ok ? feedResult(reply, contentType) : undefined,
        digestVerified: digestCheck && remote.ok && feedResult(reply, contentType)?.includes_body_digests === true })
      if (contentType) response.setHeader('content-type', contentType)
      if (retryAfter) response.setHeader('retry-after', retryAfter)
      response.writeHead(remote.status).end(reply)
    } catch {
      trace.push({ status: 502 })
      response.writeHead(502).end()
    }
  })
  try {
    const witness = new PortableRevisionWitness({ file: join(layout, 'witness.sqlite'), privateKey: witnessKeys.privateKey,
      issuers: { [signing.issuer]: signing.publicKey } })
    service = await openRevisionWitnessService(witness, { readToken, checkpointToken })
    await new Promise((ready, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', ready))
    const endpoint = `http://127.0.0.1:${proxy.address().port}/mcp`
    await writeFile(join(layout, 'issuer.pem'), signing.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
    const owner = (tool, args) => callPortablePublisher(worker, fixture.clients.owner, tool, args)
    const reader = (tool, args) => callPortablePublisher(worker, fixture.clients.reader, tool, args)
    return {
      endpoint, fixture, db: publisher.db, owner, reader,
      async create(name) {
        const markdown = `Original selected-feed fixture note ${name}.`
        const note = await owner('create_memory', { space_id: fixture.space, path: `selected-feed/${name}.md`,
          title: name, type: 'note', markdown })
        return { ...note, markdown }
      },
      async edit(note, markdown) {
        const edited = await owner('update_memory', { record_id: note.id, expected_revision: note.revision, patch: { markdown } })
        assert.equal(edited.revision, note.revision + 1)
        return { ...note, markdown, revision: edited.revision }
      },
      async run(ids) {
        bucket++
        trace = []
        if (existsSync(issuerFile)) {
          readDatabase(issuerFile, (db) => db.prepare('UPDATE receiver_source_pacing SET retry_at = 0 WHERE retry_at > 0').run(), false)
        }
        await writeFile(config, JSON.stringify({ role: 'issuer', port: 0, database: 'issuer.sqlite', issuer: signing.issuer,
          signingKeyFile: 'issuer.pem', source: { endpoint, spaceId: fixture.space, tokenEnv: 'PORTABLE_SELECTED_SOURCE' },
          readers: [{ tokenEnv: 'PORTABLE_SELECTED_READ', principal: 'fixture' }],
          publication: { stateFile: 'publication.sqlite', sourceRecordIds: ids,
            witnesses: [{ endpoint: new URL('/checkpoint', service.endpoint).href, tokenEnv: 'PORTABLE_SELECTED_WRITE' }] } }))
        const { stdout } = await invoke(process.execPath, [host, 'reconcile', config], { windowsHide: true, timeout: 30_000,
          env: { ...process.env, PORTABLE_SELECTED_SOURCE: fixture.clients.reader.token, PORTABLE_SELECTED_READ: readToken,
            PORTABLE_SELECTED_WRITE: checkpointToken } })
        assert.ok(trace.every(({ status }) => status !== 502), 'The fixture proxy failed while transporting a native request.')
        return { result: JSON.parse(stdout), trace }
      },
      work(id) {
        return readDatabase(stateFile, (db) => db.prepare('SELECT * FROM publication_work WHERE source_id = ?').get(id))
      },
      async verify(note, revision) {
        const row = this.work(note.id)
        assert.equal(row?.revision, revision)
        const saved = readDatabase(issuerFile, (db) => db.prepare(
          'SELECT payload, signature FROM receiver_published_bundles WHERE issuer = ? AND record_id = ?').get(signing.issuer, row.record_id))
        const bundle = verifyDerived(saved, signing.publicKey)
        assert.equal(bundle?.issuer, signing.issuer)
        assert.equal(bundle.record.id, row.record_id)
        assert.equal(bundle.record.revision, revision)
        assert.equal(bundle.record.markdown, note.markdown)
        assert.deepEqual(bundle.receipts.map(({ endpoint, space_id, record_id, revision }) => ({ endpoint, space_id, record_id, revision })),
          [{ endpoint, space_id: fixture.space, record_id: note.id, revision: note.revision }])
        const floor = { record_id: row.record_id, revision, commitment: derivedCommitment(bundle) }
        const checkpoint = verifyRevisionCheckpoint({ payload: row.payload, signature: row.signature }, signing.publicKey)
        assert.deepEqual(checkpoint?.records, [floor])
        const acks = readDatabase(stateFile, (db) => db.prepare('SELECT checkpoint_key FROM publication_acks WHERE source_id = ?')
          .all(note.id).map(({ checkpoint_key }) => checkpoint_key))
        assert.deepEqual(acks, [row.checkpoint_key])
        const nonce = randomBytes(16).toString('hex')
        const reply = await fetch(new URL('/check', service.endpoint), { method: 'POST', redirect: 'error',
          signal: AbortSignal.timeout(5000), headers: { Authorization: `Bearer ${readToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ issuer: signing.issuer, issuer_key: issuerKey, nonce, record_ids: [row.record_id] }) })
        assert.equal(reply.status, 200)
        const proof = verifyRevisionWitness(await reply.json(), witnessKeys.publicKey)
        assert.deepEqual([proof?.version, proof?.issuer, proof?.issuer_key, proof?.nonce], [2, signing.issuer, issuerKey, nonce])
        assert.deepEqual(proof.records, [{ ...floor, conflict: false }])
        return row.record_id
      },
      async close() {
        await Promise.all([service.close(), publisher.close(), new Promise((done) => proxy.close(done))])
      },
    }
  } catch (error) {
    await Promise.all([service?.close(), publisher.close(), new Promise((done) => proxy.close(done))])
    throw error
  }
}

function summary(trace, selectedId) {
  const feed = trace.filter(isFeedRequest)
  const logicalPages = feedPages(feed)
  const selectedChecks = trace.filter(({ tool, ids }) => tool === 'check_memory_revisions' && ids?.includes(selectedId))
  return { requests: trace.length, feedRequests: feed.length, logicalFeedPages: logicalPages.length,
    groupedFeedRequests: feed.filter(({ tool }) => tool === 'read_memory_change_groups').length,
    filteredReplies: logicalPages.filter(({ page }) => Array.isArray(page.record_ids)).length,
    returnedNotices: logicalPages.reduce((count, { page }) => count + page.changes.length, 0),
    selectedNotices: logicalPages.flatMap(({ page }) => page.changes).filter(({ record_id }) => record_id === selectedId).length,
    selectedChecks: selectedChecks.length, selectedDigestChecks: selectedChecks.filter(({ digestVerified }) => digestVerified).length,
    rateLimited: trace.filter(({ status }) => status === 429).length }
}

async function noisyCorrection(bundle, legacy) {
  const trial = await openTrial(bundle, legacy ? 'legacy' : 'current', 30)
  try {
    const target = await trial.create('target')
    const seeded = await trial.run([target.id])
    assert.equal(seeded.result.published, 1)
    assert.equal(seeded.result.acknowledged, 1)
    const originId = await trial.verify(target, 1)
    const selected = [...missingIds(160), target.id].sort()
    let enrollment = await trial.run(selected)
    for (let attempt = 0; attempt < 3 && trial.work(target.id).requested > trial.work(target.id).completed; attempt++) {
      enrollment = await trial.run(selected)
    }
    assert.equal(enrollment.result.sourceComplete, true)
    assert.equal(enrollment.result.pendingPublications, 160)
    assert.equal(await trial.verify(target, 1), originId)
    const { space, stateId } = trial.fixture
    const origin = await trial.reader('read_memory_changes', { space_id: space })
    const current = await trial.db.prepare('SELECT revision FROM records WHERE id = ?').bind(stateId).first()
    for (let start = 0; start < noiseCount; start += 32) {
      const changes = Array.from({ length: Math.min(32, noiseCount - start) }, (_, offset) =>
        trial.db.prepare('UPDATE records SET revision = revision + 1, updated_at = ?, markdown = ? WHERE id = ? AND revision = ?')
          .bind(new Date().toISOString(), `Unselected synthetic event ${start + offset}.`, stateId, current.revision + start + offset))
      assert.ok((await trial.db.batch(changes)).every(({ meta }) => meta.changes > 0))
    }
    const changed = await trial.edit(target, 'This correction follows 401 unrelated events in the same source journal.')
    const probe = await trial.reader('read_memory_changes', { space_id: space, after: origin.cursor, limit: 40, record_ids: [target.id] })
    if (legacy) {
      assert.equal(Object.hasOwn(probe, 'record_ids'), false)
      assert.equal(probe.changes.length, 40)
      assert.ok(probe.changes.every(({ record_id }) => record_id === stateId))
    } else {
      assert.deepEqual(probe.record_ids, [target.id])
      assert.deepEqual(probe.changes, [{ record_id: target.id, revision: changed.revision }])
      assert.equal(probe.cursor, probe.through)
    }

    const first = await trial.run(selected)
    const firstWire = summary(first.trace, target.id)
    if (!legacy) {
      const announced = feedPages(first.trace).filter(({ page }) => page.changes.some(({ record_id }) => record_id === target.id))
      assert.ok(announced.length > 0)
      for (const { ids, page } of announced) assert.deepEqual(page.record_ids, ids)
      assert.equal(first.result.sourceComplete, true)
      assert.equal(first.result.published, 1)
      assert.equal(first.result.acknowledged, 1)
      assert.equal(first.result.pendingPublications, 160)
      assert.equal(firstWire.returnedNotices, 1)
      assert.ok(firstWire.selectedDigestChecks <= 1)
      assert.equal(firstWire.selectedChecks, 4 - firstWire.selectedDigestChecks)
      assert.equal(await trial.verify(changed, 2), originId)
      return { first: { result: first.result, wire: firstWire, witnessedRevision: 2 }, unfilteredEchoOmitted: false }
    }

    assert.equal(first.result.sourceComplete, false)
    assert.equal(first.result.published, 0)
    assert.equal(first.result.acknowledged, 0)
    assert.equal(firstWire.selectedNotices, 0)
    assert.equal(firstWire.selectedChecks, 0)
    assert.equal(firstWire.filteredReplies, 0)
    assert.equal(await trial.verify(target, 1), originId)
    const second = await trial.run(selected)
    const secondWire = summary(second.trace, target.id)
    assert.equal(second.result.sourceComplete, true)
    assert.equal(second.result.published, 1)
    assert.equal(second.result.acknowledged, 1)
    assert.equal(secondWire.filteredReplies, 0)
    assert.ok(secondWire.selectedNotices > 0)
    assert.equal(await trial.verify(changed, 2), originId)
    return { first: { result: first.result, wire: firstWire, witnessedRevision: 1 },
      resumed: { result: second.result, wire: secondWire, witnessedRevision: 2 }, unfilteredEchoOmitted: true }
  } finally {
    await trial.close()
  }
}

function groupsFor(trace, selected) {
  const found = feedPages(trace).filter(({ page }) => Array.isArray(page.record_ids))
  const groups = new Map()
  const allowed = new Set(selected)
  for (const { ids, page } of found) {
    assert.deepEqual(page.record_ids, ids)
    assert.ok(ids.length > 0 && ids.length <= 256)
    assert.ok(ids.every((id) => allowed.has(id)))
    groups.set(JSON.stringify(ids), ids)
  }
  assert.equal(groups.size, 2)
  const combined = [...groups.values()].flat()
  assert.equal(new Set(combined).size, combined.length)
  assert.deepEqual(combined.toSorted(), selected.toSorted())
  return [...groups.values()]
}

async function regroup() {
  const trial = await openTrial(values.bundle, 'groups', 1000)
  try {
    const [left, right] = [await trial.create('left'), await trial.create('right')].sort((a, b) => a.id.localeCompare(b.id))
    const addition = await trial.create('addition')
    const filler = [...missingIds(255), ...missingIds(2, 'ffffffff-ffff-4fff-bfff-')]
    const selected = [...filler, left.id, right.id].sort()
    assert.ok(selected.indexOf(left.id) < 256 && selected.indexOf(right.id) >= 256)
    const seeded = await trial.run(selected)
    assert.equal(seeded.result.sourceComplete, true)
    assert.equal(seeded.result.acknowledged, 2)
    const leftOrigin = await trial.verify(left, 1)
    const rightOrigin = await trial.verify(right, 1)

    const correctedLeft = await trial.edit(left, 'Correction in the first selected group.')
    const correctedRight = await trial.edit(right, 'Correction in the second selected group.')
    const correctedAddition = await trial.edit(addition, 'This edit occurs before its source record is selected.')
    const corrected = await trial.run(selected)
    assert.equal(corrected.result.sourceComplete, true)
    assert.equal(corrected.result.acknowledged, 2)
    const groups = groupsFor(corrected.trace, selected)
    assert.notDeepEqual(groups.find((ids) => ids.includes(left.id)), groups.find((ids) => ids.includes(right.id)))
    assert.equal(summary(corrected.trace, left.id).selectedNotices, 1)
    assert.equal(summary(corrected.trace, right.id).selectedNotices, 1)
    assert.equal(summary(corrected.trace, addition.id).selectedNotices, 0)
    assert.equal(summary(corrected.trace, addition.id).selectedChecks, 0)
    assert.equal(trial.work(addition.id), undefined)
    assert.equal(await trial.verify(correctedLeft, 2), leftOrigin)
    assert.equal(await trial.verify(correctedRight, 2), rightOrigin)

    const replacement = [...filler, right.id, addition.id].sort()
    await trial.edit(correctedLeft, 'Further edit for a source no longer selected.')
    const newerRight = await trial.edit(correctedRight, 'A retained source advances during reselection.')
    const reopened = await trial.run(replacement)
    assert.equal(reopened.result.sourceComplete, true)
    assert.equal(reopened.result.acknowledged, 2)
    groupsFor(reopened.trace, replacement)
    assert.equal(summary(reopened.trace, left.id).selectedNotices, 0)
    assert.equal(summary(reopened.trace, left.id).selectedChecks, 0)
    assert.equal(await trial.verify(correctedLeft, 2), leftOrigin)
    assert.equal(await trial.verify(newerRight, 3), rightOrigin)
    await trial.verify(correctedAddition, 1)
    return { ids: selected.length, groupSizes: groups.map((ids) => ids.length).sort((a, b) => b - a),
      acrossGroups: corrected.result, acrossGroupsWire: summary(corrected.trace, left.id),
      afterReselection: reopened.result, afterReselectionWire: summary(reopened.trace, right.id),
      priorUnselectedEditPublishedAfterSelection: true }
  } finally {
    await trial.close()
  }
}

async function ordinaryCompatibility() {
  const trial = await openTrial(values.bundle, 'ordinary', 60, { ordinaryFeed: true })
  try {
    const selected = await trial.create('ordinary-selected')
    const other = await trial.create('ordinary-unselected')
    const seeded = await trial.run([selected.id])
    assert.equal(seeded.result.acknowledged, 1)
    const originId = await trial.verify(selected, 1)
    await trial.edit(other, 'This unrelated source is visible on the ordinary feed.')
    const changed = await trial.edit(selected, 'The scoped publisher accepts an ordinary feed and finds this correction.')
    const resumed = await trial.run([selected.id])
    const feeds = feedPages([...seeded.trace, ...resumed.trace])
    assert.ok(feeds.some(({ ids }) => ids?.includes(selected.id)))
    assert.ok(feeds.every(({ page }) => !Object.hasOwn(page, 'record_ids')))
    assert.ok(feedPages(resumed.trace).some(({ page }) => page.changes.some(({ record_id }) => record_id === other.id)))
    assert.equal(summary(resumed.trace, other.id).selectedChecks, 0)
    assert.equal(resumed.result.sourceComplete, true)
    assert.equal(resumed.result.acknowledged, 1)
    assert.equal(await trial.verify(changed, 2), originId)
    return { successfulOldShapedReply: true, unrelatedNoticeWithoutBodyFetch: true, witnessedRevision: 2 }
  } finally {
    await trial.close()
  }
}

const current = await noisyCorrection(values.bundle, false)
const grouped = await regroup()
const ordinary = await ordinaryCompatibility()
const legacy = values['legacy-bundle'] ? await noisyCorrection(values['legacy-bundle'], true) : undefined
const evidence = { passed: true, unrelatedEvents: noiseCount, selectedRetries: 160, sourceQuota: 30, current, grouped, ordinary, legacy }
const output = join(directory, 'evidence.json')
await writeFile(output, JSON.stringify(evidence, null, 2) + '\n')
console.log(JSON.stringify({ evidence: output, ...evidence }))
