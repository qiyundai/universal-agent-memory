import assert from 'node:assert/strict'
import { test } from 'node:test'
import { outcomeDigest, proposeOutcomeCorrections } from '../scripts/portable-outcomes.mjs'

const original = { id: 'a', revision: 5, markdown: 'Use `alpha` for dispatch. Keep the reference.' }
const neighbor = { id: 'b', revision: 2, markdown: 'Use `gamma` on Fridays.' }
const records = [neighbor, original]
const failed = { operation: 'export', context: { version: 'v2', site: 'west' }, choice: 'alpha', status: 'rejected', seen: [outcomeDigest(original.markdown)] }
const fixed = { ...failed, context: { site: 'west', version: 'v2' }, choice: 'beta', status: 'accepted' }
const success = { ...failed, context: { version: 'v1', site: 'west' }, status: 'accepted' }
const attempts = [failed, success, fixed]

test('outcome matching finds a unique copied choice, preserves its base and binds only the tested context', async () => {
  const replays = []
  const proposals = await proposeOutcomeCorrections({ records, attempts, probe: async ({ context, operation, choice }) => {
    assert.equal(operation, 'export')
    assert.deepEqual(context, failed.context)
    replays.push(choice)
    return choice === 'alpha' ? 'rejected' : 'accepted'
  } })
  assert.deepEqual(replays, ['alpha', 'beta', 'alpha', 'beta'])
  assert.deepEqual(proposals.map(({ record_id, expected_revision, patch }) => ({ record_id, expected_revision, patch })), [{ record_id: original.id, expected_revision: 5,
    patch: { markdown: original.markdown + '\n\nObserved exception for export (site=west, version=v2) only. `alpha` failed the check. `beta` passed.' } }])
})

test('insufficient, ambiguous and conflicting observations never trigger a replay', async () => {
  const probe = () => assert.fail('Unexpected replay')
  for (const values of [[], [failed], [fixed], [fixed, failed], [failed, success], [{ ...failed, seen: [] }, fixed], [failed, fixed, failed],
    [failed, fixed, { ...fixed, choice: 'gamma' }], [failed, { ...fixed, choice: 'alpha' }],
    [failed, { ...fixed, operation: 'unrelated' }], [failed, { ...fixed, context: { version: 'v2' } }],
    [{ ...failed, status: 'unavailable' }, fixed], [failed, { ...fixed, choice: 'beta\nnew text' }]]) {
    assert.deepEqual(await proposeOutcomeCorrections({ records, attempts: values, probe }), [])
  }
  for (const markdown of ['No advice', 'Use `alphabet`', 'Use alpha.csv', 'Use db.alpha', 'Use alpha/beta', 'Use dir/alpha', 'Use `alpha` or `alpha`', 'Use `alpha` or `beta`']) {
    const seen = [outcomeDigest(markdown)]
    assert.deepEqual(await proposeOutcomeCorrections({ records: [{ ...original, markdown }],
      attempts: [{ ...failed, seen }, fixed], probe }), [])
  }
  assert.deepEqual(await proposeOutcomeCorrections({ records: [...records, { ...original, id: 'copy' }], attempts, probe }), [])
})

test('transient failure, unreliable replacement or an unavailable probe cannot promote an exception', async () => {
  for (const evidence of [['accepted'], ['rejected', 'rejected'], ['rejected', 'accepted', 'accepted'],
    ['rejected', 'accepted', 'rejected', 'unavailable']]) {
    assert.deepEqual(await proposeOutcomeCorrections({ records, attempts, probe: () => evidence.shift() }), [])
  }
  for (const context of [{}, { version: 'v2\nmore instructions' }, { team: 12 }]) {
    await assert.rejects(proposeOutcomeCorrections({ records, attempts: [{ ...failed, context }], probe: assert.fail }))
  }
})

test('only the actual plain text shown before an attempt can be amended, even across an asynchronous edit', async () => {
  const markdown = 'Friday sessions usually meet in East Hall.'
  const source = { ...original, markdown }
  const inputs = [{ ...failed, seen: [outcomeDigest(markdown)], choice: 'East Hall' }, { ...fixed, choice: 'West Hall' }]
  const probe = ({ choice }) => {
    Object.assign(source, { revision: 6, markdown: 'East Hall is closed.' })
    return choice === 'East Hall' ? 'rejected' : 'accepted'
  }
  const [proposal] = await proposeOutcomeCorrections({ records: [source], attempts: inputs, probe })
  assert.equal(proposal.expected_revision, 5)
  assert.ok(proposal.patch.markdown.startsWith(markdown))
  assert.deepEqual(await proposeOutcomeCorrections({ records: [source], attempts: inputs, probe: assert.fail }), [])
  await assert.rejects(proposeOutcomeCorrections({ records: [original, source], attempts: inputs, probe: assert.fail }))
})

test('a correction cannot trigger another copy of itself on the next observation', async () => {
  const probe = ({ choice }) => choice === 'alpha' ? 'rejected' : 'accepted'
  const [proposal] = await proposeOutcomeCorrections({ records, attempts, probe })
  const next = { ...original, revision: 6, ...proposal.patch }
  const repeated = [{ ...failed, seen: [outcomeDigest(next.markdown)] }, fixed]
  assert.deepEqual(await proposeOutcomeCorrections({ records: [next], attempts: repeated, probe: assert.fail }), [])
})

test('a new verified result replaces or retires only the confirmed exception for its exact scope', async () => {
  const confirmed = new Map()
  let current = original
  const retry = (before, after, version = 'v2', probe = ({ choice }) => choice === before ? 'rejected' : 'accepted') => {
    const context = { ...failed.context, version }
    const seen = [outcomeDigest(current.markdown)]
    return proposeOutcomeCorrections({ records: [current], attempts: [
      { ...failed, context, choice: before, seen }, { ...fixed, context, choice: after, seen },
    ], confirmed, probe })
  }
  const commit = ([proposal]) => {
    assert.equal(proposal.expected_revision, current.revision)
    current = { ...current, revision: current.revision + 1, ...proposal.patch }
    confirmed.set(current.id, { ...proposal.state, revision: current.revision })
  }
  commit(await retry('alpha', 'beta'))
  commit(await retry('alpha', 'extra', 'v3'))
  assert.deepEqual(await retry('alpha', 'delta', 'v2', assert.fail), [])
  commit(await retry('beta', 'delta'))
  assert.equal(current.markdown.match(/version=v2/g).length, 1)
  assert.ok(current.markdown.includes('`delta` passed.'))
  assert.ok(current.markdown.includes('`extra` passed.'))
  commit(await retry('delta', 'alpha'))
  assert.ok(!current.markdown.includes('version=v2'))
  assert.ok(current.markdown.includes('version=v3'))
  commit(await retry('extra', 'alpha', 'v3'))
  assert.equal(current.markdown, original.markdown)
  commit(await retry('alpha', 'beta'))
  const unchanged = current
  current = { ...unchanged, revision: unchanged.revision + 1 }
  assert.deepEqual(await retry('beta', 'delta', 'v2', assert.fail), [])
  current = { ...unchanged, markdown: unchanged.markdown + ' Edited by owner.' }
  assert.deepEqual(await retry('beta', 'delta', 'v2', assert.fail), [])
  current = unchanged
  confirmed.clear()
  assert.deepEqual(await retry('beta', 'delta', 'v2', assert.fail), [])
})
