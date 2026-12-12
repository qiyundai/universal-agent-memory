import { normalizeWitnessRoster } from './portable-witness-agreement.mjs'
import { canonicalWitnessHandoff, handoffHasQuorum, witnessPolicyDigest } from './portable-witness-handoff.mjs'
import { buildWitnessSnapshot } from './portable-witness-snapshot.mjs'

export function epochWitnessPolicy(policy, epoch) {
  if (epoch === undefined) return { ...policy, storageBinding: policy.binding }
  if (!Number.isSafeInteger(epoch) || epoch < 0 || Object.is(epoch, -0)) throw new TypeError('Provide a nonnegative witness epoch.')
  return { ...policy, epoch, digest: witnessPolicyDigest(policy.binding), storageBinding: JSON.stringify([epoch, policy.binding]) }
}

export function configuredWitnessEpoch(config, fingerprint) {
  if (config?.epoch === undefined) throw new TypeError('Provide an explicit witness epoch and roster.')
  return epochWitnessPolicy(normalizeWitnessRoster(config, fingerprint), config.epoch)
}

export function scopedWitnessHandoff(issuer, pinned, from, to, candidate) {
  const transition = canonicalWitnessHandoff(candidate)
  if (transition?.issuer !== issuer || transition.issuer_key !== pinned.fingerprint ||
    transition.from_epoch !== from.epoch || transition.to_epoch !== to.epoch ||
    to.epoch !== from.epoch + 1 || transition.from_policy !== from.digest || transition.to_policy !== to.digest) {
    throw new TypeError('The handoff does not match the pinned issuer and witness epochs.')
  }
  return transition
}

export function handoffSnapshot(issuer, pinned, from, to, { transition: candidate, checkpoints, staged } = {}) {
  const transition = scopedWitnessHandoff(issuer, pinned, from, to, candidate)
  if (staged !== undefined) {
    if (staged !== true || checkpoints !== undefined) throw new TypeError('Choose either a staged handoff or inline checkpoints.')
    return { transition, staged }
  }
  const snapshot = buildWitnessSnapshot(checkpoints, { issuer, publicKey: pinned.publicKey })
  if (snapshot.digest !== transition.snapshot) throw new TypeError('The checkpoints do not match the handoff snapshot.')
  return { transition, records: snapshot.records }
}

export function verifiedHandoff(issuer, pinned, from, to, handoff, requireInstallation) {
  const snapshot = handoffSnapshot(issuer, pinned, from, to, handoff)
  const { transition } = snapshot
  const { retirement, installation } = handoff
  if (!handoffHasQuorum(retirement, transition, 'retired', from) ||
    (requireInstallation && !handoffHasQuorum(installation, transition, 'installed', to))) {
    throw new TypeError('The handoff lacks the required distinct witness approvals.')
  }
  return snapshot
}
