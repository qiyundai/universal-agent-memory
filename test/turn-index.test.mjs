import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { prepareHistory } from '../scripts/evaluation/stage-audit.mjs'
import { allocateEvidence, fits, limits, packTurns, rankConversations, selectTurns } from '../scripts/evaluation/multistage.mjs'
import { TurnIndex, searchIndex } from '../scripts/evaluation/turn-index.mjs'

function history(...sessions) {
  return prepareHistory({
    haystack_sessions: sessions.map(lines => lines.map((content,i) => ({ content, role: i%2 ? 'assistant' : 'user' }))),
    haystack_dates: sessions.map(() => '2020/02/01'), haystack_session_ids: sessions.map((_,i) => String(i)),
    answer_session_ids: [],
  }).history
}

function verify(question, corpus, shards) {
  const candidates = rankConversations(question, corpus).filter(s => s.score > 0).slice(0,limits.conversations)
  const expected = packTurns(selectTurns(candidates, Infinity))
  const actual = searchIndex(question, shards)
  assert.equal(actual.totals.sessions,corpus.length)
  assert.equal(actual.totals.turns,corpus.flatMap(s => s.turns).length)
  assert.deepEqual(actual.candidates,candidates.map(s => s.sequence))
  assert.deepEqual(actual.packed.flatMap(t => t.pieces), expected.flatMap(t => t.pieces))
  assert.deepEqual(actual.packed.map(t => t.score),expected.map(t => t.score))
  return actual
}

test('indexed ranking preserves phrase gaps, exact word weights, adjacent replies, ties and split notes', t => {
  const corpus = history(['berries and berry BERRIES', 'strawberry', 'my other berries'],
    ['a'.repeat(15900), 'Wild berries 🍓'.repeat(18)], ['Wild and independent berries', 'café 東京'],
    ...Array.from({length:12}, () => ['Wild berries', 'café 東京', 'fruit']))
  const index = new TurnIndex()
  t.after(() => index.close())
  index.update(corpus.toReversed())
  for (const q of ['Wild and berries?', 'berries berry', 'café 東京', 'Wild fruit other', 'the of', 'absent']) {
    verify(q,corpus,[{ index }])
  }
  assert.match(index.db.prepare('EXPLAIN QUERY PLAN ' + index.lookup.sourceSQL).all('["fruit"]').map(r => r.detail).join(' '),
    /SEARCH postings USING PRIMARY KEY/)
})

test('updates remove stale postings, maintain frequencies and roll back failed batches across reopens', t => {
  const dir = mkdtempSync(join(tmpdir(),'uam-turn-index-'))
  const path = join(dir,'index.sqlite')
  let index = new TurnIndex(path)
  t.after(() => {
    index.close()
    rmSync(dir,{ recursive: true })
  })
  const corpus = history(['Original announcement'],['Marketing announcement'])
  index.update(corpus)
  const [replacement] = history(['Corrected report', 'See updates'])
  index.update([replacement],[2])
  assert.throws(() => index.update([corpus[0],{ sequence: 'bad' }]), /Invalid sequence/)
  index.close()
  index = new TurnIndex(path)
  verify('corrected report',[replacement],[{ index }])
  assert.equal(verify('original marketing announcement',[replacement],[{ index }]).rows,0)
  index.update([], [1])
  assert.deepEqual(verify('updates',[],[{ index }]).totals,{sessions:0,turns:0,lengths:0})
})

test('excluded sessions affect neither ranking nor corpus statistics across shards', t => {
  const corpus = history(['coffee'],['coffee coffee','tea'],['coffee tea','early'],['tea'])
  const primary = new TurnIndex()
  const archive = new TurnIndex()
  t.after(() => { primary.close(); archive.close() })
  primary.update(corpus.slice(0,1))
  archive.update(corpus.slice(1))
  verify('tea coffee',corpus.filter(s => s.sequence!==2),
    [{ index:primary },{ index:archive, exclude:new Set([2]) }])
  assert.throws(() => searchIndex('coffee',[{index:primary},{index:primary}]),/Overlapping/)
})

test('a rare term loads just the matching transcript', t => {
  const corpus = history(['kayak'], ...Array.from({length:64}, () => ['piano','lesson']))
  const index = new TurnIndex()
  t.after(() => index.close())
  index.update(corpus)
  const result = verify('kayak',corpus,[{ index }])
  assert.equal(result.rows,1)
  assert.equal(result.matched,1)
  assert.equal(result.candidates.length,1)
})

test('adaptive packing protects a fare from unrelated ferry questions without changing the shortlist', t => {
  const corpus = history([
    'I took the night ferry from Dublin.', 'Enjoy the trip.', 'My ferry fare was 44 euros.',
    'Thanks for the details.', 'My ferry leaves at eight.',
  ], ...Array.from({ length: 10 }, (_, i) => ['Explain ferry options ' + i]))
  const index = new TurnIndex()
  t.after(() => index.close())
  index.update(corpus)
  const question = 'How much did I spend on the ferry?'
  const baseline = searchIndex(question, [{ index }])
  const adaptive = searchIndex(question, [{ index }], 'adaptive')
  const fare = turn => turn.sequence === 1 && turn.position === 3
  assert.deepEqual(adaptive.candidates, baseline.candidates)
  assert.equal(baseline.packed.some(fare), false)
  assert.equal(adaptive.packed.some(fare), true)
  assert.ok(fits(adaptive.packed.flatMap(t => t.pieces)))
  assert.equal(adaptive.packed.length, limits.excerpts)
  assert.deepEqual(searchIndex(question, [{ index }], 'global'), baseline)
})

test('adaptive allocation preserves competing sources and ignores dates, paths and source number magnitude', () => {
  const query = 'How much did we pay for lodging and airfare?'
  const corpus = history(['We paid 250 for lodging.'], ['Our airfare cost 150.'],
    ...Array.from({ length: 8 }, (_, i) => ['General lodging advice ' + i]))
  const shortlist = rankConversations(query, corpus)
  const pack = input => allocateEvidence(query, input, 'adaptive').map(t => t.content)
  const before = pack(shortlist)
  assert.ok(before.includes('We paid 250 for lodging.'))
  assert.ok(before.includes('Our airfare cost 150.'))
  for (const s of shortlist) {
    s.sequence -= 200
    for (const turn of s.turns) {
      turn.sequence = s.sequence
      for (const p of turn.pieces) {
        p.source = 'x'.repeat(p.source.length)
        p.title = 'I'.repeat(p.title.length)
      }
    }
  }
  assert.deepEqual(pack(shortlist), before)
  assert.deepEqual(pack([]), [])
  assert.throws(() => allocateEvidence(query, [], 'unknown'), /Unknown evidence/)
})

test('allocation cannot recover a session excluded by the lexical shortlist', () => {
  const query = 'How much did we pay for lodging and airfare?'
  const corpus = history(['We paid 250 for lodging.'], ['Our airfare cost 150.'],
    ...Array.from({ length: 10 }, (_, i) => ['General lodging advice ' + i]))
  const shortlisted = rankConversations(query, corpus).slice(0, limits.conversations)
  assert.equal(shortlisted.some(s => s.sequence === 1), false)
  for (const policy of ['global', 'adaptive']) {
    assert.equal(allocateEvidence(query, shortlisted, policy).some(t => t.sequence === 1), false)
  }
})
