import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { evidenceText, pairedInterval } from './results.mjs'

const sum = (rows, fn) => rows.reduce((total, row) => total + Number(fn(row) ?? 0), 0)
const count = (rows, key) => sum(rows, row => row[key])

function summarize(rows) {
  const eligible = rows.filter(r => !r.absent)
  const stats = {
    n: rows.length, answerable: eligible.length, fullyMarked: count(eligible, 'fullyMarked'),
    sessions: count(eligible, 'required'), turns: count(eligible, 'marked'),
    userEligible: eligible.filter(r => r.metrics.packed.user !== null).length,
    losses: Object.fromEntries([...Map.groupBy(rows, r => r.failure)].map(([key, group]) => [key, group.length])),
  }
  for (const key of Object.keys(rows[0].metrics)) {
    const stages = eligible.map(r => r.metrics[key])
    const all = rows.map(r => r.metrics[key])
    stats[key] = {
      sources: count(stages, 'sources'), hits: count(stages, 'hits'), all: count(stages, 'all'),
      turns: count(stages, 'turns'), complete: count(stages, 'complete'),
      ...(all[0].packed !== undefined && {
        user: count(stages, 'user'), maxPacked: Math.max(...all.map(s => s.packed)),
        maxRendered: Math.max(...all.map(s => s.rendered)), maxExcerpts: Math.max(...all.map(s => s.excerpts)),
        meanRendered: count(all, 'rendered') / all.length,
      }),
    }
  }
  return stats
}

function paired(rows, before, after, metric) {
  const eligible = rows.filter(r => !r.absent && r.metrics[before][metric] !== null)
  const scores = key => eligible.map(r => ({ case: r.id, answerCorrect: Number(r.metrics[key][metric]) }))
  return {
    n: eligible.length,
    gained: sum(eligible, r => !r.metrics[before][metric] && r.metrics[after][metric]),
    lost: sum(eligible, r => r.metrics[before][metric] && !r.metrics[after][metric]),
    interval: pairedInterval(scores(before), scores(after), 9817, 10000),
  }
}

function csv(rows) {
  const flat = rows.map(({ index, id, question, category, absent, fullyMarked, marked, required, failure, metrics, replay }) => {
    const fields = { index, id, category, question, absent, fullyMarked, marked, required, failure, replay }
    for (const [key, stage] of Object.entries(metrics)) {
      for (const [name, value] of Object.entries(stage)) {
        fields[key + '_' + name] = absent && ['turns', 'complete', 'hits', 'all', 'user'].includes(name) ? '' : value
      }
    }
    return fields
  })
  const encode = value => {
    const text = String(value ?? '')
    return '"' + (/^\s*[=+@-]/u.test(text) ? "'" : '') + text.replaceAll('"', '""') + '"'
  }
  return [Object.keys(flat[0]), ...flat.map(Object.values)].map(row => row.map(encode).join(',')).join('\r\n') + '\r\n'
}

