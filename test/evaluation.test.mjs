import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { connectorUsage, createSpendLimit, externalAdapter, measuredUsage } from '../scripts/evaluation/adapters.mjs'
import { longMemEval, longMemEvalV2, retrievalQuery } from '../scripts/evaluation/datasets.mjs'
import { pairedInterval, summarize } from '../scripts/evaluation/results.mjs'

test('keeps provider token details as subsets and treats incomplete usage as unknown', () => {
  const usage = measuredUsage({ input_tokens: 50, output_tokens: 5, total_tokens: 55,
    input_tokens_details: { cached_tokens: 12 }, output_tokens_details: { reasoning_tokens: 3 },
  })
  assert.deepEqual(usage, { total: 55, input: 50, output: 5, cached: 12, reasoning: 3 })
  assert.equal(connectorUsage('codex', { type: 'turn.completed', usage: {
    input_tokens: 50, output_tokens: 5, cached_input_tokens: 12, reasoning_output_tokens: 3,
  } }).total, 55)
  assert.equal(connectorUsage('claude', { type: 'result', usage: {
    input_tokens: 30, output_tokens: 5, cache_read_input_tokens: 12, cache_creation_input_tokens: 8,
  } }).total, 55)
  assert.equal(summarize([{ usage, answerCorrect: true }, { usage: null, answerCorrect: false }]).tokensPerCorrect, null)
  assert.equal(summarize([{ usage, answerCorrect: true }, { usage, answerCorrect: false }]).tokensPerCorrect, 110)
  assert.equal(pairedInterval([{ case: 'a', answerCorrect: true }], [{ case: 'b', answerCorrect: true }]), null)
  assert.deepEqual(pairedInterval([{ case: 'a', answerCorrect: false }], [{ case: 'a', answerCorrect: true }]), {
    delta: 1, lower: 1, upper: 1, cases: 1,
  })
})

