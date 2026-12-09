import { readFile } from 'node:fs/promises'
import MarkdownIt from 'markdown-it'
import { downloadModel, loadModel, modelId, modelRevision } from './semantic/model.mjs'

const markdown = new MarkdownIt()
const resultLimit = 3
const passageWords = 120
const passageStride = 100
const rankOffset = 60

function inlineText(tokens) {
  return tokens.map(({ type, content }) => {
    if (type === 'softbreak' || type === 'hardbreak') return ' '
    return content
  }).join('')
}

function passages({ path, title, markdown: source }) {
  const headings = []
  const output = [{ path, text: title }]
  let headingLevel = 0
  for (const token of markdown.parse(source, {})) {
    if (token.type === 'heading_open') {
      headingLevel = Number(token.tag.slice(1))
      headings.length = Math.min(headings.length, headingLevel - 1)
      continue
    }
    if (token.type === 'heading_close') {
      headingLevel = 0
      continue
    }
    if (!['inline', 'fence', 'code_block'].includes(token.type)) continue

    const text = (token.children ? inlineText(token.children) : token.content).trim()
    if (!text) continue
    if (headingLevel) {
      headings[headingLevel - 1] = text
      continue
    }

    const context = [...new Set([title, ...headings.filter(Boolean)])].join(' — ')
    const words = text.split(/\s+/u)
    for (let start = 0; start < words.length; start += passageStride) {
      output.push({ path, text: `${context}\n${words.slice(start, start + passageWords).join(' ')}` })
      if (start + passageWords >= words.length) break
    }
  }
  return output
}

async function embed(extractor, texts) {
  const batchSize = 16
  const embeddings = []
  for (let start = 0; start < texts.length; start += batchSize) {
    const tensor = await extractor(texts.slice(start, start + batchSize), { pooling: 'mean', normalize: true })
    embeddings.push(...tensor.tolist())
  }
  return embeddings
}

function cosine(left, right) {
  return left.reduce((sum, value, index) => sum + value * right[index], 0)
}

function vectorRanking(query, passagesWithVectors) {
  const bestByRecord = new Map()
  for (const { path, vector } of passagesWithVectors) {
    const similarity = cosine(query, vector)
    if (similarity > (bestByRecord.get(path) ?? -Infinity)) bestByRecord.set(path, similarity)
  }
  return [...bestByRecord].map(([path, score]) => ({ path, score }))
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
}

function normalized(value) {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ')
}

function hybridRanking(query, lexical, vector, recordsByPath) {
  const exact = []
  const scores = new Map()
  for (const [rank, path] of lexical.entries()) {
    const record = recordsByPath.get(path)
    if (normalized(query) === normalized(record.title) || normalized(query) === normalized(path)) exact.push(path)
    scores.set(path, 1 / (rankOffset + rank + 1))
  }
  for (const [rank, path] of vector.entries()) {
    scores.set(path, (scores.get(path) ?? 0) + 1 / (rankOffset + rank + 1))
  }
  const exactPaths = new Set(exact)
  const ranked = [...scores].filter(([path]) => !exactPaths.has(path))
    .sort(([leftPath, leftScore], [rightPath, rightScore]) => rightScore - leftScore || leftPath.localeCompare(rightPath))
    .map(([path]) => path)
  return [...exact, ...ranked].slice(0, resultLimit)
}

function readLexicalCases(benchmark, queries, recordsByPath) {
  if (!Array.isArray(benchmark.cases)) throw new Error('Run the lexical retrieval benchmark before evaluating semantic search.')
  const byId = new Map(benchmark.cases.map((entry) => [entry.id, entry]))
  return queries.map((query) => {
    const entry = byId.get(query.id)
    if (!entry || entry.query !== query.query || entry.split !== query.split || entry.kind !== query.kind) {
      throw new Error(`Lexical benchmark does not match the frozen fixture for ${query.id}.`)
    }
    if (entry.recordsWithoutGraph.some((path) => !recordsByPath.has(path))) {
      throw new Error(`Lexical benchmark contains an unknown path for ${query.id}.`)
    }
    return entry.recordsWithoutGraph
  })
}

function latency(timings) {
  const sorted = [...timings].sort((left, right) => left - right)
  const percentile = (fraction) => Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2))
  return { p50Ms: percentile(0.5), p95Ms: percentile(0.95) }
}

function summarize(cases, mode) {
  const positives = cases.filter(({ relevant }) => relevant.length > 0)
  const paraphrases = positives.filter(({ kind }) => kind === 'paraphrase')
  const exact = positives.filter(({ kind }) => kind === 'exact')
  const negatives = cases.filter(({ kind }) => kind === 'negative')
  const topHit = (entry) => entry[mode].some((path) => entry.relevant.includes(path))
  return {
    positiveTopThree: positives.filter(topHit).length,
    positiveQueries: positives.length,
    paraphraseTopThree: paraphrases.filter(topHit).length,
    paraphraseQueries: paraphrases.length,
    exactTopOne: exact.filter((entry) => entry.relevant.includes(entry[mode][0])).length,
    exactQueries: exact.length,
    falsePositiveQueries: negatives.filter((entry) => entry[mode].length > 0).length,
    negativeQueries: negatives.length,
  }
}

