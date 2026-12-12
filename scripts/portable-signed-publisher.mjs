import { createPublicKey } from 'node:crypto'
import { derivedCommitment, inspectDerived } from './portable-attestations.mjs'
import { inspectRevisionCheckpoint } from './portable-revision-proof.mjs'

export async function publishPortableNote(receiver, sourceRecordId, signing) {
  const record_id = await receiver.copyPublishedMarkdown(sourceRecordId)
  const bundle = await receiver.exportDerived(record_id, signing)
  const checkpoint = receiver.exportDerivedRevisionCheckpoint([record_id], signing)
  const signed = inspectDerived(bundle)
  const { records: [floor] } = inspectRevisionCheckpoint(checkpoint)
  const revision = signed.record.revision
  if (floor?.record_id !== record_id || floor.revision !== revision || floor.commitment !== derivedCommitment(signed)) {
    throw new Error('The published note changed before its checkpoint was issued.')
  }
  receiver.savePublishedBundle(bundle, { issuer: signing.issuer, publicKey: createPublicKey(signing.privateKey) })
  return { record_id, revision, bundle, checkpoint }
}
