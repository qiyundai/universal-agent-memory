import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const python = process.platform === 'win32' ? 'python' : 'python3'

export async function openOperatorReceiptTrial({ cwd, kit, tls, pins: sourcePins, initial, services, bearerEnvironment,
  inheritedEnvironment, assertPublic }) {
  await mkdir(cwd)
  const root = kit ? pathToFileURL(kit + '/') : new URL('./portable-operator-receipt-kit/', import.meta.url)
  await Promise.all(['capture.py', 'receipt.py'].map((file) => copyFile(new URL(file, root), join(cwd, file))))

  const key = generateKeyPairSync('ed25519')
  const privateKey = key.privateKey.export({ format: 'pem', type: 'pkcs8' })
  const privateFile = join(cwd, 'operator-private.pem')
  const pins = { ...sourcePins, operator: key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    instance: randomBytes(16).toString('hex'), challenges: Array.from({ length: 3 }, () => randomBytes(16).toString('hex')) }
  assertPublic(JSON.stringify(pins))
  const packet = { fixture: 'Next.js corrected Markdown through HTTPS', receipts: [] }
  const remembered = []
  let initialObservation
  const environment = { ...inheritedEnvironment, ...bearerEnvironment }
  const checkOutput = (output) => {
    assertPublic(output)
    assert.ok(!output.includes(privateKey) && !output.includes(key.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')))
  }
  async function run(args, { reject, env = inheritedEnvironment } = {}) {
    let output
    try {
      output = await execute(python, ['-B', ...args], { cwd, timeout: 15_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env })
    } catch (error) {
      checkOutput(error.stdout ?? '')
      checkOutput(error.stderr ?? '')
      if (reject && error.code === 1) {
        assert.deepEqual(JSON.parse(error.stdout), { accepted: false })
        assert.equal(error.stderr.trim(), reject)
        return
      }
      throw new Error('The operator receipt command failed. ' + (error.stderr ?? '').trim())
    }
    checkOutput(output.stdout)
    checkOutput(output.stderr)
    assert.ok(!reject, 'The operator receipt command unexpectedly accepted invalid evidence.')
    return JSON.parse(output.stdout)
  }
  async function capture(observation, { trusted = true, reject, unavailableWitnesses = 0 } = {}) {
    await writeFile(join(cwd, 'observation.json'), JSON.stringify(observation))
    const refused = services.witnesses.slice(0, unavailableWitnesses).map(({ bearer_env }) => [bearer_env, 'unavailable'])
    const args = ['capture.py', '--openssl', tls.openssl, ...(trusted ? ['--ca-file', tls.caFile] : []),
      'pins.json', 'services.json', 'observation.json', 'operator-private.pem']
    return run(args, { reject, env: { ...environment, ...Object.fromEntries(refused) } })
  }

  const identity = { issuer: sourcePins.issuer, issuer_name: sourcePins.issuer_name, record_id: sourcePins.record_id,
    revision: initial.revision }
  await Promise.all([
    writeFile(join(cwd, 'identity.json'), JSON.stringify(identity)),
    writeFile(join(cwd, 'original.json'), JSON.stringify(initial.bundle))
  ])
  const inspected = await run(['receipt.py', '--openssl', tls.openssl, 'inspect', 'identity.json', 'original.json'])
  assert.equal(inspected.record_id, identity.record_id)
  assert.equal(inspected.revision, identity.revision)
  assert.match(inspected.initial_commitment, /^[0-9a-f]{64}$/u)
  pins.initial_commitment = inspected.initial_commitment
  await writeFile(join(cwd, 'services.json'), JSON.stringify(services))
  await writeFile(privateFile, privateKey, { mode: 0o600 })
  return {
    async capture({ recall, staleRecall, applicability, bundle, sourceRevision, commitment }) {
      const index = packet.receipts.length
      const previous = remembered.at(-1)
      const current = recall.records[0]
      const projected = { id: current.id, revision: current.revision, markdown: current.markdown,
        metadata: { provider: 'sample-store' } }
      const observation = { nonce: pins.challenges[index], recorded_at: new Date().toISOString(),
        previous_revision: previous?.revision ?? null, previous_commitment: previous?.commitment ?? null,
        stale_recall: staleRecall, recall: index === 1 ? { ...recall, records: [projected] } : recall, applicability }
      if (index === 0) {
        initialObservation = observation
        await writeFile(join(cwd, 'pins.json'), JSON.stringify(pins))
        await capture(observation, { trusted: false, reject: 'SSLCertVerificationError' })
        const badRecall = { ...recall, records: [{ ...current, markdown: current.markdown + '\nWrong recall.' }] }
        await capture({ ...observation, recall: badRecall }, { reject: 'recall does not match the issuer-signed record' })
      } else if (index === 1) {
        await capture({ ...observation, stale_recall: recall }, { reject: 'expected withheld predecessor recall' })
        await capture(observation, { unavailableWitnesses: 2, reject: 'insufficient distinct witness approvals' })
      }
      const unavailableWitnesses = index === 1 ? 1 : 0
      const stage = await capture(observation, { unavailableWitnesses })
      assert.deepEqual(stage.issuer_bundle, bundle)
      packet.receipts.push(stage)
      remembered.push({ revision: current.revision, source_revision: sourceRevision, commitment,
        withheld: previous?.revision ?? null, approvals: pins.witnesses.length - unavailableWitnesses })
    },
    async verify() {
      await capture(initialObservation, { reject: 'recall does not match the issuer-signed record' })
      const packetFile = join(cwd, 'packet.json')
      const args = ['receipt.py', '--openssl', tls.openssl, 'verify', 'pins.json']
      const wire = JSON.stringify(packet)
      checkOutput(wire)
      await writeFile(packetFile, wire)
      const verified = await run([...args, 'packet.json'])
      assert.deepEqual(verified, { accepted: true, stages: remembered })
      const altered = { ...packet, receipts: [packet.receipts[0], { ...packet.receipts[1],
        operator_receipt: packet.receipts[2].operator_receipt }, packet.receipts[2]] }
      await writeFile(join(cwd, 'altered.json'), JSON.stringify(altered))
      await run([...args, 'altered.json'], { reject: 'operator receipt does not bind these signed proofs' })
      await rm(join(cwd, 'observation.json'))
      await rm(join(cwd, 'altered.json'))
      return { ...verified, extractedKit: true, originalInspected: true, rejectedUntrustedTls: true, rejectedIncorrectRecall: true,
        rejectedFalseWithholding: true, rejectedInsufficientWitnesses: true, rejectedLateCapture: true,
        rejectedAlteredReceipt: true }
    },
    async close() {
      await rm(privateFile, { force: true })
    }
  }
}