function report(s) {
  const a = s.all
  const lines = [
    '# LongMemEval-S · Offline multi-stage retrieval',
    '',
    'This measures selected evidence. No reader, judge, embeddings or model inference ran. The experiment scores all transcripts in memory, using original session and turn boundaries. It bypasses the Worker’s full-text index and graph.',
    '',
    '[Case table](cases.csv) · [Stage traces](cases.jsonl) · [Summary](summary.json) · [Configuration](manifest.json)',
    '',
    '## Where evidence was lost',
    '',
    '| Stage | All required conversations / ' + a.answerable + ' | Required conversations found / ' + a.sessions + ' | Marked turns / ' + a.turns + ' | All marked turns / ' + a.fullyMarked + ' |',
    '|---|---:|---:|---:|---:|',
  ]
  const stage = (key, label) => {
    const b = a[key]
    if (b) lines.push('| ' + [label, b.all, b.hits, b.turns, b.complete].join(' | ') + ' |')
  }
  stage('top1', 'First conversation')
  stage('top5', 'First five conversations')
  stage('candidates', 'First ten conversations')
  stage('bestTurn', 'Top turn per candidate')
  stage('selected', 'Top three turns per candidate')
  stage('packed', 'Packed after top three')
  stage('baseline', 'Archived broad retrieval')
  stage('oracle', 'Oracle evidence')
  lines.push('',
    'Each shortlist counts what remains available before packing. Only final evidence goes into the reader format. The same caps apply to every packed comparison, including oracle controls. No score above is answer accuracy.',
    '',
    'Among the ' + a.fullyMarked + ' fully labeled questions, the first loss occurred at conversation retrieval for ' + (a.losses.candidates ?? 0) + ', at turn selection for ' + (a.losses.selected ?? 0) + ', and at packing for ' + (a.losses.packed ?? 0) + '. ' + a.packed.complete + ' retained every marked turn.',
    '',
    '## Fixed-budget controls',
    '',
    '| Final evidence | All conversations | Marked turns | All marked turns | Full user coverage / ' + a.userEligible + ' | Mean rendered bytes |',
    '|---|---:|---:|---:|---:|---:|')
  const controls = { baseline: 'Archived broad retrieval', packOne: 'One turn per candidate', packed: 'Three turns per candidate',
    packFive: 'Five turns per candidate', packAll: 'All turns compete for space', goldPacked: 'Oracle conversations, top three',
    goldAllPacked: 'Oracle conversations, all turns compete', oracleFromCandidates: 'Oracle turns from retrieved conversations', oracle: 'Full oracle' }
  for (const [key, label] of Object.entries(controls)) {
    const b = a[key]
    if (b) lines.push('| ' + [label, b.all, b.turns, b.complete, b.user, Math.round(b.meanRendered)].join(' | ') + ' |')
  }
  lines.push('',
    'Three turns per candidate is the original experiment. One, five and unrestricted are sensitivity checks with the same ranking and downstream budget. The unrestricted check removes the local cutoff only. Each candidate turn still needs to fit the global budget. Oracle conversations replace the candidate set with exactly the required conversations. Oracle turns from retrieved conversations filter the full oracle to candidate sources.',
    '',
    'Given exactly the correct conversations, top-three selection keeps every marked turn for ' + a.goldSelection.complete + ' questions before packing and ' + a.goldPacked.complete + ' after packing. With unrestricted competition and ordinary conversation selection, ' + (a.candidates.complete - a.packAll.complete) + ' fully labeled cases lose required text during global prioritization and packing.',
    '',
    '## Paired comparisons',
    '',
    '| Change | Metric | N | Gained | Lost | Net | 95% interval in percentage points |',
    '|---|---|---:|---:|---:|---:|---:|')
  for (const [comparison, group] of Object.entries(s.paired)) {
    for (const [metric, b] of Object.entries(group)) {
      const ci = [b.interval.lower, b.interval.upper].map(v => (100 * v).toFixed(1)).join(' to ')
      const label = { all: 'All conversations', complete: 'All marked turns', user: 'Full user coverage' }[metric]
      lines.push('| ' + [comparison, label, b.n, b.gained, b.lost, b.gained - b.lost, ci].join(' | ') + ' |')
    }
  }
  lines.push('', 'Intervals use 10,000 paired question resamples with seed 9817. They describe this benchmark and are exploratory.',
    '', '## Complete marked evidence by category', '',
    '| Group | Fully labeled | Broad | Candidates | Top three | Packed | All turns compete |',
    '|---|---:|---:|---:|---:|---:|---:|')
  for (const [label, b] of Object.entries(s.groups)) {
    lines.push('| ' + [label, b.fullyMarked, b.baseline?.complete ?? '—', b.candidates.complete, b.selected.complete,
      b.packed.complete, b.packAll.complete].join(' | ') + ' |')
  }
  if (a.baseline) {
    const lost = s.lostCases.map(index => '#' + index).join(', ') || 'none'
    lines.push('', 'Cases that lost complete marked evidence with unrestricted competition versus the archived broad Worker include ' + lost + '.')
  }
  lines.push('',
    '## Interpretation',
    '',
    'Conversation coverage uses all ' + a.answerable + ' answerable questions. A conversation can span multiple notes. The marked-turn count includes every labeled turn from either speaker, even when a required conversation has no marked turn. Complete coverage requires every marked turn with its speaker label at its exact source offsets. Only questions with a mark in every required conversation qualify. Shorter excerpts may still suffice to answer. Full user coverage uses the older criterion of any complete marked user message in each required conversation.',
    '',
    'All ' + a.n + ' questions were packed and budget checked. The ' + (a.n - a.answerable) + ' abstention cases have no positive coverage target. They are excluded from recall denominators. The oracle includes all marked turns, filling unmarked required conversations with complete user statements in descending distinct query-word overlap, round-robin across conversations. These fallback turns never count as marks.',
    '',
    'The Worker-equivalent limit is 6,144 UTF-8 bytes including metadata with 36-character identifiers. The rendered prompt evidence limit is 8,192 bytes. Each arm allows ten excerpts. Source offsets are UTF-16 positions. Labels and oracle evidence are stored in the audit traces only. The separate reader-input files contain the date, question, case number and selected evidence.',
    '')
  return lines.join('\n')
}

export async function writeReport(out, rows) {
  const groups = Object.fromEntries([...Map.groupBy(rows, r => r.category)].map(([key, values]) => [key, summarize(values)]))
  const replay = rows.filter(r => r.replay)
  if (replay.length) groups['Prior shared misses'] = summarize(replay)
  const pairs = [['packed', 'packAll']]
  if (rows[0].metrics.baseline) pairs.unshift(['baseline', 'packed'], ['baseline', 'packAll'])
  const comparisons = {}
  for (const [before, after] of pairs) {
    const labels = { baseline: 'Broad', packed: 'Top three', packAll: 'Unrestricted' }
    comparisons[labels[before] + ' → ' + labels[after]] = Object.fromEntries(['all', 'complete', 'user'].map(metric =>
      [metric, paired(rows, before, after, metric)]))
  }
  const lostCases = rows.filter(r => !r.absent && r.metrics.baseline?.complete && !r.metrics.packAll.complete).map(r => r.index)
  const summary = { all: summarize(rows), groups, paired: comparisons, lostCases }
  const inputs = key => rows.map(r => JSON.stringify({
    index: r.index, asOf: r.asOf, question: r.question, text: evidenceText(r[key]),
  }) + '\n').join('')
  await Promise.all([
    writeFile(join(out, 'summary.json'), JSON.stringify(summary, null, 2)),
    writeFile(join(out, 'report.md'), report(summary)),
    writeFile(join(out, 'cases.csv'), csv(rows)),
    writeFile(join(out, 'reader-top3.jsonl'), inputs('evidence')),
    writeFile(join(out, 'reader-all-turns.jsonl'), inputs('allTurnEvidence')),
  ])
}
