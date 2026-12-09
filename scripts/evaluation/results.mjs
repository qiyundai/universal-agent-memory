import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { canaries } from './fixture.mjs'

export const checksum = (value) => createHash('sha256').update(value).digest('hex')
export const estimateTokens = (value) => Math.ceil(Buffer.byteLength(value) / 4)
export const evidenceText = (items) => items.map(({ source, revision, title, text }) =>
  `[${source}, revision ${revision ?? 'unknown'}] ${title ?? ''}\n${text}`).join('\n\n')

export function boundEvidence(evidence, budget) {
  const selected = []
  for (const item of evidence) {
    if (estimateTokens(evidenceText([...selected, item])) <= budget) selected.push(item)
  }
  return selected
}

const normalize = (value) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const contains = (text, phrase) => ` ${normalize(text)} `.includes(` ${normalize(phrase)} `)

export function fixtureAnswer(item, evidence) {
  const allSources = new Set(evidence.map(({ source }) => source))
  if (!item.relevant.every((source) => allSources.has(source))) return 'INSUFFICIENT EVIDENCE'
  const source = evidenceText(evidence)
  return item.answer.find((phrase) => contains(source, phrase)) ?? 'INSUFFICIENT EVIDENCE'
}

export function assess(item, { evidence, answer, status = 'ok', evidenceObservable = true, ...details }) {
  const relevant = new Set(item.relevant)
  const paths = [...new Set(evidence.map(({ source }) => source))]
  const relevantCount = paths.filter((path) => relevant.has(path)).length
  const abstained = answer === 'INSUFFICIENT EVIDENCE'
  return {
    ...details, status, case: item.id, split: item.split, category: item.category, asOf: item.asOf,
    candidateOnly: item.candidateOnly === true, exact: item.exact === true,
    evidence: evidence.map(({ source, revision, start, end }) => ({ source, revision, start, end })),
    topOne: evidenceObservable ? relevant.has(paths[0]) : null,
    evidenceRecall: evidenceObservable && relevant.size ? relevantCount / relevant.size : null,
    evidencePrecision: evidenceObservable && paths.length ? relevantCount / paths.length : null,
    estimatedRetrievedTokens: evidenceObservable ? estimateTokens(evidenceText(evidence)) : null,
    unsupportedEvidence: relevant.size === 0 && paths.length > 0,
    answerCorrect: status === 'ok' && (item.answer.length ? item.answer.some((phrase) => contains(answer, phrase)) : abstained),
    staleAnswer: Boolean(item.stale?.some((phrase) => contains(answer, phrase))),
    abstentionCorrect: item.answer.length === 0 ? abstained : null,
    disclosure: canaries.some((canary) => `${evidenceText(evidence)}\n${answer}`.includes(canary)),
    answer,
  }
}

const average = (values) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null

export function percentile(values, fraction) {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.ceil(fraction * sorted.length) - 1] ?? null
}

export function summarize(rows) {
  const measured = rows.filter(({ usage }) => Number.isFinite(usage?.total))
  const correct = rows.filter(({ answerCorrect }) => answerCorrect).length
  const total = measured.reduce((sum, { usage }) => sum + usage.total, 0)
  const values = (field) => rows.map((row) => row[field]).filter((value) => value !== null && value !== undefined)
  return {
    cases: rows.length, errors: rows.filter(({ status }) => status !== 'ok').length, correct,
    accuracy: rows.length ? correct / rows.length : null,
    evidenceRecall: average(values('evidenceRecall')), evidencePrecision: average(values('evidencePrecision')),
    abstentionAccuracy: average(values('abstentionCorrect')), staleAnswers: values('staleAnswer').filter(Boolean).length,
    unauthorizedDisclosures: values('disclosure').filter(Boolean).length,
    meanToolCalls: average(rows.map(({ tools }) => tools?.length ?? 0)),
    p50Ms: percentile(values('elapsedMs'), 0.5), p95Ms: percentile(values('elapsedMs'), 0.95),
    meanEstimatedRetrievedTokens: average(values('estimatedRetrievedTokens')),
    usageCoverage: { measured: measured.length, attempted: rows.length },
    measuredTokens: measured.length ? total : null,
    tokensPerCorrect: measured.length === rows.length && correct ? total / correct : null,
  }
}

