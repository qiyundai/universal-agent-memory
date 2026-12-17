import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { compatibleEmbedder, compatibleReader, createSpendLimit, externalAdapter, readerInstruction } from './evaluation/adapters.mjs'
import { longMemEval, longMemEvalV2, retrievalQuery } from './evaluation/datasets.mjs'
import { cases, events, snapshot, snapshotDates, spaces } from './evaluation/fixture.mjs'
import { assess, boundEvidence, checksum, estimateTokens, evidenceText, fixtureAnswer, verifyGate, writeReport } from './evaluation/results.mjs'
import { checkIsolation, openWorker, retrieve } from './evaluation/worker.mjs'

const previousStable = '1442b5283e25a528593580a75038b7dd4abaf197'
const externalNames = ['google-drive', 'notion-mcp', 'notion-ai', 'obsidian', 'managed-mem0', 'graphiti', 'native-chatgpt', 'native-claude']
const stableSystems = ['stable-lexical', 'stable-graph']
const candidateSystems = ['uam-lexical', 'uam-hybrid', 'uam-graph', 'uam-hybrid-graph']
const localSystems = ['markdown-files', 'full-history', 'no-memory', 'oracle-evidence']
const resultLimit = 5
const fixtureSha256 = checksum(JSON.stringify({ cases, events }))

const { values: args, positionals: [command, ...extra] } = parseArgs({ allowPositionals: true, options: {
  baseline: { type: 'string', default: '.generated/evaluation/stable' },
  bundle: { type: 'string', default: '.generated/build' },
  out: { type: 'string' },
  'baseline-only': { type: 'boolean', default: false },
  'reader-url': { type: 'string' },
  'reader-model': { type: 'string' },
  'embedding-url': { type: 'string' },
  'embedding-model': { type: 'string' },
  'external-config': { type: 'string' },
  dataset: { type: 'string' },
  'dataset-revision': { type: 'string' },
  'case-limit': { type: 'string' },
  'full-question': { type: 'boolean', default: false },
  tier: { type: 'string', default: 'small' },
  'system': { type: 'string', multiple: true },
  repeats: { type: 'string' },
} })

function fileSearch(item, notes) {
  const terms = [...new Set(item.query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
  return notes.map((entry) => {
    const content = `${entry.title}\n${entry.text}`.toLowerCase()
    return { entry, score: terms.filter((term) => content.includes(term)).length }
  }).filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score || left.entry.source.localeCompare(right.entry.source))
    .slice(0, resultLimit).map(({ entry }) => entry)
}

function snapshotHistory(asOf) {
  const revisions = new Map()
  return events.filter(({ date, space }) => date <= asOf && space === spaces.team).map(({ source, title, markdown: text, date }) => {
    const revision = (revisions.get(source) ?? 0) + 1
    revisions.set(source, revision)
    return { source, revision, title: `${title} (${date})`, text }
  })
}

function localEvidence(system, item, budget) {
  const notes = snapshot(item.asOf).map(({ markdown: text, ...entry }) => ({ ...entry, text }))
  switch (system) {
    case 'markdown-files': return { evidence: fileSearch(item, notes), tools: ['markdown-search'] }
    case 'oracle-evidence': return { evidence: notes.filter(({ source }) => item.relevant.includes(source)), tools: [] }
    case 'no-memory': return { evidence: [], tools: [] }
    case 'full-history': {
      const history = snapshotHistory(item.asOf)
      return estimateTokens(evidenceText(history)) <= budget
        ? { evidence: history, tools: [] }
        : { evidence: [], tools: [], status: 'budget-exceeded' }
    }
  }
  throw new Error(`Unknown local system ${system}`)
}

function gitHead() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
}

async function externalConfig() {
  if (!args['external-config']) return null
  const config = JSON.parse(await readFile(args['external-config'], 'utf8'))
  assert.equal(config.testAccountsOnly, true, 'Use approved disposable test accounts for external evaluations')
  assert.ok(config.systems && Object.keys(config.systems).every((name) => externalNames.includes(name)), 'Unknown external system')
  for (const [name, settings] of Object.entries(config.systems)) {
    assert.ok(typeof settings.tier === 'string' && settings.tier, `Record the plan or version for ${name}`)
    assert.ok(!Object.hasOwn(settings, 'token'), 'Reference a credential through tokenEnv')
  }
  return { ...config, budget: createSpendLimit(config.maxUsd, config.maxCalls) }
}

function evidenceProvider(external, system, asOf) {
  const shared = external.systems[system]
  const variant = shared.snapshots?.[asOf]
  if (!variant) return null
  const config = { ...shared, ...variant }
  assert.ok(!Object.hasOwn(variant, 'token'), 'Reference a credential through tokenEnv')
  config.token = config.tokenEnv ? process.env[config.tokenEnv] : undefined
  if (config.tokenEnv && !config.token) return null
  return externalAdapter(system, config, external.budget)
}

