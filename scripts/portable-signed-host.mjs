import { createPrivateKey } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { z } from 'zod'
import { issuerFingerprint } from './portable-attestations.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { PortableRevisionWitness } from './portable-revision-witness.mjs'
import { publishPortableNote } from './portable-signed-publisher.mjs'
import { openRevisionWitnessService, openSignedIssuerService } from './portable-signed-service.mjs'

const text = z.string().refine((value) => value.trim().length > 0 && value.isWellFormed() && !value.includes('\0'))
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u).refine((value) => value.trim() === value)
const issuerName = z.string().max(256).pipe(text)
const recordId = z.string().max(128).pipe(text)
const listener = { port: z.int().min(0).max(65535), database: text }
const configuration = z.discriminatedUnion('role', [
  z.strictObject({
    role: z.literal('issuer'), ...listener,
    source: z.strictObject({ endpoint: text, spaceId: recordId, tokenEnv: envName }),
    issuer: issuerName, signingKeyFile: text.optional(),
    readers: z.array(z.strictObject({ tokenEnv: envName, principal: text, bundleRecordIds: z.array(recordId).optional() })).min(1),
  }),
  z.strictObject({
    role: z.literal('witness'), ...listener,
    signingKeyFile: text,
    issuers: z.record(issuerName, text).refine((entries) => Object.keys(entries).length > 0),
    readTokenEnv: envName, checkpointTokenEnv: envName,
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

async function issuerPins(entries, directory) {
  try {
    return Object.fromEntries(await Promise.all(Object.entries(entries).map(async ([issuer, file]) => {
      const publicKey = await readFile(resolve(directory, file), 'utf8')
      if (!issuerFingerprint(publicKey)) throw new Error('Invalid issuer key.')
      return [issuer, publicKey]
    })))
  } catch {
    throw new HostError('Could not load the configured Ed25519 public issuer keys.')
  }
}

function sourceReceiver(config, directory) {
  const { endpoint, spaceId, tokenEnv } = config.source
  return new PortableReceiver({ file: resolve(directory, config.database), endpoint, spaceId, token: credential(tokenEnv) })
}

async function serveIssuer(config, directory) {
  const receiver = sourceReceiver(config, directory)
  const readers = config.readers.map(({ tokenEnv, principal, bundleRecordIds }) => ({ token: credential(tokenEnv), principal, bundleRecordIds }))
  return openSignedIssuerService(receiver, { port: config.port, issuer: config.issuer, readers })
}

async function serveWitness(config, directory) {
  const readToken = credential(config.readTokenEnv)
  const checkpointToken = credential(config.checkpointTokenEnv)
  const privateKey = await signingKey(resolve(directory, config.signingKeyFile))
  const issuers = await issuerPins(config.issuers, directory)
  const witness = new PortableRevisionWitness({ file: resolve(directory, config.database), issuers, privateKey })
  return openRevisionWitnessService(witness, { port: config.port, readToken, checkpointToken })
}

async function serve(config, directory) {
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
  const result = await publishPortableNote(receiver, id, { issuer: config.issuer, privateKey })
  console.log(JSON.stringify(result))
}

const [command, file, id, ...extra] = process.argv.slice(2)
try {
  const serving = command === 'serve' && id === undefined
  const publishing = command === 'publish' && recordId.safeParse(id).success
  if (!file || extra.length || (!serving && !publishing)) {
    throw new HostError('Usage: portable-signed-host.mjs serve CONFIG.json or portable-signed-host.mjs publish CONFIG.json SOURCE_RECORD_ID')
  }
  const location = resolve(file)
  const config = await readConfiguration(location)
  if (serving) await serve(config, dirname(location))
  else await publish(config, dirname(location), id)
} catch (error) {
  const failure = command === 'publish' ? 'Could not publish the selected source note.' : 'Could not run the signed host service.'
  console.error(error instanceof HostError ? error.message : failure)
  process.exitCode = 1
}
