import assert from 'node:assert/strict'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { spaces } from './fixture.mjs'

export async function* readArray(file) {
  let depth = 0
  let quoted = false
  let escaped = false
  let item = ''
  let started = false
  let ended = false
  for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
    let offset = depth ? 0 : -1
    for (let index = 0; index < chunk.length; index++) {
      const char = chunk[index]
      if (quoted) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') quoted = false
      } else if (depth && char === '"') quoted = true
      else if (char === '{') {
        if (!depth) {
          assert.ok(started && !ended, 'Expected an object array')
          offset = index
        }
        depth++
      } else if (char === '}') {
        depth--
        if (!depth) {
          yield JSON.parse(item + chunk.slice(offset, index + 1))
          offset = -1
          item = ''
        }
      } else if (!depth && char === '[') {
        assert.ok(!started, 'Expected one object array')
        started = true
      } else if (!depth && char === ']') ended = true
      else if (!depth) assert.ok(/^[,\s]$/.test(char), 'Unexpected value in object array')
    }
    if (depth) item += chunk.slice(offset)
  }
  assert.ok(started && ended && depth === 0, 'Incomplete evaluation data')
}

async function* jsonLines(file) {
  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of lines) if (line.trim()) yield JSON.parse(line)
}

function noteParts(title, value, sourceBase, date) {
  const records = []
  let remaining = value
  while (remaining) {
    const boundary = remaining.length > 16_000 ? remaining.lastIndexOf('\n', 16_000) : -1
    const next = boundary > 8_000 ? boundary : 16_000
    const source = `${sourceBase}-${records.length + 1}.md`
    records.push({ title, markdown: remaining.slice(0, next), source, date, space: spaces.team, revision: 1 })
    remaining = remaining.slice(next)
  }
  return records
}

function sessionCoverage(required, evidence) {
  if (!required.size) return null
  const sessions = [...required.values()]
  const excerpts = sessions.map(({ sources }) => evidence.filter(({ source }) => sources.has(source)))
  const matched = excerpts.filter(group => group.length).length
  const fullUserTurns = sessions.every(({ turns }) => turns.length)
    ? sessions.every(({ turns }, i) => excerpts[i].some(({ text }) => turns.some(turn => text.includes(turn))))
    : null
  return { matched, required: required.size, fullUserTurns }
}

export function longMemConversations(input) {
  const { haystack_sessions: sessions, haystack_dates: dates, haystack_session_ids: sourceIds } = input
  const ordered = sessions.map((session, index) => ({ session, index, date: dates[index] }))
    .sort((left, right) => left.date.localeCompare(right.date) || left.index - right.index)
  return ordered.map(({ session, index, date }, position) => {
    const sequence = position + 1
    const title = `Conversation ${sequence} (${date})`
    const notes = noteParts(title, session.map(({ role, content }) => `${role}: ${content}`).join('\n\n'), `conversation-${sequence}`, date)
    return { session, sequence, notes, sourceId: sourceIds[index] }
  })
}

export async function* longMemEval(file) {
  for await (const input of readArray(file)) {
    const { question_id: id, question_type: category, question: query, haystack_sessions: sessions,
      haystack_dates: dates, haystack_session_ids: sourceIds, answer_session_ids: answers, question_date: asOf } = input
    assert.ok(id && query && Array.isArray(sessions) && sessions.length === dates.length && sessions.length === sourceIds.length,
      'Invalid LongMemEval case')
    const abstention = id.endsWith('_abs')
    const required = new Map(answers.map(answer => [answer, { sources: new Set(), turns: [] }]))
    const records = []
    const relevant = []
    for (const { session, notes, sourceId } of longMemConversations(input)) {
      records.push(...notes)
      const target = required.get(sourceId)
      if (!target) continue
      for (const { source } of notes) {
        target.sources.add(source)
        relevant.push(source)
      }
      for (const turn of session) {
        if (turn.role === 'user' && turn.has_answer && turn.content.trim()) target.turns.push(turn.content.trim())
      }
    }
    const measureSessions = evidence => abstention ? null : sessionCoverage(required, evidence)
    yield { id, category, query, question: query, asOf, records, relevant, answer: input.answer, abstention, measureSessions }
  }
}

export function questionKeywords(question) {
  const stop = new Set('a an are as at be can did do does for from had has have how i in is it me my of on or the their they this to was were what when where which who will with would you your'.split(' '))
  const terms = question.match(/[\p{L}\p{N}]+/gu) ?? []
  const useful = terms.filter((term) => !stop.has(term.toLowerCase()))
  return (useful.length ? useful : terms).slice(0, 12).join(' ').slice(0, 200) || 'benchmark'
}

export function retrievalQuery(question, fullQuestionLimit = 0) {
  if (question.trim() && question.length <= fullQuestionLimit) return { query: question, queryMode: 'question' }
  return { query: questionKeywords(question), queryMode: 'keywords' }
}

export async function* longMemEvalV2(directory, tier, limit) {
  assert.ok(['small', 'medium'].includes(tier), 'Choose the official small or medium V2 tier')
  const haystack = JSON.parse(await readFile(join(directory, 'haystacks', `lme_v2_${tier}.json`), 'utf8'))
  const questions = []
  for await (const question of jsonLines(join(directory, 'questions.jsonl'))) {
    assert.ok(Object.hasOwn(haystack, question.id), 'Missing V2 question haystack')
    questions.push(question)
    if (questions.length === limit) break
  }
  const selected = new Set(questions.flatMap(({ id }) => haystack[id]))
  const trajectories = new Map()
  for await (const trajectory of jsonLines(join(directory, 'trajectories.jsonl'))) {
    if (selected.has(trajectory.id)) trajectories.set(trajectory.id, trajectory)
    if (trajectories.size === selected.size) break
  }
  assert.equal(trajectories.size, selected.size, 'Incomplete V2 trajectories')
  for (const input of questions) {
    const records = haystack[input.id].flatMap((trajectoryId, index) => {
      const trajectory = trajectories.get(trajectoryId)
      assert.equal(trajectory.domain, input.domain, 'Unexpected cross-domain trajectory')
      const name = `Trajectory ${index + 1}`
      const steps = trajectory.states.map(({ step, url, action, accessibility_tree }) =>
        [`Step ${step}`, url, action, accessibility_tree].filter(Boolean).join('\n')).join('\n\n')
      return noteParts(name, `${trajectory.goal}\n${trajectory.outcome}\n\n${steps}`, `trajectory-${index + 1}`, null)
    })
    yield {
      id: input.id, category: input.question_type, domain: input.domain, query: input.question, question: input.question,
      asOf: 'benchmark snapshot', records, relevant: [], answer: input.answer, imageRequired: Boolean(input.image),
    }
  }
}
