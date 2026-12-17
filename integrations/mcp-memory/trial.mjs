import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { KnowledgeGraphManager } from '@modelcontextprotocol/server-memory/dist/index.js'

const connector = fileURLToPath(new URL('./project.mjs', import.meta.url))
const annotation = 'Leave this local annotation about cookies in place.'
const neighbor = { name: 'Kitchen', entityType: 'recipe', observations: ['Recipe for cookies'] }

const plainType = 'Synced reference'
const plainName = 'Request API notes'
const lateName = 'Recovered laptop copy'

const windowsCopy = (text) => '\uFEFF' + text.replaceAll(/\r?\n/gu, '\r\n') + '\r\n'

async function seedPlainGraph(manager, original, format) {
  const archive = { name: 'Historical snapshot', entityType: 'Archive', observations: [original] }
  const edited = { name: 'Local variation', entityType: plainType, observations: [original + '\nLocal changes for the legacy demo.'] }
  const relation = { from: plainName, relationType: 'mentions', to: neighbor.name }
  await manager.createEntities([
    { name: plainName, entityType: plainType, observations: [format(original), annotation] },
    neighbor, archive, edited,
  ])
  await manager.createRelations([relation])
  return async (record) => {
    const { entities, relations } = await manager.readGraph()
    assert.equal(entities.length, 4)
    const [first, ...other] = entities
    assert.deepEqual(other, [neighbor, archive, edited])
    assert.deepEqual(relations, [relation])
    assert.equal(first.name, plainName)
    assert.equal(first.observations[1], annotation)
    assert.equal(first.observations.length, 2)
    if (record) {
      assert.equal(first.observations[0], format(record.markdown))
      const hits = await manager.searchNodes('cookies', { limit: 1 })
      assert.deepEqual(hits.entities, [first])
    } else if (format === windowsCopy) {
      assert.match(first.observations[0], /^UAM\/withheld\/2 [\w-]{43}\.bom-crlf-final\.[\w-]{43}$/u)
    } else assert.match(first.observations[0], /^UAM\/withheld\/1 [\w-]{43}\.[\w-]{43}$/u)
  }
}

