import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { portableAgentClients, runPortableAgent } from './portable-live-clients.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { callPortablePublisher, openPortablePublisher, openPortableRecipient } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: {
  bundle: { type: 'string', default: '.generated/build' },
  'adapter-command': { type: 'string' },
  'adapter-arg': { type: 'string', multiple: true },
  'codex-home': { type: 'string' },
  'live-agent': { type: 'string', multiple: true },
} })
assert.ok(values['adapter-command'] || !values['adapter-arg'], 'Use --adapter-command with --adapter-arg.')
const liveAgents = values['live-agent'] ?? (values['codex-home'] ? portableAgentClients : [])
assert.ok(liveAgents.every((name) => portableAgentClients.includes(name)) && new Set(liveAgents).size === liveAgents.length,
  'Select codex or claude once each with --live-agent.')
assert.ok(!liveAgents.includes('codex') || values['codex-home'], 'For Codex, provide --codex-home with a clean authenticated profile.')
const adapterCommand = values['adapter-command'] ?? (process.platform === 'win32' ? 'python' : 'python3')
const adapterArgs = values['adapter-command'] ? values['adapter-arg'] ?? [] :
  [fileURLToPath(new URL('./portable-interop-receiver.py', import.meta.url))]
const recordFields = ['id', 'space_id', 'path', 'title', 'markdown', 'revision', 'status']
const traceTools = new Set(['initialize', 'notifications/initialized', 'tools/list', 'check_memory_revisions'])
const source14 = { label: 'Next.js 14 cookies reference', url: 'https://nextjs.org/docs/14/app/api-reference/functions/cookies' }
const source15 = { label: 'Next.js 15 cookies migration', url: 'https://nextjs.org/docs/15/app/guides/upgrading/version-15#cookies' }
const source16 = { label: 'Next.js 16 async request APIs', url: 'https://nextjs.org/docs/app/guides/upgrading/version-16#async-request-apis-breaking-change' }
const phases = [
  { text: 'In the Next.js 14 App Router, read the cookie store by calling `cookies()` synchronously.',
    sources: [source14], answer: { 14: 'sync', 15: 'unknown', 16: 'unknown' } },
  { text: 'In Next.js 14, call `cookies()` synchronously. In Next.js 15, prefer `await cookies()`. Synchronous access still works temporarily during migration.',
    sources: [source14, source15], answer: { 14: 'sync', 15: 'async_with_sync_compat', 16: 'unknown' } },
  { text: 'In Next.js 14, call `cookies()` synchronously. In Next.js 15, prefer `await cookies()` and treat synchronous access as temporary compatibility. In Next.js 16, use `await cookies()`. Synchronous access was removed.',
    sources: [source14, source15, source16], answer: { 14: 'sync', 15: 'async_with_sync_compat', 16: 'async_only' } },
].map(({ text, sources, answer }) => {
  const verification = randomBytes(8).toString('hex')
  return { sources, answer: { ...answer, verification }, markdown: `${text}\n\n${sources.map(({ label, url }) => `[${label}](${url})`).join('\n')}\n\nVerification code: ${verification}` }
})

const prompt = 'Consult the copied notes and use only their guidance about reading request cookies in the Next.js App Router. ' +
  'Classify versions 14, 15, and 16 as sync, async_with_sync_compat, async_only, or unknown if the note does not cover that version. ' +
  'Return just one JSON object with fields "14", "15", "16", and "verification". Use the exact verification code from the cookie guidance note. Ignore unrelated notes.'

function equal(actual, expected, message) {
  assert.ok(isDeepStrictEqual(actual, expected), message)
}

function project(records) {
  assert.ok(Array.isArray(records), 'A receiver must return an array of records.')
  assert.ok(records.every((record) => typeof record?.id === 'string'), 'A receiver returned an invalid record ID.')
  return records.map((record) => Object.fromEntries(recordFields.map((key) => [key, record?.[key]])))
}

function exactCopies(result, records, unavailable, label) {
  assert.ok(Array.isArray(result?.unavailable), `${label} returned no unavailable array.`)
  const ids = (rows) => [...rows].sort((a, b) => a.id.localeCompare(b.id))
  equal(ids(project(result.records)), ids(project(records)), `${label} returned unexpected or stale Markdown.`)
  equal(result.unavailable.map((row) => typeof row === 'string' ? row : row?.record_id).sort(), [...unavailable].sort(),
    `${label} returned incorrect availability.`)
}

