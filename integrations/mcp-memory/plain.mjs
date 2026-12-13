import { createHash, createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const withheld = 'UAM/withheld/1 '
const digest = (text) => createHash('sha256').update(text).digest('hex')

export function openMarkdownHistory(db, type) {
  db.exec(`CREATE TABLE IF NOT EXISTS markdown_key (
    slot INTEGER PRIMARY KEY CHECK(slot = 1),
    secret BLOB NOT NULL
  ) STRICT;
  INSERT OR IGNORE INTO markdown_key VALUES (1, randomblob(32));
  CREATE TABLE IF NOT EXISTS markdown_history (
    body TEXT PRIMARY KEY,
    owner TEXT
  ) STRICT, WITHOUT ROWID`)
  const key = db.prepare('SELECT secret FROM markdown_key WHERE slot = 1').get().secret
  const fingerprint = (...parts) => createHmac('sha256', key).update(JSON.stringify(parts)).digest('base64url')
  const placeholder = (node, owner) => withheld + owner + '.' + fingerprint('hold', type, node.name, owner)
  const remember = db.prepare(`INSERT INTO markdown_history (body, owner) VALUES (?, ?)
    ON CONFLICT(body) DO UPDATE SET owner = NULL
    WHERE owner IS NOT NULL AND owner != excluded.owner`)
  const find = db.prepare('SELECT owner FROM markdown_history WHERE body = ?')

  function indexBody(id, bodyDigest) {
    const owner = fingerprint('owner', id)
    remember.run(fingerprint('body', bodyDigest), owner)
    return owner
  }

  function match(records) {
    const current = new Map()
    for (const { id, markdown } of records) {
      current.set(indexBody(id, digest(markdown)), markdown)
    }

    function replace(graph, removeOnly) {
      const counts = { changed: 0, matched: 0, ambiguous: 0, held: 0 }
      for (const node of graph.entities) {
        if (node.entityType !== type) continue
        const replacements = new Map()
        for (const text of node.observations) {
          let owner
          if (text.startsWith(withheld)) {
            owner = text.slice(withheld.length, withheld.length + 43)
            if (text !== placeholder(node, owner)) continue
          } else {
            const match = find.get(fingerprint('body', digest(text)))
            if (!match) continue
            if (match.owner === null) {
              counts.ambiguous++
              continue
            }
            owner = match.owner
          }
          counts.matched++
          let next = current.get(owner)
          if (next === text) continue
          if (next && find.get(fingerprint('body', digest(next)))?.owner !== owner) {
            counts.ambiguous++
            next = undefined
          }
          if (!next || removeOnly) {
            next = placeholder(node, owner)
            counts.held++
          }
          if (text !== next) replacements.set(text, next)
        }
        if (!replacements.size) continue
        const keep = new Set(node.observations.filter((text) => !replacements.has(text)))
        const updated = []
        for (const text of node.observations) {
          const next = replacements.get(text)
          if (!next) updated.push(text)
          else if (!keep.has(next)) {
            keep.add(next)
            updated.push(next)
          }
        }
        node.observations = updated
        counts.changed += replacements.size
      }
      return counts
    }
    return replace
  }
  function onStoredDigests(copies) {
    for (const copy of copies) indexBody(copy.id, copy.digest)
  }
  return { onStoredDigests, match }
}

export async function withMarkdownHistory(file, identity, type, read, apply) {
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE')
    if (db.prepare('SELECT identity FROM projection WHERE slot = 1').get()?.identity !== identity) {
      throw new TypeError('The graph projection binding changed.')
    }
    const history = openMarkdownHistory(db, type)
    const result = await read((copies) => {
      history.onStoredDigests(copies)
      db.exec('COMMIT; BEGIN EXCLUSIVE')
    })
    const replace = history.match(result.records)
    db.exec('COMMIT')
    const changes = await apply(replace)
    return { result, changes }
  } finally {
    db.close()
  }
}
