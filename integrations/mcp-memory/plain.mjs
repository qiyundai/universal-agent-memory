import { createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { markdownFingerprint } from '../../scripts/portable-signed-interop-receiver.mjs'

function renderMarkdown(source, style) {
  if (source.style === 'raw') return source.body
  if (style === 'raw') style = source.style
  const body = (style.startsWith('bom-') ? '\uFEFF' : '') + source.body + (style.endsWith('-final') ? '\n' : '')
  return style.includes('crlf') ? body.replaceAll('\n', '\r\n') : body
}

export function openMarkdownHistory(db, type, { portableText = false } = {}) {
  const withheld = portableText ? 'UAM/withheld/2 ' : 'UAM/withheld/1 '
  const domain = portableText ? 'portable-text-v1' : 'body'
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
  function placeholder(node, owner, style) {
    if (!portableText) return withheld + owner + '.' + fingerprint('hold', type, node.name, owner)
    return withheld + owner + '.' + style + '.' + fingerprint('hold-v2', type, node.name, owner, style)
  }
  const remember = db.prepare(`INSERT INTO markdown_history (body, owner) VALUES (?, ?)
    ON CONFLICT(body) DO UPDATE SET owner = NULL
    WHERE owner IS NOT NULL AND owner != excluded.owner`)
  const find = db.prepare('SELECT owner FROM markdown_history WHERE body = ?')

  function indexBody(id, bodyDigest) {
    const owner = fingerprint('owner', id)
    remember.run(fingerprint(domain, bodyDigest), owner)
    return owner
  }

  function prepare(records) {
    const current = new Map()
    for (const { id, markdown } of records) {
      const source = markdownFingerprint(markdown, portableText)
      current.set(indexBody(id, source.digest), { ...source, markdown })
    }

    const ambiguousOwners = new Set()
    for (const [owner, source] of current) {
      if (find.get(fingerprint(domain, source.digest))?.owner !== owner) ambiguousOwners.add(owner)
    }

    function resolve(node, text) {
      if (!text.isWellFormed()) return
      let owner
      let style
      if (node.entityType === type && text.startsWith(withheld)) {
        const parts = text.slice(withheld.length).split('.', 3)
        owner = parts[0]
        style = portableText ? parts[1] : 'raw'
        if (text !== placeholder(node, owner, style)) owner = undefined
      }
      if (!owner) {
        const copy = markdownFingerprint(text, portableText)
        const match = find.get(fingerprint(domain, copy.digest))
        if (!match) return
        if (match.owner === null) return { ambiguous: true }
        owner = match.owner
        style = copy.style
      }
      const source = current.get(owner)
      const ambiguous = ambiguousOwners.has(owner)
      const approved = source && !ambiguous && node.entityType === type
      return { owner, style, ambiguous, signedText: approved ? source.markdown : undefined,
        current: approved ? renderMarkdown(source, style) : undefined }
    }

    function replace(graph, removeOnly) {
      const counts = { changed: 0, matched: 0, ambiguous: 0, held: 0 }
      for (const node of graph.entities) {
        if (node.entityType !== type) continue
        const replacements = new Map()
        for (const text of node.observations) {
          const resolved = resolve(node, text)
          if (!resolved) continue
          const { owner, style, current, ambiguous } = resolved
          if (ambiguous) counts.ambiguous++
          if (!owner) continue
          counts.matched++
          if (current === text) continue
          let next = current
          if (!next || removeOnly) {
            next = placeholder(node, owner, style)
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
    return { replace, resolve }
  }
  function onStoredDigests(copies) {
    for (const copy of copies) indexBody(copy.id, copy.digest)
  }
  function issuerHistory() {
    db.exec(`CREATE TABLE IF NOT EXISTS markdown_heads (
      owner TEXT PRIMARY KEY,
      head TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS markdown_pages (
      owner TEXT NOT NULL,
      receipt TEXT NOT NULL,
      PRIMARY KEY (owner, receipt)
    ) STRICT, WITHOUT ROWID`)
    const lookup = db.prepare('SELECT head FROM markdown_heads WHERE owner = ?')
    const update = db.prepare('INSERT OR REPLACE INTO markdown_heads VALUES (?, ?)')
    const page = db.prepare('SELECT 1 FROM markdown_pages WHERE owner = ? AND receipt = ?')
    const clear = db.prepare('DELETE FROM markdown_pages WHERE owner = ?')
    const insert = db.prepare('INSERT INTO markdown_pages VALUES (?, ?)')
    return {
      hasPage(id, ref) {
        return Boolean(page.get(fingerprint('owner', id), fingerprint('page', domain, id, ref)))
      },
      has(id, commitment) {
        return lookup.get(fingerprint('owner', id))?.head === fingerprint('head', domain, id, commitment)
      },
      save(entries) {
        for (const { id, commitment, digests, pages = [] } of entries) {
          const owner = fingerprint('owner', id)
          clear.run(owner)
          for (const ref of pages) insert.run(owner, fingerprint('page', domain, id, ref))
          for (const digest of digests) remember.run(fingerprint(domain, digest), owner)
          update.run(owner, fingerprint('head', domain, id, commitment))
        }
      },
    }
  }
  return { onStoredDigests, issuerHistory, prepare, match: (records) => prepare(records).replace }
}

export async function withMarkdownHistory(file, identity, type, read, apply, options) {
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE')
    if (db.prepare('SELECT identity FROM projection WHERE slot = 1').get()?.identity !== identity) {
      throw new TypeError('The graph projection binding changed.')
    }
    const history = openMarkdownHistory(db, type, options)
    const result = await read((copies) => {
      history.onStoredDigests(copies)
      db.exec('COMMIT; BEGIN EXCLUSIVE')
    }, options?.issuerHistory ? history.issuerHistory() : undefined)
    const { replace, resolve } = history.prepare(result.records)
    db.exec('COMMIT')
    const changes = await apply(replace, resolve, result)
    return { result, changes }
  } finally {
    db.close()
  }
}