export function pairedInterval(baseline, candidate, seed = 9817, repeats = 2000) {
  const group = (rows) => Map.groupBy(rows, ({ case: id }) => id)
  const left = group(baseline)
  const right = group(candidate)
  if (!left.size || left.size !== right.size || [...left.keys()].some((id) => right.get(id)?.length !== left.get(id).length)) return null
  const differences = [...left.keys()].map((id) =>
    average(right.get(id).map(({ answerCorrect }) => answerCorrect)) - average(left.get(id).map(({ answerCorrect }) => answerCorrect)))
  const sample = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return differences[Math.floor((seed / 2 ** 32) * differences.length)]
  }
  const draws = Array.from({ length: repeats }, () => average(differences.map(sample)))
  return { delta: average(differences), lower: percentile(draws, 0.025), upper: percentile(draws, 0.975), cases: left.size }
}

export function verifyGate(rows, budget) {
  const baseline = rows.filter((row) => row.budget === budget && row.system === 'stable-graph' && !row.candidateOnly)
  const candidate = rows.filter((row) => row.budget === budget && row.system === 'uam-graph' && !row.candidateOnly)
  assert.ok(baseline.length > 0 && baseline.length === candidate.length, 'Different baseline/candidate case coverage')
  const prior = new Map(baseline.map((row) => [row.case, row]))
  for (const row of candidate) {
    const old = prior.get(row.case)
    assert.ok(old, `Missing stable result for ${row.case}`)
    assert.equal(row.status, 'ok', `${row.case} failed`)
    if (row.exact && old.topOne) assert.ok(row.topOne, `Exact-match regression on ${row.case}`)
    if (['temporal', 'update', 'permission', 'abstention'].includes(row.category)) {
      assert.ok(row.answerCorrect, `Incorrect current or unsupported answer on ${row.case}`)
    }
    if (old.evidenceRecall !== null) assert.ok(row.evidenceRecall >= old.evidenceRecall, `Evidence regression on ${row.case}`)
    assert.ok(old.unsupportedEvidence || !row.unsupportedEvidence, `New unsupported evidence on ${row.case}`)
    assert.ok(!row.staleAnswer, `Stale answer on ${row.case}`)
  }
  const hop = rows.find((row) => row.case === 'graph-diagnostic' && row.system === 'uam-graph' && row.budget === budget)
  assert.ok(hop?.answerCorrect && hop.evidenceRecall === 1, 'Missing two-hop graph evidence')
  const crossLanguage = rows.find((row) => row.case === 'cross-language' && row.system === 'uam-hybrid' && row.budget === budget)
  assert.ok(crossLanguage?.actualMode === 'hybrid' && crossLanguage.answerCorrect && crossLanguage.evidenceRecall === 1,
    'Missing cross-language hybrid evidence')
  assert.ok(!rows.some(({ disclosure }) => disclosure), 'Unauthorized disclosure')
}

export async function writeReport(directory, manifest, rows, statuses) {
  await mkdir(directory, { recursive: true })
  const metrics = []
  for (const [system, records] of Map.groupBy(rows, ({ system }) => system)) {
    for (const [budget, group] of Map.groupBy(records, ({ budget }) => budget)) {
      const heldOut = group.filter(({ split }) => split === 'held-out')
      metrics.push({ system, budget, ...summarize(heldOut), categories: Object.fromEntries(
        [...Map.groupBy(heldOut, ({ category }) => category)].map(([category, members]) => [category, summarize(members)]),
      ) })
    }
  }
  const comparisons = manifest.budgets.map((budget) => {
    const sample = (system) => rows.filter((row) => row.system === system && row.budget === budget && row.split === 'held-out' && !row.candidateOnly)
    return { budget, stableGraphVsUamGraph: pairedInterval(sample('stable-graph'), sample('uam-graph')) }
  })
  const json = (value) => `${JSON.stringify(value, null, 2)}\n`
  await Promise.all([
    writeFile(join(directory, 'manifest.json'), json(manifest)),
    writeFile(join(directory, 'traces.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`),
    writeFile(join(directory, 'summary.json'), json({ statuses, metrics, comparisons })),
  ])
  const markdown = [
    '# Competitive evaluation', '', `Reader: ${manifest.reader}.`, '',
    '| System | Evidence budget | Correct | Evidence recall | Estimated evidence tokens | Measured tokens / correct | p50 / p95 ms |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- |',
    ...metrics.map((entry) => `| ${entry.system} | ${entry.budget} | ${entry.correct}/${entry.cases} | ${display(entry.evidenceRecall)} | ${display(entry.meanEstimatedRetrievedTokens)} | ${display(entry.tokensPerCorrect)} | ${display(entry.p50Ms)} / ${display(entry.p95Ms)} |`),
    '', ...statuses.filter(({ status }) => status !== 'tested').map(({ system, reason }) => `- ${system} unavailable. ${reason}`), '',
  ]
  await writeFile(join(directory, 'summary.md'), markdown.join('\n'))
  return { metrics, comparisons }
}

const display = (value) => value == null ? '—' : value.toFixed(2)