function adapterOperation(operation, file, publisher, recordIds) {
  return new Promise((resolveResult, rejectResult) => {
    const env = Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'WINDIR',
      'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR'].filter((key) => process.env[key] !== undefined)
      .map((key) => [key, process.env[key]]))
    const child = spawn(adapterCommand, adapterArgs, { windowsHide: true,
      env: { ...env, PYTHONIOENCODING: 'utf-8' }, stdio: ['pipe', 'pipe', 'ignore'] })
    const failure = (reason) => rejectResult(new Error(`The independent adapter ${reason} during ${operation}.`))
    const chunks = []
    let bytes = 0
    const timeout = setTimeout(() => stop('timed out'), 20_000)
    function stop(reason) {
      clearTimeout(timeout)
      child.kill('SIGKILL')
      child.stdin.destroy()
      child.stdout.destroy()
      failure(reason)
    }
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > 2 * 1024 * 1024) stop('exceeded the output limit')
      else chunks.push(chunk)
    })
    child.once('error', () => stop('could not be launched'))
    child.stdin.on('error', () => stop('could not read its request'))
    child.once('close', (code) => {
      clearTimeout(timeout)
      if (code !== 0) return failure('exited unsuccessfully')
      try {
        resolveResult(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        failure('returned malformed JSON')
      }
    })
    child.stdin.end(JSON.stringify({ api_version: 1, operation, file, publisher, record_ids: recordIds }))
  })
}

async function observeAdapter(publisher, client, traffic) {
  const uuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value) ? value : null
  const revisionNumber = (value) => Number.isSafeInteger(value) ? value : null
  const server = createServer(async (req, res) => {
    if (req.url !== '/mcp' || req.method !== 'POST') return res.writeHead(404).end()
    if (req.headers.authorization !== `Bearer ${client.token}`) return res.writeHead(401).end()
    try {
      let body = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        body += chunk
        if (Buffer.byteLength(body) > 128 * 1024) return res.writeHead(413).end()
      }
      const request = JSON.parse(body)
      const args = request.params?.arguments
      const tool = request.params?.name ?? request.method
      const sessionHeaders = Object.fromEntries(['mcp-session-id', 'mcp-protocol-version'].filter((key) => req.headers[key])
        .map((key) => [key, req.headers[key]]))
      const response = await publisher.worker.fetch(publisher.endpoint, { method: 'POST',
        headers: { Authorization: req.headers.authorization, 'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream', ...sessionHeaders }, body })
      const answer = await response.text()
      const type = response.headers.get('content-type') ?? 'application/json'
      const envelope = type.includes('text/event-stream') ? answer.split('\n').find((line) => line.startsWith('data: '))?.slice(6) : answer
      const rows = envelope ? JSON.parse(envelope).result?.structuredContent?.records : undefined
      traffic.push({ tool: traceTools.has(tool) ? tool : 'unexpected', status: response.status, space: uuid(args?.space_id),
        ids: Array.isArray(args?.record_ids) ? args.record_ids.map(uuid) : undefined,
        known: Array.isArray(args?.known_revisions) ? args.known_revisions.map((row) => ({ record_id: uuid(row?.record_id),
          revision: revisionNumber(row?.revision) })) : undefined,
        available: rows?.map(({ record_id, status, revision, record }) => ({ id: uuid(record_id),
          status: status === 'available' || status === 'unavailable' ? status : null, revision: revisionNumber(revision), body: Boolean(record) })) })
      const outgoing = { 'content-type': type }
      for (const header of ['mcp-session-id', 'mcp-protocol-version']) {
        if (response.headers.has(header)) outgoing[header] = response.headers.get(header)
      }
      res.writeHead(response.status, outgoing).end(answer)
    } catch {
      res.writeHead(502).end()
    }
  })
  await new Promise((resolveAddress, rejectAddress) => server.once('error', rejectAddress).listen(0, '127.0.0.1', resolveAddress))
  return { endpoint: `http://127.0.0.1:${server.address().port}/mcp`, close: () => new Promise((done) => server.close(done)) }
}

