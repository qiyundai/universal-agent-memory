import { createPrivateKey } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { issuerFingerprint } from './portable-attestations.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { publishPortableNote } from './portable-signed-publisher.mjs'
import { exchangeWitnessEvidence } from './portable-witness-exchange.mjs'
import { openPublicationReconciler } from './portable-signed-reconcile.mjs'
import { openRevisionWitnessService, openSignedIssuerService } from './portable-signed-service.mjs'

const text = z.string().refine((value) => value.trim().length > 0 && value.isWellFormed() && !value.includes('\0'))
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u).refine((value) => value.trim() === value)
const issuerName = z.string().max(256).pipe(text)
const recordId = z.string().max(128).pipe(text)
const listener = { port: z.int().min(0).max(65535), database: text }
const publication = z.strictObject({
  stateFile: text,
  sourceRecordIds: z.array(recordId).min(1),
  pollIntervalMs: z.int().min(1).max(2_147_483_647).default(2000),
  witnessAuditIntervalMs: z.int().min(1).max(2_147_483_647).optional(),
  witnesses: z.array(z.strictObject({ endpoint: text, tokenEnv: envName,
    audit: z.strictObject({ endpoint: text, tokenEnv: envName, publicKeyFile: text }).optional(),
  })).min(1),
})
const configuration = z.discriminatedUnion('role', [
  z.strictObject({
    role: z.literal('issuer'), ...listener,
    source: z.strictObject({ endpoint: text, spaceId: recordId, tokenEnv: envName }),
    issuer: issuerName, signingKeyFile: text.optional(), retainMarkdownHistory: z.union([z.boolean(), z.literal('paged')]).optional(),
    readers: z.array(z.strictObject({ tokenEnv: envName, principal: text, bundleRecordIds: z.array(recordId).optional(),
      historyRecordIds: z.array(recordId).optional(), pagedHistoryRecordIds: z.array(recordId).optional() })).min(1),
    publication: publication.optional(),
  }),
  z.strictObject({
    role: z.literal('witness'), ...listener,
    signingKeyFile: text,
    issuers: z.record(issuerName, text).refine((entries) => Object.keys(entries).length > 0),
    readTokenEnv: envName, checkpointTokenEnv: envName, exchangeTokenEnv: envName.optional(),
  }),
  z.strictObject({
    role: z.literal('exchange'), pollIntervalMs: z.int().min(1000).max(2_147_483_647).default(60_000),
    issuer: issuerName, publicKeyFile: text, recordIds: z.array(recordId).min(1).max(100),
    witnesses: z.array(z.strictObject({ endpoint: text, publicKeyFile: text, tokenEnv: envName })).min(2).max(16),
  }),
])

class HostError extends Error {}

function credential(name) {
  const token = Object.hasOwn(process.env, name) ? process.env[name] : undefined
  if (!token || token.trim() !== token || !/^[A-Za-z0-9._~+/-]+=*$/u.test(token)) {
    throw new HostError('Set each required bearer environment variable to a valid token.')
  }
  return token
}

async function readConfiguration(file) {
  let value
  try {
    value = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    throw new HostError('Could not read the host configuration as JSON.')
  }
  const config = configuration.safeParse(value)
  if (!config.success) throw new HostError('The host configuration does not match the issuer or witness schema.')
  return config.data
}

async function signingKey(file) {
  try {
    const key = createPrivateKey(await readFile(file))
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Invalid signing key.')
    return key
  } catch {
    throw new HostError('Could not load an Ed25519 private signing key.')
  }
}

async function loadPublicKey(directory, file) {
  const publicKey = await readFile(resolve(directory, file), 'utf8')
  if (!issuerFingerprint(publicKey)) throw new Error('Invalid Ed25519 public key.')
  return publicKey
}

async function issuerPins(entries, directory) {
  try {
    return Object.fromEntries(await Promise.all(Object.entries(entries).map(async ([issuer, file]) =>
      [issuer, await loadPublicKey(directory, file)])))
  } catch {
    throw new HostError('Could not load the configured Ed25519 public issuer keys.')
  }
}

async function publicationWitness({ endpoint, tokenEnv, audit }, directory) {
  const token = credential(tokenEnv)
  if (!audit) return { endpoint, token }
  let publicKey
  try {
    publicKey = await loadPublicKey(directory, audit.publicKeyFile)
  } catch {
    throw new HostError('Could not load the configured Ed25519 witness audit public key.')
  }
  return { endpoint, token, audit: { endpoint: audit.endpoint, token: credential(audit.tokenEnv), publicKey } }
}

function sourceReceiver(config, directory, { paceSource = false } = {}) {
  const { endpoint, spaceId, tokenEnv } = config.source
  return new PortableReceiver({ file: resolve(directory, config.database), endpoint, spaceId, token: credential(tokenEnv), paceSource })
}

async function serveIssuer(config, directory) {
  const receiver = sourceReceiver(config, directory, { paceSource: true })
  const readers = config.readers.map(({ tokenEnv, principal, bundleRecordIds, historyRecordIds, pagedHistoryRecordIds }) =>
    ({ token: credential(tokenEnv), principal, bundleRecordIds, historyRecordIds, pagedHistoryRecordIds }))
  return openSignedIssuerService(receiver, { port: config.port, issuer: config.issuer, readers })
}