async function nativeTraces(external, rows, statuses) {
  for (const system of ['native-chatgpt', 'native-claude']) {
    const input = external?.systems[system]?.trace
    if (!input) continue
    const trace = JSON.parse(await readFile(input, 'utf8'))
    assert.equal(trace.fixtureSha256, fixtureSha256, `Wrong fixture in ${system} trace`)
    assert.equal(trace.testAccountOnly, true, `Expected an isolated ${system} account`)
    assert.ok(typeof trace.model === 'string' && ['on', 'off'].includes(trace.nativeMemory), `Record ${system} model and memory setting`)
    const sessions = new Set()
    for (const run of trace.runs) {
      const item = cases.find(({ id }) => id === run.caseId)
      assert.ok(item && run.session && !sessions.has(run.session) && typeof run.answer === 'string', `Invalid ${system} session`)
      sessions.add(run.session)
      rows.push(assess(item, {
        evidence: [], evidenceObservable: false, usage: null, tools: [], answer: run.answer,
        system, budget: null, elapsedMs: run.elapsedMs ?? null, track: 'native-product', model: trace.model,
        nativeMemory: trace.nativeMemory,
      }))
    }
    if (sessions.size) statuses.set(system, { system, status: 'tested' })
  }
}

async function evaluate() {
  const gate = command === 'ci'
  assert.ok(!gate || (!args['baseline-only'] && !args['reader-url'] && !args['external-config'] && !args['embedding-url']), 'CI uses the deterministic local fixture')
  const baselineRoot = resolve(args.baseline)
  const candidateBundle = resolve(args.bundle)
  const stableRevision = (await readFile(join(baselineRoot, '.revision'), 'utf8')).trim()
  assert.equal(stableRevision, previousStable, 'The baseline checkout does not use the pinned stable revision')
  const budgets = gate ? [512] : [128, 256, 512, 1024]
  const repeats = Number(args.repeats ?? 1)
  assert.ok(Number.isInteger(repeats) && repeats >= 1 && repeats <= 5 && (!gate || repeats === 1), 'Choose one to five repetitions')
  assert.equal(Boolean(args['reader-url']), Boolean(args['reader-model']), 'Provide both the reader URL and exact model ID')
  assert.equal(Boolean(args['embedding-url']), Boolean(args['embedding-model']), 'Provide both the embedding URL and exact model ID')
  const localReader = args['reader-url'] && compatibleReader({ url: args['reader-url'], model: args['reader-model'] })
  const embed = args['embedding-url'] && compatibleEmbedder({ url: args['embedding-url'], model: args['embedding-model'] })
  const reader = localReader || ((item, evidence) => ({ answer: fixtureAnswer(item, evidence), usage: null }))
  const external = await externalConfig()
  const rows = []
  const statuses = new Map()
  const stopped = new Set()
  for (const asOf of snapshotDates) {
    const snapshotEvents = events.filter(({ date }) => date <= asOf)
    const baseline = await openWorker(join(baselineRoot, '.generated/build'), join(baselineRoot, 'migrations'), snapshotEvents)
    let candidate
    try {
      if (!args['baseline-only']) candidate = await openWorker(candidateBundle, 'migrations', snapshotEvents, { hybrid: true, embed })
      if (asOf === snapshotDates.at(-1)) {
        await checkIsolation(baseline, false)
        if (candidate) await checkIsolation(candidate, true)
      }
      const externalAdapters = new Map()
      for (const name of Object.keys(external?.systems ?? {})) {
        if (['native-chatgpt', 'native-claude'].includes(name)) continue
        const provider = evidenceProvider(external, name, asOf)
        if (provider) {
          if (name === 'managed-mem0' && external.systems[name].snapshots[asOf].ingest === true) {
            for (const record of snapshot(asOf)) await provider.insert(record)
          }
          externalAdapters.set(name, provider)
        }
      }
      const names = [...stableSystems, ...(candidate ? candidateSystems : []), ...localSystems, ...externalAdapters.keys()]
      for (const repetition of Array.from({ length: repeats }, (_, i) => i + 1)) {
        for (const item of cases.filter((entry) => entry.asOf === asOf)) {
          for (const budget of budgets) {
            for (const system of names) {
              if (item.candidateOnly && stableSystems.includes(system)) continue
              if (stopped.has(system)) continue
              const started = performance.now()
              let retrieved
              if (stableSystems.includes(system)) retrieved = await retrieve(baseline, system, item, resultLimit, budget)
              else if (candidateSystems.includes(system)) retrieved = await retrieve(candidate, system, item, resultLimit, budget)
              else if (externalAdapters.has(system)) {
                const adapter = externalAdapters.get(system)
                const before = adapter.calls.length
                try {
                  if (adapter.answer) {
                    if (budget !== budgets[0]) continue
                    const { answer, model, usage } = await adapter.answer(item)
                    rows.push(assess(item, { evidence: [], evidenceObservable: false, answer, model, usage,
                      system, budget: null, repetition, elapsedMs: performance.now() - started,
                      tools: adapter.calls.slice(before), track: 'native-product',
                    }))
                    statuses.set(system, { system, status: 'tested' })
                    continue
                  }
                  const evidence = await adapter.search(item, resultLimit)
                  retrieved = { evidence, tools: adapter.calls.slice(before) }
                } catch (error) {
                  stopped.add(system)
                  statuses.set(system, { system, status: 'incomplete', reason: `Adapter stopped (${error.name})` })
                  continue
                }
              } else retrieved = localEvidence(system, item, budget)
              if (retrieved.status === 'budget-exceeded') continue
              const evidence = boundEvidence(retrieved.evidence, budget)
              const verdict = await reader(item, evidence)
              rows.push(assess(item, {
                ...verdict, evidence, system, budget, repetition, actualMode: retrieved.actualMode,
                elapsedMs: performance.now() - started, tools: retrieved.tools,
              }))
              statuses.set(system, { system, status: 'tested' })
            }
          }
        }
      }
    } finally {
      await Promise.all([baseline.close(), candidate?.close()])
    }
  }
  await nativeTraces(external, rows, statuses)
  for (const system of externalNames) {
    if (!statuses.has(system)) statuses.set(system, { system, status: 'unavailable', reason: 'No confirmed fixture account or trace configured' })
  }
  await mkdir('.generated/evaluation', { recursive: true })
  const directory = args.out ?? await mkdtemp('.generated/evaluation/run-')
  const manifest = {
    schema: 1, suite: 'chronological-company', track: 'equal-corpus retrieval and question answering',
    sourceRevision: gitHead(), baseline: stableRevision, baselineWorkerSha256: checksum(await readFile(join(baselineRoot, '.generated/build/worker.js'))),
    candidateWorkerSha256: args['baseline-only'] ? null : checksum(await readFile(join(candidateBundle, 'worker.js'))),
    fixtureSha256, snapshotDates, budgets, resultLimit, repeats,
    reader: localReader ? args['reader-model'] : 'Deterministic fixture answer checker',
    embedder: args['embedding-model'] ?? 'Deterministic local fixture vectors',
    readerPromptSha256: localReader ? checksum(readerInstruction) : null,
    usageKind: localReader ? 'reported by local model, unbilled' : 'no model calls',
    externalSpend: external?.budget.totals() ?? null,
    externalConfigurations: Object.fromEntries(Object.entries(external?.systems ?? {}).map(([name, config]) => [name, { tier: config.tier }])),
  }
  await writeReport(directory, manifest, rows, [...statuses.values()])
  console.log(`Evaluation report: ${resolve(directory)}`)
  if (gate) verifyGate(rows, budgets[0])
}