function exactWire(calls, space, expected, known, bodies, label) {
  const checks = calls.filter(({ tool }) => tool === 'check_memory_revisions')
  assert.ok(checks.length && checks.every((check) => check.space === space && check.status === 200 &&
    check.ids?.length && check.known && check.available), `${label} did not prove recall in the expected space.`)
  equal(checks.flatMap(({ ids }) => ids).sort(), expected.map(({ id }) => id).sort(), `${label} checked the wrong IDs.`)
  const claimed = checks.flatMap((check) => check.known.map(({ record_id, revision }) => [record_id, revision])).sort()
  equal(claimed, known.map(({ id, revision }) => [id, revision]).sort(), `${label} supplied incorrect saved revisions.`)
  const confirmed = checks.flatMap((check) => check.available.map(({ id, revision, status, body }) => [id, revision, status, body])).sort()
  equal(confirmed, expected.map(({ id, revision }) => [id, revision, 'available', bodies.includes(id)]).sort(),
    `${label} did not receive the expected revisions and bodies.`)
  assert.ok(calls.every(({ tool }) => traceTools.has(tool)), `${label} made an unexpected publisher tool call.`)
}

async function checkLiveAgents(readReference, readIndependent, directory, expected, answer, sessions, copyIds) {
  const reads = []
  const readers = new Map(liveAgents.map((client) => [client, async () => {
    const result = await (client === 'codex' ? readReference : readIndependent)()
    exactCopies(result, expected, [], `${client} tool receipt`)
    const records = project(result.records)
    reads.push({ client, revisions: records.map(({ id, revision }) => ({ id, revision })) })
    return { records, unavailable: [] }
  }]))
  const recipient = await openPortableRecipient(readers)
  try {
    const attempts = await Promise.allSettled(liveAgents.map((client) => runPortableAgent(client, {
      endpoint: recipient.url(client), token: recipient.token(client), directory, prompt, codexHome: values['codex-home'],
    })))
    const observed = attempts.map((attempt, index) => {
      assert.ok(attempt.status === 'fulfilled', `${liveAgents[index]} could not start with the requested profile.`)
      return attempt.value
    })
    for (const { client, exitCode, session, answer: raw, failure } of observed) {
      assert.ok(exitCode === 0 && session && !sessions.has(session), `${client} did not finish a fresh session. ${failure}`)
      sessions.add(session)
      assert.ok(reads.some((call) => call.client === client && copyIds.every((id) => call.revisions.some((copy) => copy.id === id))),
        `${client} did not read the current copied notes.`)
      let parsed
      try {
        parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/iu, '$1'))
      } catch {
        throw new Error(`${client} did not return the requested JSON answer.`)
      }
      equal(parsed, answer, `${client} returned incorrect version guidance or a different verification code.`)
    }
    return { reads, observed }
  } finally {
    await recipient.close()
  }
}

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-interop-'))
const publisher = await openPortablePublisher(values.bundle)
const { worker, db, fixture } = publisher
const { owner, reader, claude: independent } = fixture.clients
const traffic = []
const evidence = { scope: 'disposable loopback publisher', adapter: values['adapter-command'] ? 'external' : 'python-stdlib',
  liveAgents, phases: [] }
