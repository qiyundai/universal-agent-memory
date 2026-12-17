import { issuerFingerprint } from './portable-attestations.mjs'
import { readAuditResponse, readWitnessAudit } from './portable-witness-audit.mjs'
import { checkpointRows, maxExchangeBytes } from './portable-witness-evidence.mjs'

const unsupported = Symbol('unsupported')

async function request(peer, path, data, signal) {
  try {
    const response = await fetch(peer.endpoint + path, { method: 'POST', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { Authorization: 'Bearer ' + peer.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(data) })
    if (response.status === 404) {
      await response.body?.cancel()
      return unsupported
    }
    return await readAuditResponse(response, maxExchangeBytes)
  } catch {
    return undefined
  }
}

function disagreements(reports, id) {
  const rows = reports.map((report) => report?.get(id)).filter((row) => row?.revision)
  const disputed = []
  for (const [revision, group] of Map.groupBy(rows, (row) => row.revision)) {
    const views = new Set(group.map((row) => row.commitment).filter(Boolean))
    if (views.size > 1 || group.some((row) => row.conflict)) disputed.push(revision)
  }
  return disputed.sort((a, b) => b - a)
}

function disputesIn(reports, recordIds) {
  return recordIds.flatMap((record_id) => disagreements(reports, record_id).map((revision) => ({
    record_id, revision, proven: false,
  })))
}

async function fetchProofs(peer, scope, claims, signal, collect) {
  let requests = 0
  let legacy = false
  while (claims.length && !signal.aborted) {
    const single = legacy || claims.length === 1
    requests++
    const reply = single
      ? await request(peer, '/evidence', { ...scope, ...claims[0] }, signal)
      : await request(peer, '/evidence-batch', { ...scope, claims }, signal)
    if (!single && reply === unsupported) {
      legacy = true
      continue
    }
    const processed = single ? 1 : reply?.processed
    const checkpoints = single ? reply : reply?.checkpoints
    if (!Number.isInteger(processed) || processed < 1 || processed > claims.length ||
      !Array.isArray(checkpoints) || checkpoints.length > 2 * processed) break
    const requested = new Map(claims.slice(0, processed).map(({ record_id, revision }) => [record_id, revision]))
    for (const checkpoint of checkpoints) collect(checkpoint, requested)
    claims = claims.slice(processed)
  }
  return requests
}

function* reportPages(scope, reports) {
  const overhead = Buffer.byteLength(JSON.stringify({ ...scope, reports: [] }))
  let bytes = overhead
  let page = []
  for (const report of reports) {
    const size = Buffer.byteLength(JSON.stringify(report)) + 1
    if (bytes + size > maxExchangeBytes && page.length) {
      yield page
      page = []
      bytes = overhead
    }
    page.push(report)
    bytes += size
  }
  if (page.length) yield page
}

async function sendReports(peer, scope, reports, signal) {
  let submissions = 0
  let legacy = false
  for (const page of reportPages(scope, reports)) {
    if (signal.aborted) break
    if (page.length > 1 && !legacy) {
      submissions++
      if (await request(peer, '/conflict-batch', { ...scope, reports: page }, signal) !== unsupported) continue
      legacy = true
    }
    for (const report of page) {
      if (signal.aborted) break
      submissions++
      await request(peer, '/conflict', { ...scope, ...report }, signal)
    }
  }
  return submissions
}

export async function exchangeWitnessEvidence({ issuer, publicKey, recordIds, witnesses, signal = AbortSignal.timeout(30_000) }) {
  const issuerKey = issuerFingerprint(publicKey)
  const keys = new Set(witnesses.map((peer) => issuerFingerprint(peer.publicKey)))
  const allowed = new Set(recordIds)
  if (!issuerKey || keys.has(issuerKey) || keys.size !== witnesses.length || witnesses.length < 2 || witnesses.length > 16 ||
    !recordIds.length || recordIds.length > 100 || allowed.size !== recordIds.length ||
    new Set(witnesses.map((peer) => peer.endpoint)).size !== witnesses.length) throw new TypeError('Invalid exchange roster or selection.')
  for (const peer of witnesses) {
    const url = new URL(peer.endpoint)
    const local = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)
    if ((!local && url.protocol !== 'https:') || url.origin !== peer.endpoint || !issuerFingerprint(peer.publicKey)) {
      throw new TypeError('Use a pinned witness and an HTTPS or loopback origin.')
    }
  }
  const audit = () => Promise.all(witnesses.map((peer) => readWitnessAudit({ ...peer, endpoint: peer.endpoint + '/check' },
    { issuer, issuerKey, recordIds, signal })))
  const reports = await audit()
  const scope = { issuer, issuer_key: issuerKey, record_ids: recordIds }
  const disputes = disputesIn(reports, recordIds)
  const needed = Map.groupBy(disputes, (claim) => claim.record_id)
  const proofs = new Map(disputes.map((claim) => [claim, new Map()]))
  const pending = new Map()
  const requests = witnesses.map(() => [])
  for (const dispute of disputes) {
    const { record_id, revision } = dispute
    const current = (index) => reports[index]?.get(record_id)
    const covered = (row) => row?.revision > revision || (row?.revision === revision && row.conflict)
    const recipients = witnesses.filter((_, index) => !covered(current(index)))
    if (!recipients.length) continue
    pending.set(dispute, recipients)
    requests.forEach((claims, index) => {
      if (current(index)?.revision === revision) claims.push({ record_id, revision })
    })
  }
  const collect = (envelope, requested) => {
    const rows = checkpointRows(envelope, publicKey, issuer, allowed)
    if (!rows || ![...rows.values()].some((row) => requested.get(row.record_id) === row.revision)) return
    for (const row of rows.values()) {
      const claim = needed.get(row.record_id)?.find((item) => item.revision === row.revision)
      if (!claim) continue
      const known = proofs.get(claim)
      if (known.size < 2 && !known.has(row.commitment)) known.set(row.commitment, envelope)
    }
  }
  const reads = await Promise.all(witnesses.map((peer, index) => fetchProofs(peer, scope, requests[index], signal, collect)))
  const proofRequests = reads.reduce((sum, count) => sum + count, 0)
  const outgoing = new Map(witnesses.map((peer) => [peer, new Map()]))
  const sent = new Set()
  for (const [dispute, recipients] of pending) {
    const { record_id, revision } = dispute
    const branches = proofs.get(dispute)
    if (branches.size < 2) continue
    dispute.proven = true
    if (sent.has(record_id)) continue
    sent.add(record_id)
    const checkpoints = [...branches.values()]
    const pair = checkpoints.map(({ signature }) => signature).sort().join('.')
    for (const peer of recipients) {
      const batches = outgoing.get(peer)
      if (!batches.has(pair)) batches.set(pair, { checkpoints, claims: [] })
      batches.get(pair).claims.push({ record_id, revision })
    }
  }
  const writes = await Promise.all(witnesses.map((peer) => sendReports(peer, scope, outgoing.get(peer).values(), signal)))
  const submissions = writes.reduce((sum, count) => sum + count, 0)
  const final = submissions ? await audit() : reports
  if (submissions) {
    for (const claim of disputesIn(final, recordIds)) {
      if (!needed.get(claim.record_id)?.some(({ revision }) => revision === claim.revision)) disputes.push(claim)
    }
  }
  for (const dispute of disputes) {
    dispute.confirmed = final.filter((report) => {
      const row = report?.get(dispute.record_id)
      return row?.revision === dispute.revision && row.conflict
    }).length
    dispute.advanced = final.filter((report) => report?.get(dispute.record_id)?.revision > dispute.revision).length
  }
  const reachable = final.filter(Boolean).length
  return { reachable, proofRequests, submissions, disputes,
    complete: reachable === witnesses.length && disputes.every(({ confirmed, advanced }) => confirmed + advanced === witnesses.length) }
}