async function startSearchTrial({ directory, storeRoot, request, env, assertPublic, original, initialBundle, historyProbe }) {
  const file = join(directory, 'mixed.jsonl')
  const manager = new KnowledgeGraphManager(file)
  const archives = Array.from({ length: 50 }, (_, i) => ({
    name: 'Historical snapshot ' + i, entityType: 'Archive', observations: [original],
  }))
  const copy = { name: plainName, entityType: plainType, observations: [annotation, windowsCopy(original)] }
  const edited = { name: 'Local variation', entityType: plainType, observations: [original + '\nKeep my local caveat.'] }
  const relation = { from: plainName, relationType: 'mentions', to: neighbor.name }
  await manager.createEntities([...archives, neighbor, edited, copy])
  await manager.createRelations([relation])
  const before = await readFile(file)
  const raw = await manager.searchNodes('cookies', { limit: 50 })
  assert.deepEqual(raw.entities, archives)
  const config = join(storeRoot, 'graph-search-request.json')
  const probe = fileURLToPath(new URL('../../scripts/portable-search-probe.py', import.meta.url))
  const search = fileURLToPath(new URL('./search.mjs', import.meta.url))
  const args = [search, '--graph', file, '--store-root', storeRoot, '--request', config, '--follow-plain-type', plainType,
    '--portable-text', '--max-results', '1', '--max-observations', '1']
  await writeFile(config, JSON.stringify({ api_version: 1, ...request }), { flag: 'wx', mode: 0o600 })
  const revisions = []
  const searchServer = { args, env: { NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS } }
  let latest
  async function runProbe(serverArgs, queries) {
    const results = await new Promise((resolve, reject) => {
      const python = process.platform === 'win32' ? 'python' : 'python3'
      const child = execFile(python, ['-B', probe, process.execPath, ...serverArgs],
        { env, windowsHide: true, timeout: 90000 }, (error, stdout, stderr) => {
          if (error || stderr) reject(new Error('Independent MCP search failed.'))
          else resolve(stdout)
        })
      child.stdin.on('error', () => {})
      child.stdin.end(JSON.stringify(queries))
    })
    assertPublic(results)
    return JSON.parse(results)
  }

  async function observe(record) {
    const queries = [{ query: 'cookies', limit: 1, observationLimit: 1 }]
    if (record) queries.push({ query: 'In the Next.js 14 App Router', limit: 100, observationLimit: 100 }, { query: 'Kitchen' })
    const [current, former, local] = await runProbe(args, queries)
    if (record) {
      assert.deepEqual(current, { entities: [{ ...copy, observations: [windowsCopy(record.markdown)], observationCount: 2 }],
        relations: [relation] })
      latest = current
      if (historyProbe) {
        const agentFile = join(directory, 'agent-' + record.revision + '.jsonl')
        await copyFile(file, agentFile)
        searchServer.args = [...args.map((value) => value === file ? agentFile : value), '--issuer-history']
      }
      assert.deepEqual(former, current)
      assert.deepEqual(local, { entities: [{ ...neighbor, observationCount: 1 }], relations: [relation] })
    } else {
      assert.deepEqual(current, { error: [{ type: 'text', text: 'Current memory could not be verified.' }] })
    }
    assert.deepEqual(await readFile(file), before)
    revisions.push({ revision: record?.revision ?? null, queries: queries.length })
  }
  async function automaticRecovery() {
    const queries = [{ query: 'cookies' }, { query: 'In the Next.js 14 App Router' }]
    const failures = [null, historyProbe.signed[0], { ...historyProbe.signed.at(-1), signature: 'A'.repeat(86) }]
    for (const partial of [false, true]) {
      const target = join(directory, partial ? 'partial.jsonl' : 'unseen.jsonl')
      await copyFile(file, target)
      if (partial) {
        const graph = new KnowledgeGraphManager(target)
        await graph.deleteObservations([{ entityName: plainName, observations: [windowsCopy(original)] }])
        await graph.addObservations([{ entityName: plainName, contents: latest.entities[0].observations }])
      }
      const snapshot = await readFile(target)
      const localArgs = args.map((value) => value === file ? target : value)
      const auto = [...localArgs, '--issuer-history']
      for (const history of failures) {
        historyProbe.substitution = { histories: history ? [history] : null }
        const [failed] = await runProbe(auto, queries.slice(1))
        assert.deepEqual(failed, { error: [{ type: 'text', text: 'Current memory could not be verified.' }] })
      }
      historyProbe.substitution = undefined
      const calls = historyProbe.calls.length
      assert.deepEqual(await runProbe(auto, queries), [latest, latest])
      assert.equal(historyProbe.calls.length, calls + 1)
      assert.deepEqual(await runProbe(auto, queries), [latest, latest])
      assert.deepEqual(await runProbe(localArgs, queries), [latest, latest])
      assert.equal(historyProbe.calls.length, calls + 1)
      assert.deepEqual(await readFile(target), snapshot)
    }
    const projected = join(directory, 'projected.jsonl')
    await copyFile(file, projected)
    const projectArgs = [connector, '--graph', projected, '--store-root', storeRoot, '--follow-plain-type', plainType,
      '--portable-text', '--issuer-history']
    const result = await new Promise((resolve, reject) => {
      const child = execFile(process.execPath, projectArgs, { env, windowsHide: true, timeout: 30000 }, (error, stdout, stderr) => {
        if (error || stderr) reject(new Error('Automatic projection failed.'))
        else resolve(stdout)
      })
      child.stdin.on('error', () => {})
      child.stdin.end(JSON.stringify({ api_version: 1, ...request }))
    })
    assertPublic(result)
    assert.deepEqual(JSON.parse(result), { complete: true, available: 1, withheld: 0, changed: 1, matched: 1, ambiguous: 0, held: 0 })
    const expected = await manager.readGraph()
    expected.entities.find(({ name }) => name === plainName).observations[1] = latest.entities[0].observations[0]
    const stock = new KnowledgeGraphManager(projected)
    assert.deepEqual(await stock.readGraph(), expected)
    return { missingRejected: true, replayRejected: true, tamperedRejected: true, partialRepaired: true,
      coldGraphRepaired: true, coldRepaired: true, historyFetchesPerGraph: 1, cacheAcrossRestart: true }
  }

  async function finish() {
    assert.deepEqual(await readFile(file), before)
    const cold = join(directory, 'new-installation.jsonl')
    await copyFile(file, cold)
    const coldArgs = args.map((value) => value === file ? cold : value)
    const query = [{ query: 'In the Next.js 14 App Router' }]
    const [missing] = await runProbe(coldArgs, query)
    assert.deepEqual(missing, { error: [{ type: 'text',
      text: 'Missing a recognized copy for the selection. Check the graph, type and signed import history.' }] })
    const previous = join(storeRoot, 'first-bundle.json')
    const recovery = [...coldArgs, '--prior-import', previous]
    await writeFile(previous, JSON.stringify({ ...initialBundle, signature: 'A'.repeat(86) }), { flag: 'wx', mode: 0o600 })
    try {
      await assert.rejects(runProbe(recovery, query), /Independent MCP search failed/u)
      assert.deepEqual(await runProbe(coldArgs, query), [missing])
      await writeFile(previous, JSON.stringify({ bundle: initialBundle }))
      assert.deepEqual(await runProbe(recovery, query), [latest])
    } finally {
      await unlink(previous)
    }
    assert.deepEqual(await runProbe(coldArgs, query), [latest])
    assert.deepEqual(await readFile(cold), before)
    const automatic = historyProbe && await automaticRecovery()
    return { revisions, automatic, boundedSearch: { missingHistoryWithheld: true, tamperedImportRejected: true,
      signedHistoryRestoredAcrossRestart: true, archivesFirst: archives.length, localEditBeforeImport: true, rawGraphUnchanged: true,
      client: 'python-stdio', priorWording: true, maxResults: 1, maxObservations: 1 } }
  }
  return { file, searchServer, observe, finish,
    close: () => unlink(config) }
}

