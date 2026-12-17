import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { readArray } from './datasets.mjs'
import { auditCase } from './stage-audit.mjs'
import { evidenceText } from './results.mjs'
import { limits } from './multistage.mjs'
import { writeReport } from './stage-report.mjs'

const { values } = parseArgs({ options: {
  dataset: { type: 'string' }, out: { type: 'string' },
  baseline: { type: 'string' }, oracle: { type: 'string' },
} })
const { dataset, out, baseline, oracle } = values
assert.ok(dataset && out, 'Provide --dataset and --out')
const load = async file => JSON.parse(await readFile(file, 'utf8'))
const mapping = async folder => {
  const order = await load(join(folder, 'order.json'))
  assert.deepEqual(order.toSorted((a, b) => a - b), Array.from({ length: 500 }, (_, i) => i + 1))
  return new Map(order.map((index, i) => [index, i + 1]))
}
const control = baseline && await mapping(baseline)
const prior = oracle && await mapping(oracle)
const subset = oracle && new Set(await load(join(oracle, 'subset.json')))
const sha256 = createHash('sha256').update(await readFile(dataset)).digest('hex')
const records = []
const seen = new Set()
let verified = 0
for await (const raw of readArray(dataset)) {
  const index = records.length + 1
  assert.ok(!seen.has(raw.question_id))
  seen.add(raw.question_id)
  const readEvidence = async (folder, n) => {
    const stored = await load(join(folder, 'retrieval', n + '.json'))
    assert.deepEqual([stored.index, stored.id, stored.question, stored.asOf], [index, raw.question_id, raw.question, raw.question_date])
    assert.equal(stored.text, evidenceText(stored.evidence))
    return stored.evidence
  }
  try {
    const previous = baseline && await readEvidence(baseline, control.get(index))
    const audit = auditCase(raw, previous)
    const replay = Boolean(oracle && subset.has(prior.get(index)))
    if (replay) {
      const original = await readEvidence(oracle, prior.get(index))
      assert.deepEqual(audit.oracle, original)
      verified++
    }
    records.push({ index, question: raw.question, asOf: raw.question_date, replay, ...audit })
  } catch (cause) {
    throw new Error('Failed case ' + index, { cause })
  }
  if (index % 100 === 0) console.log('Verified', index)
}
assert.equal(records.length, 500)
if (oracle) assert.equal(verified, subset.size)
await mkdir(out, { recursive: true })
await writeFile(join(out, 'cases.jsonl'), records.map(row => JSON.stringify(row) + '\n').join(''))
await writeFile(join(out, 'manifest.json'), JSON.stringify({
  sha256, limits, questions: records.length, archivedBaseline: Boolean(baseline), oracleReplays: verified,
}, null, 2))
await writeReport(out, records)
console.log('Wrote stage traces', records.length, 'verified oracle replays', verified)
