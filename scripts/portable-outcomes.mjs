import { createHash } from 'node:crypto'

export function outcomeDigest(markdown) {
  return createHash('sha256').update(markdown, 'utf8').digest('hex')
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/u
const token = (value) => typeof value === 'string' && identifier.test(value)
const option = (value) => typeof value === 'string' && /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_. -]{0,79}$/u.test(value) &&
  value === value.trim()
const literal = (value) => '`' + value + '`'

function observedGroups(attempts) {
  const groups = new Map()
  for (const { operation, context, choice, status, seen } of attempts) {
    if (!token(operation) || !context || typeof context !== 'object' || Array.isArray(context)) {
      throw new TypeError('Expected a named operation and its exact execution context.')
    }
    const keys = Object.keys(context).sort()
    if (!keys.length || keys.length > 12 || !keys.every((key) => token(key) && token(context[key]))) {
      throw new TypeError('Only bounded public context labels are supported.')
    }
    const scope = Object.fromEntries(keys.map((key) => [key, context[key]]))
    const key = JSON.stringify([operation, scope])
    if (!groups.has(key)) groups.set(key, { operation, context: scope, attempts: [] })
    groups.get(key).attempts.push({ choice, status, seen })
  }
  return groups.values()
}

function scopeName({ operation, context }) {
  const labels = Object.entries(context).map(([key, value]) => key + '=' + value).join(', ')
  return operation + ' (' + labels + ')'
}

function render({ base, exceptions }) {
  if (!exceptions.length) return base
  return base + '\n\n' + exceptions.map(({ scope, before, after }) =>
    'Observed exception for ' + scope + ' only. ' + literal(before) + ' failed the check. ' +
      literal(after) + ' passed.').join('\n\n')
}

function candidate(group, records) {
  const { attempts } = group
  const failed = attempts[0]
  const accepted = attempts.at(-1)
  if (failed.status !== 'rejected' || accepted.status !== 'accepted' || !option(accepted.choice) ||
    attempts.slice(0, -1).some(({ choice, status }) =>
      status !== 'rejected' || !option(choice) || choice === accepted.choice)) return
  const boundary = String.raw`[\p{L}\p{M}\p{N}_-]`
  const mention = new RegExp('(?<!' + boundary + '|[./\\\\])' + RegExp.escape(failed.choice) +
    '(?!' + boundary + '|[/\\\\]|\\.' + boundary + ')', 'gu')
  const matches = records.filter(({ markdown }) => markdown.match(mention))
  if (matches.length !== 1) return
  const [record] = matches
  if (!record.state || !Array.isArray(failed.seen) || !failed.seen.includes(outcomeDigest(record.markdown))) return
  const { base, exceptions } = record.state
  const scope = scopeName(group)
  const active = exceptions.find((item) => item.scope === scope)
  if (active ? active.after !== failed.choice : base.match(mention)?.length !== 1) return
  const original = active?.original ?? failed.choice
  if (accepted.choice !== original && base.includes(accepted.choice)) return
  return { record, scope, original, before: failed.choice, after: accepted.choice }
}

async function reproduced({ operation, context }, { before, after }, probe) {
  for (const choice of [before, after, before, after]) {
    const outcome = await probe({ operation, context: { ...context }, choice })
    if (outcome !== (choice === before ? 'rejected' : 'accepted')) return false
  }
  return true
}

export async function proposeOutcomeCorrections({ records, attempts, probe, confirmed = new Map() }) {
  const snapshot = records.map(({ id, revision, markdown }) => {
    if (typeof id !== 'string' || !id || !Number.isSafeInteger(revision) || revision < 1 ||
      typeof markdown !== 'string' || !markdown.isWellFormed()) throw new TypeError('Invalid source snapshot.')
    const prior = structuredClone(confirmed.get(id))
    const state = prior ?? { base: markdown, exceptions: [] }
    const valid = prior ? prior.revision === revision && render(prior) === markdown : !markdown.includes('Observed exception for ')
    return { id, revision, markdown, state: valid ? state : undefined }
  })
  if (new Set(snapshot.map(({ id }) => id)).size !== snapshot.length) throw new TypeError('Multiple revisions for one source.')
  const proposals = new Map()
  for (const group of observedGroups(attempts)) {
    const match = candidate(group, snapshot)
    if (!match || !await reproduced(group, match, probe)) continue
    const { record, scope, original, before, after } = match
    if (!proposals.has(record)) proposals.set(record, structuredClone(record.state.exceptions))
    const exceptions = proposals.get(record)
    const index = exceptions.findIndex((item) => item.scope === scope)
    if (index !== -1) exceptions.splice(index, 1)
    if (after !== original) exceptions.push({ scope, original, before, after })
  }
  return Array.from(proposals, ([record, exceptions]) => {
    const state = { base: record.state.base, exceptions }
    return {
      record_id: record.id, expected_revision: record.revision,
      patch: { markdown: render(state) }, state,
    }
  })
}