export async function startGraphTrial(config) {
  if (config.boundedSearch) return startSearchTrial(config)
  const { directory, storeRoot, request, env, until, assertPublic, original, portableText } = config
  const file = join(directory, 'memory.jsonl')
  const manager = new KnowledgeGraphManager(file)
  const format = portableText ? windowsCopy : (text) => text
  const lateCopy = (text) => portableText ? text.replaceAll('\r\n', '\n') + '\n' : text
  const checkPlain = original && await seedPlainGraph(manager, original, format)
  const options = checkPlain ? ['--follow-plain-type', plainType] : []
  if (portableText) options.push('--portable-text')
  const events = []
  let errors = ''
  let child
  let closed
  function start() {
    child = spawn(process.execPath, [connector, '--graph', file, '--store-root', storeRoot, '--interval-ms', '1000', ...options],
      { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    closed = once(child, 'close')
    child.stderr.setEncoding('utf8').on('data', (text) => { errors += text })
    createInterface({ input: child.stdout }).on('line', (line) => { events.push(line) })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify({ api_version: 1, ...request }))
  }
  const revisions = []
  let observed = 0
  let latest
  let name
  let relation
  let stopped = false

  async function close() {
    if (stopped || !child) return
    stopped = true
    child.kill()
    await closed
    assertPublic(errors + events.join(''))
    assert.equal(errors, '')
  }

  async function observe(record) {
    const began = performance.now()
    if (checkPlain && !child && record) {
      await checkPlain(record)
      revisions.push({ revision: record.revision, beforeConnector: true })
      return
    }
    if (!child) start()
    await until(async () => {
      assert.equal(child.exitCode, null, 'The projector stopped early.')
      if (observed === events.length) return false
      observed = events.length
      const event = JSON.parse(events.at(-1))
      assert.ok(!event.error)
      if (event.available !== Number(Boolean(record))) return false
      if (checkPlain) {
        if (record && latest && !(await manager.readGraph()).entities[0].observations.includes(format(record.markdown))) return false
        assert.equal(event.ambiguous, 0)
        assert.equal(event.matched, 1)
        await checkPlain(record)
        if (record) latest = record.markdown
        return true
      }
      const result = await manager.searchNodes('cookies')
      const node = result.entities.find((row) => row.entityType === 'uam.signed-copy.v1')
      assert.ok(node)
      const managed = node.observations.filter((text) => text.startsWith('UAM/1 '))
      if (!name) {
        name = node.name
        relation = { from: name, to: neighbor.name, relationType: 'mentions' }
        await manager.createEntities([neighbor])
        await manager.addObservations([{ entityName: name, contents: [annotation] }])
        await manager.createRelations([relation])
      } else {
        assert.equal(node.name, name)
        assert.ok(node.observations.includes(annotation))
        assert.deepEqual(result.entities.find((row) => row.name === neighbor.name), neighbor)
        assert.deepEqual(result.relations, [relation])
      }
      if (!record) {
        assert.deepEqual(managed, [])
        return true
      }
      if (managed.length === 1 && JSON.parse(managed[0].slice(6)).revision < record.revision) return false
      assert.deepEqual(managed, ['UAM/1 ' + JSON.stringify({
        revision: record.revision, title: record.title, markdown: record.markdown,
      })])
      await copyFile(file, file + '.r' + record.revision)
      return true
    }, 'The background graph did not reflect the expected signed copy.')
    revisions.push({ revision: record?.revision ?? null, waitMs: Math.round(performance.now() - began) })
  }

  async function finish() {
    if (checkPlain) {
      await manager.createEntities([{ name: lateName, entityType: plainType, observations: [lateCopy(original)] }])
      await until(async () => {
        const event = JSON.parse(events.at(-1))
        if (event.matched !== 2) return false
        const { entities } = await manager.openNodes([lateName])
        assert.deepEqual(entities[0].observations, [lateCopy(latest)])
        return true
      }, 'A late copy of the first revision stayed stale.')
    }
    const last = events.length
    const saved = await stat(file, { bigint: true })
    await until(() => events.length > last, 'Missing quiet graph refresh.')
    const quiet = JSON.parse(events.at(-1))
    assert.equal(quiet.changed, 0)
    assert.equal(quiet.available, 1)
    assert.equal((await stat(file, { bigint: true })).mtimeNs, saved.mtimeNs)
    await close()
    assertPublic(await readFile(file, 'utf8'))
    return { revisions, quietRewrite: false, localGraphPreserved: true, processPolls: events.length,
      ...(checkPlain ? { plain: { portableText: Boolean(portableText), archivePreserved: true, localEditPreserved: true, firstHitCurrent: true,
        firstRefreshWithoutQuorum: true, lateOriginalRepaired: true } } : {}) }
  }

  return { file, observe, finish, close }
}
