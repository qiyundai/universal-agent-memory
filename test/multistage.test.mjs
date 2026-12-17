import assert from 'node:assert/strict'
import { test } from 'node:test'
import { auditCase, prepareHistory } from '../scripts/evaluation/stage-audit.mjs'
import { evidenceCost, fits, packTurns, retrieveStages } from '../scripts/evaluation/multistage.mjs'

const user = (content, has_answer = false) => ({ role: 'user', content, has_answer })
const reply = (content, has_answer = false) => ({ role: 'assistant', content, has_answer })

function fixture(sessions, ids = ['s0']) {
  return {
    question: 'Which ferry did I take to the island?', question_id: 'sample', question_type: 'example',
    haystack_session_ids: sessions.map((_, i) => 's' + i),
    haystack_dates: sessions.map((_, i) => '2025/05/' + String(i + 1).padStart(2, '0')),
    haystack_sessions: sessions, answer_session_ids: ids,
  }
}

test('retrieval sees only the chronological transcript and question, regardless of labels, answers or IDs', () => {
  const raw = fixture([[user('I took the island ferry.', true)], [user('I stayed home.')]])
  raw.haystack_dates.reverse()
  const changed = structuredClone(raw)
  changed.question_id = 'unrelated_abs'
  changed.question_type = 'other'
  changed.answer = 'leak'
  changed.haystack_session_ids = ['renamed', 'different']
  changed.answer_session_ids = ['different']
  changed.haystack_sessions[0][0].has_answer = false
  changed.haystack_sessions[1][0].has_answer = true
  assert.deepEqual(prepareHistory(raw).history, prepareHistory(changed).history)
  const original = auditCase(raw)
  const other = auditCase(changed)
  assert.equal(original.candidates[0], 2)
  for (const key of ['candidates', 'selected', 'packed', 'evidence', 'allTurnEvidence']) {
    assert.deepEqual(original[key], other[key])
  }
  assert.notDeepEqual(original.oracle, other.oracle)
  assert.equal(other.failure, 'abstention')
})

test('an oracle reconstructs marked assistant turns spanning multiple notes without credit for a partial quote', () => {
  const raw = fixture([[user('a'.repeat(15900)), reply('The ferry was called\n' + '⛴️'.repeat(100), true)]])
  const stage = auditCase(raw)
  assert.equal(stage.oracle.length, 2)
  assert.equal(stage.metrics.oracle.turns, 1)
  assert.equal(stage.oracle.map(p => p.text).join(''), 'assistant: ' + raw.haystack_sessions[0][1].content)
  const clipped = auditCase(raw, stage.oracle.slice(0, 1))
  assert.equal(clipped.metrics.baseline.all, true)
  assert.equal(clipped.metrics.baseline.complete, false)
  assert.equal(clipped.metrics.baseline.user, null)
})

test('missing turn labels trigger a separate fallback and never manufacture a marked hit', () => {
  const raw = fixture([[user('Rainy crossing', true)], [user('I took a ferry'), reply('Hello')]], ['s0','s1'])
  const result = auditCase(raw)
  assert.equal(result.metrics.oracle.all, true)
  assert.equal(result.metrics.oracle.turns, 1)
  assert.equal(result.metrics.oracle.complete, null)
  assert.equal(result.failure, 'partial labels')
  assert.equal(result.metrics.candidates.all, false)
  assert.equal(result.metrics.oracleFromCandidates.turns, 0)
  assert.equal(result.metrics.goldSelection.turns, 1)
})

test('the audit attributes the first lost turn to candidate recall, local selection or packing', () => {
  const noMatch = auditCase(fixture([[user('My ticket was blue.', true)]]))
  assert.equal(noMatch.failure, 'candidates')
  assert.equal(noMatch.evidence.length, 0)
  const buried = auditCase(fixture([[user('Island ferry'), user('Blue ferry'), user('Ferry tickets'), user('It was green.', true)]]))
  assert.equal(buried.failure, 'selected')
  assert.equal(buried.metrics.packAll.complete, true)
  const large = Array.from({ length: 12 }, (_, i) => [user('Island ferry ' + i + ' ' + '☀'.repeat(900), i === 4)])
  const crowded = auditCase(fixture(large, ['s4']))
  assert.equal(crowded.candidates.length, 10)
  assert.equal(crowded.failure, 'packed')
  assert.equal(crowded.metrics.oracleFromCandidates.complete, true)
})

test('packing enforces exact UTF-8 and excerpt limits, skipping oversized turns without clipping', () => {
  const raw = fixture([[user('Island ferry' + '🌊'.repeat(2200)), user('Small ferry')]])
  const { history } = prepareHistory(raw)
  const { selected } = retrieveStages(raw.question, history)
  const packed = packTurns(selected)
  assert.equal(packed.length, 1)
  assert.equal(packed[0].content, 'Small ferry')
  const piece = packed[0].pieces[0]
  const atCap = { ...piece, text: piece.text + 'x'.repeat(6144 - evidenceCost([piece]).packed) }
  assert.ok(fits([atCap]))
  assert.ok(!fits([{ ...atCap, text: atCap.text + 'x' }]))
  assert.ok(fits(Array(10).fill(piece)))
  assert.ok(!fits(Array(11).fill(piece)))
})
