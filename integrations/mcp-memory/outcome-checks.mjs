import { appendFileSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { KnowledgeGraphManager } from '@modelcontextprotocol/server-memory/dist/index.js'
import { z } from 'zod'
import { outcomeDigest } from '../../scripts/portable-outcomes.mjs'

export function openChecks(fixture) {
  const db = new DatabaseSync(':memory:')
  for (const [version, field] of Object.entries(fixture.columns)) {
    if (!/^v[12]$/u.test(version) || !/^dispatch_[a-f0-9]+$/u.test(field)) throw new TypeError()
    db.exec('CREATE TABLE ' + version + ' (tracking TEXT, ' + field + ' TEXT, billing TEXT) STRICT')
    db.prepare('INSERT INTO ' + version + ' VALUES (?, ?, ?)').run('pilot', fixture.codes[version], 'invoice')
  }
  function shipping(version, choice) {
    const fields = db.prepare('PRAGMA table_info(' + version + ')').all().map(({ name }) => name)
    const value = fields.includes(choice) && db.prepare('SELECT ' + choice + ' AS code FROM ' + version).get().code
    return value === fixture.codes[version] ? { code: value } :
      { reason: 'No dispatch code returned. Available columns are ' + fields.join(', ') + '.' }
  }
  function demo(team, choice) {
    const seats = fixture.attendance[team]
    const room = fixture.rooms.find(({ name }) => name === choice)
    return room && room.capacity >= seats ? { code: fixture.codes[team] } :
      { reason: 'No suitable room selected. Attendance is ' + seats + '. Room capacities are ' +
        fixture.rooms.map(({ name, capacity }) => name + ' (' + capacity + ')').join(', ') + '.' }
  }
  function check(task, choice) {
    if (!Object.hasOwn(fixture.codes, task) || typeof choice !== 'string') throw new TypeError()
    const report = Object.hasOwn(fixture.columns, task)
    const result = report ? shipping(task, choice) : demo(task, choice)
    const attempt = { operation: report ? 'dispatch' : 'demo',
      context: report ? { version: task } : { team: task, attendance: String(fixture.attendance[task]) },
      choice, status: result.code ? 'accepted' : 'rejected' }
    return { result, attempt }
  }
  return { check, close: () => db.close() }
}

if (import.meta.main) {
  const [settings, output, graph] = process.argv.slice(2)
  const manager = new KnowledgeGraphManager(graph)
  const seen = new Set()
  const checks = openChecks(JSON.parse(readFileSync(settings, 'utf8')))
  serveStdio(() => {
    const server = new McpServer({ name: 'read-only-pilot', version: '1.0.0' })
    server.registerTool('search_nodes', {
      description: 'Search the copied notes for matching text.',
      inputSchema: { query: z.string().min(1) },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    }, async ({ query }) => {
      const result = await manager.searchNodes(query)
      for (const node of result.entities) for (const text of node.observations) seen.add(outcomeDigest(text))
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    })
    server.registerTool('check_choice', {
      description: 'Look up a dispatch code by field for v1 or v2, or preview a Friday demo room for Finance or Design. Returns a confirmation code on success.',
      inputSchema: { task: z.enum(['v1', 'v2', 'Finance', 'Design']), choice: z.string().min(1).max(80) },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    }, ({ task, choice }) => {
      const { result, attempt } = checks.check(task, choice)
      appendFileSync(output, JSON.stringify({ ...attempt, seen: [...seen] }) + '\n', { mode: 0o600 })
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    })
    return server
  }, { onerror: () => { process.exitCode = 1 } })
}