function advancement(heldOut, lexical, hybrid) {
  const exactMatchRegressions = heldOut.filter(({ kind, relevant, lexical, hybrid }) =>
    kind === 'exact' && relevant.includes(lexical[0]) && !relevant.includes(hybrid[0]),
  ).length
  const additionalFalsePositives = heldOut.filter(({ kind, lexical, hybrid }) =>
    kind === 'negative' && lexical.length === 0 && hybrid.length !== 0,
  ).length
  const netParaphraseGain = hybrid.paraphraseTopThree - lexical.paraphraseTopThree
  return {
    netParaphraseGain, additionalFalsePositives, exactMatchRegressions,
    meritsSeparateRolloutEvaluation: netParaphraseGain >= 2 && additionalFalsePositives === 0 && exactMatchRegressions === 0,
  }
}

async function evaluate(benchmarkPath) {
  const { records, queries } = await import('./retrieval-fixture.mjs')
  const recordsByPath = new Map(records.map((record) => [record.path, record]))
  const benchmark = JSON.parse(await readFile(benchmarkPath, 'utf8'))
  const lexicalCases = readLexicalCases(benchmark, queries, recordsByPath)
  const chunks = records.flatMap(passages)
  const start = performance.now()
  const extractor = await loadModel()
  const modelLoadMs = performance.now() - start
  let corpusEmbeddingMs
  const rankings = []
  const vectorTimings = []
  try {
    const corpusStart = performance.now()
    const corpusVectors = await embed(extractor, chunks.map(({ text }) => text))
    const passagesWithVectors = chunks.map(({ path }, index) => ({ path, vector: corpusVectors[index] }))
    corpusEmbeddingMs = performance.now() - corpusStart
    for (const { query } of queries) {
      const queryStart = performance.now()
      const [queryVector] = await embed(extractor, [query])
      rankings.push(vectorRanking(queryVector, passagesWithVectors))
      vectorTimings.push(performance.now() - queryStart)
    }
  } finally {
    await extractor.dispose()
  }
  const negativeScores = queries.flatMap(({ split, kind }, index) =>
    split === 'development' && kind === 'negative' ? [rankings[index][0].score] : [],
  )
  if (negativeScores.length === 0) throw new Error('At least one development negative is required to calibrate the cutoff.')
  const cutoff = Math.max(...negativeScores)

  const hybridTimings = []
  const cases = queries.map((entry, index) => {
    const lexical = lexicalCases[index]
    const fusionStart = performance.now()
    const vector = rankings[index].filter(({ score }) => score > cutoff).map(({ path }) => path)
    const hybrid = hybridRanking(entry.query, lexical, vector, recordsByPath)
    hybridTimings.push(vectorTimings[index] + performance.now() - fusionStart)
    return {
      ...entry, lexical: lexical.slice(0, resultLimit), vector: vector.slice(0, resultLimit),
      hybrid,
    }
  })
  const modes = ['lexical', 'vector', 'hybrid']
  const development = cases.filter(({ split }) => split === 'development')
  const heldOut = cases.filter(({ split }) => split === 'held-out')
  const heldOutMetrics = Object.fromEntries(modes.map((mode) => [mode, summarize(heldOut, mode)]))
  return {
    model: modelId, revision: modelRevision, device: 'cpu', dtype: 'q8', cutoff,
    corpusRecords: records.length, corpusPassages: chunks.length, elapsedMs: Math.round(performance.now() - start),
    modelLoadMs: Math.round(modelLoadMs), corpusEmbeddingMs: Math.round(corpusEmbeddingMs),
    latency: { offlineVector: latency(vectorTimings), offlineHybridOverhead: latency(hybridTimings) },
    development: Object.fromEntries(modes.map((mode) => [mode, summarize(development, mode)])),
    heldOut: heldOutMetrics, advancement: advancement(heldOut, heldOutMetrics.lexical, heldOutMetrics.hybrid),
    cases,
  }
}

const [action, benchmarkPath, ...extra] = process.argv.slice(2)
if (action === 'bootstrap' && !benchmarkPath) {
  await downloadModel()
} else if (action === 'evaluate' && benchmarkPath && extra.length === 0) {
  console.log(JSON.stringify(await evaluate(benchmarkPath), null, 2))
} else {
  console.error('Usage: node scripts/retrieval-semantic.mjs bootstrap | evaluate <lexical-benchmark.json>')
  process.exitCode = 1
}