async function serveWitness(config, directory) {
  const readToken = credential(config.readTokenEnv)
  const checkpointToken = credential(config.checkpointTokenEnv)
  const privateKey = await signingKey(resolve(directory, config.signingKeyFile))
  const issuers = await issuerPins(config.issuers, directory)
  const exchangeToken = config.exchangeTokenEnv && credential(config.exchangeTokenEnv)
  const witness = new PortableRevisionWitness({ file: resolve(directory, config.database), issuers, privateKey,
    exchange: Boolean(exchangeToken) })
  return openRevisionWitnessService(witness, { port: config.port, readToken, checkpointToken, exchangeToken })
}

async function exchange(config, directory, follow) {
  if (config.role !== 'exchange' || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new HostError('Provide an exchange configuration and enable TLS verification.')
  }
  const publicKey = await loadPublicKey(directory, config.publicKeyFile)
  const witnesses = await Promise.all(config.witnesses.map(async ({ endpoint, publicKeyFile, tokenEnv }) => ({
    endpoint, publicKey: await loadPublicKey(directory, publicKeyFile), token: credential(tokenEnv),
  })))
  const options = { issuer: config.issuer, publicKey, recordIds: config.recordIds, witnesses }
  if (!follow) {
    const result = await exchangeWitnessEvidence(options)
    console.log(JSON.stringify(result))
    if (!result.complete) process.exitCode = 2
    return
  }
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    let previous
    while (!controller.signal.aborted) {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
      const result = await exchangeWitnessEvidence({ ...options, signal })
      if (controller.signal.aborted) break
      const report = JSON.stringify(result)
      if (report !== previous) console.log(report)
      previous = report
      await delay(config.pollIntervalMs, undefined, { signal: controller.signal })
    }
  } catch (error) {
    if (!controller.signal.aborted || error?.name !== 'AbortError') throw error
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

async function serve(config, directory) {
  if (config.role === 'exchange') throw new HostError('Use a witness or issuer configuration for serve.')
  const service = await (config.role === 'issuer' ? serveIssuer(config, directory) : serveWitness(config, directory))
  const { promise, resolve: stop } = Promise.withResolvers()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    console.log(JSON.stringify({ role: config.role, endpoint: new URL(service.endpoint).origin }))
    await promise
  } finally {
    try {
      await service.close()
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  }
}

async function publish(config, directory, id) {
  if (config.role !== 'issuer' || !config.signingKeyFile) {
    throw new HostError('Publishing requires an issuer configuration with a signingKeyFile.')
  }
  const receiver = sourceReceiver(config, directory)
  const privateKey = await signingKey(resolve(directory, config.signingKeyFile))
  const result = await publishPortableNote(receiver, id, { issuer: config.issuer, privateKey, retainMarkdownHistory: config.retainMarkdownHistory })
  console.log(JSON.stringify(result))
}

async function reconcile(config, directory, { follow }) {
  if (config.role !== 'issuer' || !config.signingKeyFile || !config.publication) {
    throw new HostError('Provide an issuer signing key and publication configuration for reconciliation.')
  }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new HostError('Enable TLS certificate verification for publication.')
  }
  const { stateFile, sourceRecordIds, pollIntervalMs, witnessAuditIntervalMs, witnesses } = config.publication
  const signing = { issuer: config.issuer, retainMarkdownHistory: config.retainMarkdownHistory,
    privateKey: await signingKey(resolve(directory, config.signingKeyFile)) }
  const createPublicationReceiver = () => sourceReceiver(config, directory, { paceSource: true })
  const reconciler = await openPublicationReconciler({
    file: resolve(directory, stateFile), source: config.source, receiver: createPublicationReceiver(),
    createPublicationReceiver, batchPublications: true, filterSourceChanges: true, signing,
    recordIds: sourceRecordIds, witnessAuditIntervalMs,
    witnesses: await Promise.all(witnesses.map((witness) => publicationWitness(witness, directory))),
  })
  const controller = new AbortController()
  const stop = () => controller.abort()
  const { signal } = controller
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    if (!follow) {
      console.log(JSON.stringify(await reconciler.run({ signal })))
      return
    }
    console.log(JSON.stringify({ role: 'publisher' }))
    while (!signal.aborted) {
      await reconciler.run({ signal })
      if (!signal.aborted) await delay(pollIntervalMs, undefined, { signal })
    }
  } catch (error) {
    if (!signal.aborted || error?.name !== 'AbortError') throw error
  } finally {
    try {
      await reconciler.close()
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  }
}

const [command, file, id, ...extra] = process.argv.slice(2)
try {
  const exchanging = command === 'exchange' && id === undefined
  const serving = command === 'serve' && id === undefined
  const publishing = command === 'publish' && recordId.safeParse(id).success
  const reconciling = (command === 'reconcile' || command === 'follow') && id === undefined
  if (!file || extra.length || (!serving && !publishing && !reconciling && !exchanging)) {
    throw new HostError('Usage: portable-signed-host.mjs serve|follow|reconcile|exchange CONFIG.json or portable-signed-host.mjs publish CONFIG.json SOURCE_RECORD_ID')
  }
  const location = resolve(file)
  const config = await readConfiguration(location)
  if (exchanging || (command === 'follow' && config.role === 'exchange')) await exchange(config, dirname(location), command === 'follow')
  else if (serving) await serve(config, dirname(location))
  else if (publishing) await publish(config, dirname(location), id)
  else await reconcile(config, dirname(location), { follow: command === 'follow' })
} catch (error) {
  const failure = command === 'publish' ? 'Could not publish the selected source note.' :
    command === 'serve' ? 'Could not run the signed host service.' : 'Could not run the signed host command.'
  console.error(error instanceof HostError ? error.message : failure)
  process.exitCode = 1
}