test('native Drive MCP uses its own discovery and read calls with the fixture folder scope', async () => {
  const seen = []
  const mockFetch = async (url, options) => {
    const request = JSON.parse(options.body)
    seen.push(request)
    assert.equal(url, 'https://drivemcp.googleapis.com/mcp/v1')
    if (request.method !== 'initialize') assert.equal(options.headers['MCP-Session-Id'], 'trial-mcp-session')
    if (request.method === 'notifications/initialized') return new Response(null, { status: 202 })
    let result
    if (request.method === 'initialize') result = { protocolVersion: '2025-11-25' }
    else if (request.params.name === 'search_files') {
      assert.match(request.params.arguments.query, /^'fixture-folder' in ancestors and trashed = false and /)
      result = { structuredContent: { files: [{ id: 'known', title: 'Matched' }, { id: 'unrelated' }] } }
    } else {
      assert.deepEqual(request.params.arguments, { fileId: 'known', includeComments: false })
      result = { structuredContent: { fileContent: 'The latest approved date is June 17.' } }
    }
    const envelope = { jsonrpc: '2.0', id: request.id, result }
    if (request.method === 'initialize') return Response.json(envelope, { headers: { 'MCP-Session-Id': 'trial-mcp-session' } })
    return new Response(`event: message\ndata: ${JSON.stringify(envelope)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const budget = createSpendLimit(0.1, 4)
  const adapter = externalAdapter('google-drive', { folder: 'fixture-folder', token: 'mock', sources: { known: 'project.md' }, usdPerCall: 0.02 }, budget, mockFetch)
  const [result] = await adapter.search({ query: 'approved date' }, 4)
  assert.deepEqual(result, { source: 'project.md', title: 'Matched', text: 'The latest approved date is June 17.', revision: null })
  assert.equal(seen.length, 4)
  await assert.rejects(adapter.search({ query: 'approved date' }, 4), /Evaluation budget would be exceeded/)
  assert.deepEqual(budget.totals(), { calls: 4, reservedUsd: 0.08 })
})

test('pins managed Mem0 native ingestion and search to the evaluation user', async () => {
  const seen = []
  const mockFetch = async (url, options) => {
    const body = JSON.parse(options.body)
    seen.push(body)
    assert.equal(options.headers.Authorization, 'Token mock')
    if (url.endsWith('/add/')) {
      assert.equal(body.user_id, 'uam-eval-mock')
      assert.equal(body.infer, false)
      return Response.json({ results: [{ id: 'mem' }] })
    }
    assert.equal(url, 'https://api.mem0.ai/v3/memories/search/')
    assert.deepEqual(body.filters, { user_id: 'uam-eval-mock' })
    return Response.json({ results: [{ id: 'mem', memory: 'Rule', metadata: { source: 'rule.md', revision: 2 } }] })
  }
  const adapter = externalAdapter('managed-mem0', { user: 'uam-eval-mock', token: 'mock', usdPerCall: 0.02 }, createSpendLimit(0.1, 5), mockFetch)
  await adapter.insert({ source: 'rule.md', revision: 2, date: '2026-08-01', title: 'Rule', markdown: 'Rule' })
  assert.deepEqual(await adapter.search({ query: 'rule' }, 2), [{ source: 'rule.md', title: undefined, revision: 2, text: 'Rule' }])
  assert.equal(seen.length, 2)
})

test('public retrieval preserves the full question when requested and supported by every arm', () => {
  const question = 'Which technique helped improve recall during last summer before taking final language exams using '.padEnd(390, ' ') + 'mnemonics?'
  assert.deepEqual(retrievalQuery(question, 400), { query: question, queryMode: 'question' })
  assert.deepEqual(retrievalQuery(question + '?', 400), {
    query: 'technique helped improve recall during last summer before taking final language exams', queryMode: 'keywords',
  })
  assert.deepEqual(retrievalQuery(question, 200), retrievalQuery(question))
  assert.deepEqual(retrievalQuery('What did I choose?'), { query: 'choose', queryMode: 'keywords' })
})

test('LongMemEval distinguishes finding a session from quoting the marked user statement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uam-sessions-'))
  try {
    const file = join(dir, 'sessions.json')
    const first = { role: 'user', content: 'Moved to the east wing.', has_answer: true }
    const second = { role: 'user', content: ' Now the north wing. ', has_answer: true }
    const item = {
      question_id: 'moves', question_type: 'knowledge-update', question: 'Where is the office?',
      haystack_dates: ['2026/01/03', '2026/01/01', '2026/01/02'], haystack_session_ids: ['new', 'old', 'other'],
      haystack_sessions: [[second], [{ role: 'assistant', content: 'x'.repeat(16000) }, first], [first]],
      answer_session_ids: ['old', 'new'],
    }
    await writeFile(file, JSON.stringify([item, { ...item, question_id: 'moves_abs' },
      { ...item, question_id: 'response', haystack_sessions: [[{ ...second, role: 'assistant' }], [first], [first]] }]))
    const [moves, missing, response] = await Array.fromAsync(longMemEval(file))
    const quote = { source: 'conversation-1-2.md', text: first.content }
    const update = { source: 'conversation-3-1.md', text: second.content.trim() }
    assert.deepEqual(moves.measureSessions([quote, quote]), { matched: 1, required: 2, fullUserTurns: false })
    assert.deepEqual(moves.measureSessions([quote, update]), { matched: 2, required: 2, fullUserTurns: true })
    assert.deepEqual(moves.measureSessions([{ source: 'conversation-1-1.md', text: 'x' },
      { ...quote, source: 'conversation-2-1.md' }, update]), { matched: 2, required: 2, fullUserTurns: false })
    assert.equal(moves.measureSessions([quote, { ...update, text: 'north wing' }]).fullUserTurns, false)
    assert.equal(missing.measureSessions([quote, update]), null)
    assert.equal(response.measureSessions([update]).fullUserTurns, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('imports public dataset sample shapes without exposing reference answers or labeled IDs to retrieval', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uam-evaluation-'))
  try {
    const file = join(dir, 'v1.json')
    await writeFile(file, JSON.stringify([{
      question_id: 'question', question_type: 'knowledge-update', question: 'What is the latest value?', answer: 'PRIVATE RUBRIC',
      question_date: '2026/08/20', haystack_dates: ['2026/08/05', '2026/08/01'], haystack_session_ids: ['answer_session', 'distractor'],
      haystack_sessions: [[{ role: 'user', content: 'New {value}', has_answer: true }], [{ role: 'user', content: 'Old' }]],
      answer_session_ids: ['answer_session'],
    }]))
    const [v1] = await Array.fromAsync(longMemEval(file))
    assert.deepEqual(v1.records.map(({ markdown }) => markdown), ['user: Old', 'user: New {value}'])
    assert.deepEqual(v1.relevant, ['conversation-2-1.md'])
    assert.doesNotMatch(JSON.stringify(v1.records), /has_answer|PRIVATE RUBRIC|answer_session/)
    await mkdir(join(dir, 'haystacks'))
    await writeFile(join(dir, 'haystacks', 'lme_v2_small.json'), '{"image-q":["opaque-traj"]}')
    await writeFile(join(dir, 'questions.jsonl'), '{"id":"image-q","domain":"web","question":"What badge?","answer":"not in corpus","image":"question.png"}\n')
    await writeFile(join(dir, 'trajectories.jsonl'), '{"id":"opaque-traj","domain":"web","goal":"inspect screen","outcome":"success","states":[{"step":1,"accessibility_tree":"Badge count eleven"}]}\n')
    const [v2] = await Array.fromAsync(longMemEvalV2(dir, 'small', 1))
    assert.equal(v2.imageRequired, true)
    assert.match(v2.records[0].markdown, /Badge count eleven/)
    assert.doesNotMatch(JSON.stringify(v2.records), /not in corpus|opaque-traj/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
