import { issuerFingerprint } from './portable-attestations.mjs'
import { readAuditResponse, readWitnessAudit } from './portable-witness-audit.mjs'
import { checkpointRows } from './portable-witness-evidence.mjs'

async function request(peer, path, data, signal) {
  try {
    const response = await fetch(peer.endpoint + path, { method: 'POST', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { Authorization: 'Bearer ' + peer.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(data) })
    return await readAuditResponse(response, 260 * 1024)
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

function collectProofs(replies, dispute, publicKey, issuer, allowed, needed, proofs) {
  for (const reply of replies) {
    if (!Array.isArray(reply) || reply.length > 2) continue
    for (const envelope of reply) {
      const rows = checkpointRows(envelope, publicKey, issuer, allowed)
      if (rows?.get(dispute.record_id)?.revision !== dispute.revision) continue
      for (const row of rows.values()) {
        const claim = needed.get(row.record_id)?.find((item) => item.revision === row.revision)
        if (!claim) continue
        const known = proofs.get(claim)
        if (known.size < 2 && !known.has(row.commitment)) known.set(row.commitment, envelope)
      }
    }
  }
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
  const outgoing = new Map(witnesses.map((peer) => [peer, new Map()]))
  let proofRequests = 0
  for (const dispute of disputes) {
    const { record_id, revision } = dispute
    const current = (index) => reports[index]?.get(record_id)
    const covered = (row) => row?.revision > revision || (row?.revision === revision && row.conflict)
    const pending = witnesses.filter((_, index) => !covered(current(index)))
    if (!pending.length) continue
    const branches = proofs.get(dispute)
    if (branches.size < 2) {
      const holders = witnesses.filter((_, index) => current(index)?.revision === revision)
      proofRequests += holders.length
      const replies = await Promise.all(holders.map((peer) => request(peer, '/evidence', { ...scope, record_id, revision }, signal)))
      collectProofs(replies, dispute, publicKey, issuer, allowed, needed, proofs)
    }
    if (branches.size < 2) continue
    dispute.proven = true
    const checkpoints = [...branches.values()]
    const pair = checkpoints.map(({ signature }) => signature).join('.')
    for (const peer of pending) {
      const batches = outgoing.get(peer)
      if (!batches.has(pair)) batches.set(pair, { ...scope, checkpoints, claims: [] })
      batches.get(pair).claims.push({ record_id, revision })
    }
  }
  let submissions = 0
  await Promise.all(witnesses.map(async (peer) => {
    for (const batch of outgoing.get(peer).values()) {
      submissions++
      await request(peer, '/conflict', batch, signal)
    }
  }))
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
