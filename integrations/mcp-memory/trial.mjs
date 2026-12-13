import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { KnowledgeGraphManager } from '@modelcontextprotocol/server-memory/dist/index.js'

const connector = fileURLToPath(new URL('./project.mjs', import.meta.url))
const annotation = 'Leave this local annotation about cookies in place.'
const neighbor = { name: 'Kitchen', entityType: 'recipe', observations: ['Recipe for cookies'] }

export function startGraphTrial({ directory, storeRoot, request, env, until, assertPublic }) {
  const file = join(directory, 'memory.jsonl')
  const child = spawn(process.execPath, [connector, '--graph', file, '--store-root', storeRoot, '--interval-ms', '1000'],
    { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  const events = []
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', (text) => { errors += text })
  createInterface({ input: child.stdout }).on('line', (line) => { events.push(line) })
  child.stdin.on('error', () => {})
  child.stdin.end(JSON.stringify({ api_version: 1, ...request }))
  const manager = new KnowledgeGraphManager(file)
  const revisions = []
  let observed = 0
  let name
  let relation
  let stopped = false

  async function close() {
    if (stopped) return
    stopped = true
    child.kill()
    await closed
    assertPublic(errors + events.join(''))
    assert.equal(errors, '')
  }

  async function observe(record) {
    const start = performance.now()
    await until(async () => {
      assert.equal(child.exitCode, null, 'The projector stopped early.')
      if (observed === events.length) return false
      observed = events.length
      const event = JSON.parse(events.at(-1))
      assert.ok(!event.error)
      if (event.available !== Number(Boolean(record))) return false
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
    revisions.push({ revision: record?.revision ?? null, waitMs: Math.round(performance.now() - start) })
  }

  async function finish() {
    const last = events.length
    const saved = await stat(file, { bigint: true })
    await until(() => events.length > last, 'Missing quiet graph refresh.')
    const quiet = JSON.parse(events.at(-1))
    assert.equal(quiet.changed, 0)
    assert.equal(quiet.available, 1)
    assert.equal((await stat(file, { bigint: true })).mtimeNs, saved.mtimeNs)
    await close()
    assertPublic(await readFile(file, 'utf8'))
    return { revisions, quietRewrite: false, localGraphPreserved: true, processPolls: events.length }
  }

  return { file, observe, finish, close }
}