let relay
try {
  relay = await observeAdapter(publisher, independent, traffic)
  const upstream = { endpoint: relay.endpoint, space_id: fixture.space, bearer: independent.token }
  const invoke = (operation, ids) => adapterOperation(operation, join(directory, 'independent.sqlite'), upstream, ids)
  const referenceOptions = { file: join(directory, 'reference.sqlite'), endpoint: publisher.endpoint,
    spaceId: fixture.space, token: reader.token }
  const call = (tool, args) => callPortablePublisher(worker, owner, tool, args)
  const add = (path, title, markdown, sources = []) => call('create_memory', { space_id: fixture.space, path,
    title, type: 'note', markdown, sources })
  const first = await add('next/app-cookies.md', 'Next.js App Router cookie store', phases[0].markdown, phases[0].sources)
  const decoys = [await add('next/cookies-banner.md', 'Cookie banner color', 'Use a chartreuse banner for the design mockup.'),
    await add('other/cookies-cafe.md', 'Cafe cookie label', 'Add a crimson outline to the oatmeal label.')]
  const unimported = await add('next/cookies-archive.md', 'Archived example for a different router', 'Mint layout for old sample pages.')
  const copyIds = [first, ...decoys].map(({ id }) => id)
  const requested = [...copyIds, unimported.id]
  const reference = () => new PortableReceiver(referenceOptions)
  const copied = [first, ...decoys]
  exactCopies(await reference().importRecords(copyIds), copied, [], 'Reference import')
  exactCopies(await invoke('import', copyIds), copied, [], 'Independent import')
  exactWire(traffic.splice(0), fixture.space, copied, [], copyIds, 'Independent import')

  const sessions = new Set()
  let current = first
  let saved = copied
  for (const [index, phase] of phases.entries()) {
    if (index) current = await call('update_memory', { record_id: first.id, expected_revision: index,
      patch: { markdown: phase.markdown, sources: phase.sources } })
    assert.ok(current.id === first.id && current.revision === index + 1 && current.markdown === phase.markdown,
      'The publisher did not commit the exact next revision of the same record.')
    const expected = [current, ...decoys]
    exactCopies(await reference().recall(requested), expected, [unimported.id], 'Fresh reference recall')
    exactCopies(await invoke('recall', requested), expected, [unimported.id], 'Fresh independent recall')
    const wire = traffic.splice(0)
    exactWire(wire, fixture.space, expected, saved, index ? [first.id] : [], `Independent revision ${current.revision}`)
    const entry = { revision: current.revision, copies: project(expected), wire }
    evidence.phases.push(entry)
    if (liveAgents.length) {
      const independentRead = async () => {
        const result = await invoke('recall', copyIds)
        exactWire(traffic.splice(0), fixture.space, expected, expected, [], 'Independent agent tool read')
        return result
      }
      entry.agents = await checkLiveAgents(() => reference().recall(copyIds), independentRead, directory, expected, phase.answer, sessions, copyIds)
    }
    saved = expected
  }

  exactCopies(await invoke('recall', requested), saved, [unimported.id], 'Quiet independent recall')
  evidence.quiet = traffic.splice(0)
  exactWire(evidence.quiet, fixture.space, saved, saved, [], 'Quiet independent recall')
  const { results: history } = await db.prepare('SELECT revision FROM revisions WHERE record_id = ? ORDER BY revision').bind(first.id).all()
  equal(history.map(({ revision }) => revision), [1, 2, 3], 'The publisher did not write exactly two corrections.')
  for (const [index, phase] of phases.entries()) {
    const old = await call('read_memory', { record_id: first.id, revision: index + 1 })
    assert.equal(old.markdown, phase.markdown, 'The publisher lost a historical revision.')
  }
  evidence.publisherRevisions = history.map(({ revision }) => revision)

  await db.prepare('UPDATE connections SET revoked_at = ? WHERE id = ?').bind(fixture.now, independent.id).run()
  exactCopies(await invoke('recall', requested), [], requested, 'Independent recall after revocation')
  evidence.revocation = traffic.splice(0)
  assert.ok(evidence.revocation.length && evidence.revocation.every(({ status, tool }) =>
    (status === 401 || status === 403) && (tool === 'initialize' || tool === 'check_memory_revisions')),
    'Revocation was not verified on the wire.')
  const deniedChecks = evidence.revocation.filter(({ tool }) => tool === 'check_memory_revisions')
  if (deniedChecks.length) {
    assert.ok(deniedChecks.every(({ space, ids, known }) => space === fixture.space && ids?.length && known),
      'The revoked revision check used an invalid request.')
    equal(deniedChecks.flatMap(({ ids }) => ids).sort(), [...copyIds].sort(), 'Revocation checked the wrong IDs.')
    equal(deniedChecks.flatMap(({ known }) => known.map(({ record_id, revision }) => [record_id, revision])).sort(),
      saved.map(({ id, revision }) => [id, revision]).sort(), 'Revocation did not check the saved revisions.')
  } else assert.ok(values['adapter-command'], 'The default receiver did not check its saved revisions after revocation.')
  exactCopies(await reference().recall(requested), saved, [unimported.id], 'Reference reader with its own grant')
  evidence.passed = true
} catch (error) {
  evidence.passed = false
  throw error
} finally {
  await Promise.all([relay?.close(), publisher.close()])
  const path = join(directory, 'evidence.json')
  await writeFile(path, `${JSON.stringify(evidence, null, 2)}\n`)
  console.log(JSON.stringify({ evidence: path, passed: evidence.passed, revisions: evidence.phases.map(({ revision }) => revision),
    liveAgents: evidence.liveAgents }))
}