async function evaluatePublic() {
  assert.ok(args.dataset && args['dataset-revision'], 'Supply the downloaded dataset path and pinned dataset revision')
  const v1 = command === 'longmemeval'
  const limit = args['case-limit'] ? Number(args['case-limit']) : Infinity
  assert.ok(limit > 0 && (Number.isInteger(limit) || limit === Infinity), 'Case limit must be a positive integer')
  assert.ok(args['reader-url'] && args['reader-model'], 'Public QA requires a fixed local reader URL and model')
  assert.equal(Boolean(args['embedding-url']), Boolean(args['embedding-model']), 'Provide both the embedding URL and exact model ID')
  const reader = compatibleReader({ url: args['reader-url'], model: args['reader-model'] })
  const embed = args['embedding-url'] && compatibleEmbedder({ url: args['embedding-url'], model: args['embedding-model'] })
  const candidates = v1 ? [...candidateSystems, 'uam-dialogue-graph', 'uam-second-pass-graph', 'uam-protected-graph', 'uam-broader-graph', 'uam-selective-graph'] : candidateSystems
  const permitted = [...stableSystems, ...candidates, ...localSystems].filter((system) => v1 || system !== 'oracle-evidence')
  const systems = args.system ?? ['stable-graph', 'uam-graph', 'markdown-files', 'no-memory']
  const queryLimit = systems.some((system) => stableSystems.includes(system)) ? 200 : 400
  const fullQuestionLimit = args['full-question'] ? queryLimit : 0
  assert.ok(systems.every((system) => permitted.includes(system)), 'Unknown or unsupported benchmark arm')
  assert.ok(!systems.some((system) => system.includes('hybrid')) || embed, 'Public hybrid runs require an actual local embedding model')
  const budgets = [256, 512, 1024, 2048]
  const baselineRoot = resolve(args.baseline)
  if (systems.some((system) => stableSystems.includes(system))) {
    assert.equal((await readFile(join(baselineRoot, '.revision'), 'utf8')).trim(), previousStable)
  }
  const suite = v1 ? longMemEval(args.dataset) : longMemEvalV2(args.dataset, args.tier, limit)
  const rows = []
  const skipped = []
  let processed = 0
  for await (const { measureSessions, ...item } of suite) {
    if (processed++ >= limit) break
    if (item.imageRequired) {
      skipped.push({ case: item.id, reason: 'Question requires a screenshot; this run uses the text-only V2 adapter' })
      continue
    }
    const { query, queryMode } = retrievalQuery(item.question, fullQuestionLimit)
    item.query = query
    let stable
    let candidate
    try {
      if (systems.some((system) => stableSystems.includes(system))) {
        stable = await openWorker(join(baselineRoot, '.generated/build'), join(baselineRoot, 'migrations'), item.records, { bulk: true })
      }
      if (systems.some((system) => candidates.includes(system))) {
        candidate = await openWorker(args.bundle, 'migrations', item.records, { hybrid: Boolean(embed), embed, bulk: true })
      }
      const notes = item.records.map(({ markdown: text, ...record }) => ({ ...record, text }))
      for (const budget of budgets) {
        for (const system of systems) {
          const started = performance.now()
          let retrieved
          if (stableSystems.includes(system)) retrieved = await retrieve(stable, system, item, resultLimit, budget)
          else if (candidates.includes(system)) retrieved = await retrieve(candidate, system, item, resultLimit, budget)
          else if (system === 'markdown-files') retrieved = { evidence: fileSearch(item, notes), tools: ['markdown-search'] }
          else if (system === 'oracle-evidence') retrieved = { evidence: notes.filter(({ source }) => item.relevant.includes(source)), tools: [] }
          else if (system === 'no-memory') retrieved = { evidence: [], tools: [] }
          else if (estimateTokens(evidenceText(notes)) <= budget) retrieved = { evidence: notes, tools: [] }
          else {
            skipped.push({ case: item.id, system, budget, reason: 'Full history exceeds the evidence budget' })
            continue
          }
          const evidence = boundEvidence(retrieved.evidence, budget)
          const answer = await reader(item, evidence)
          const relevant = new Set(item.relevant)
          const returned = new Set(evidence.map(({ source }) => source))
          const matched = [...returned].filter((source) => relevant.has(source)).length
          rows.push({ case: item.id, category: item.category, domain: item.domain, budget, system, queryMode, actualMode: retrieved.actualMode,
            hypothesis: answer.answer, usage: answer.usage, tools: retrieved.tools,
            elapsedMs: performance.now() - started, estimatedRetrievedTokens: estimateTokens(evidenceText(evidence)),
            evidence: [...returned], evidenceRecall: relevant.size ? matched / relevant.size : null,
            evidencePrecision: v1 && returned.size ? matched / returned.size : null,
            sessionCoverage: measureSessions?.(evidence),
          })
        }
      }
    } finally {
      await Promise.all([stable?.close(), candidate?.close()])
    }
  }
  await mkdir('.generated/evaluation', { recursive: true })
  const directory = args.out ?? await mkdtemp('.generated/evaluation/public-')
  await mkdir(directory, { recursive: true })
  const manifest = { schema: 1, benchmark: command, tier: args.tier, modality: 'text-only', sourceRevision: gitHead(),
    datasetRevision: args['dataset-revision'], reader: args['reader-model'], readerPromptSha256: checksum(readerInstruction),
    embeddings: args['embedding-model'] ?? null, budgets, systems, fullQuestionLimit, eligibleCases: new Set(rows.map((row) => row.case)).size,
    skipped, scoring: 'Answers emitted for benchmark scoring; accuracy is pending independent adjudication',
  }
  await writeFile(join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  await writeFile(join(directory, 'traces.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  for (const [system, records] of Map.groupBy(rows, (row) => row.system)) {
    for (const [budget, group] of Map.groupBy(records, (row) => row.budget)) {
      const predictions = group.map(({ case: id, hypothesis }) => JSON.stringify({ question_id: id, hypothesis }))
      await writeFile(join(directory, `${system}-${budget}.jsonl`), predictions.join('\n') + '\n')
    }
  }
  console.log(`Benchmark answers: ${resolve(directory)}`)
}

assert.ok(['baseline-revision', 'ci', 'local', 'longmemeval', 'longmemeval-v2'].includes(command) && extra.length === 0,
  'Usage: node scripts/evaluation.mjs <baseline-revision|local|ci|longmemeval|longmemeval-v2> [options]')
if (command === 'baseline-revision') console.log(previousStable)
else if (command === 'local' || command === 'ci') await evaluate()
else await evaluatePublic()
