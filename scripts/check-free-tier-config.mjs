import { readFileSync } from 'node:fs'
import { z } from 'zod'

const requestLimits = ['UAM_FREE_REQUESTS_PER_DAY', 'UAM_FREE_REQUESTS_PER_VAULT_PER_DAY', 'UAM_FREE_SEARCHES_PER_DAY']
const attachmentLimits = ['UAM_FREE_ATTACHMENT_POOL_BYTES', 'UAM_FREE_ATTACHMENT_POOL_OBJECTS',
  'UAM_FREE_R2_PUTS_PER_MONTH', 'UAM_FREE_R2_READS_PER_MONTH']
const semanticLimits = ['UAM_EMBEDDING_BYTES_PER_DAY', 'UAM_VECTOR_QUERIES_PER_MONTH', 'UAM_VECTOR_PASSAGE_LIMIT']
const senderAddress = z.email().max(254)

function decimalInteger(value, minimum) {
  if (typeof value !== 'string') return false
  const number = Number(value)
  return String(number) === value && Number.isSafeInteger(number) && number >= minimum
}

function namedBinding(entries, property, name) {
  return Array.isArray(entries) ? entries.find((entry) => entry?.[property] === name) : undefined
}

function populated(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function validateManagedFreeConfig(config, staging = false) {
  const vars = config.vars ?? {}
  if (!Object.hasOwn(vars, 'UAM_FREE_VAULT_LIMIT')) return []

  const problems = []
  if (!decimalInteger(vars.UAM_FREE_VAULT_LIMIT, 0)) {
    problems.push('UAM_FREE_VAULT_LIMIT must be a quoted, nonnegative safe decimal integer. Use "0" to pause enrollment.')
  }
  if (config.keep_vars === true) problems.push('Set keep_vars to false so deployment applies the validated Free limits.')
  const issuer = typeof vars.OAUTH_ISSUER === 'string' ? URL.parse(vars.OAUTH_ISSUER) : null
  if (issuer?.protocol !== 'https:' || issuer.origin !== vars.OAUTH_ISSUER) problems.push('OAUTH_ISSUER must be a canonical HTTPS origin.')
  if (!populated(namedBinding(config.kv_namespaces, 'binding', 'OAUTH_KV')?.id)) problems.push('Bind the OAUTH_KV namespace with its ID.')
  if (vars.UAM_EMAIL_SIGN_IN !== 'enabled') problems.push('Set UAM_EMAIL_SIGN_IN to "enabled".')
  if (!senderAddress.safeParse(vars.UAM_EMAIL_FROM).success) problems.push('Set UAM_EMAIL_FROM to a valid sender address.')
  const email = namedBinding(config.send_email, 'name', 'EMAIL')
  const stagingTransport = staging && populated(namedBinding(config.services, 'binding', 'EMAIL')?.service)
  if (!email && !stagingTransport) problems.push('Bind Cloudflare Email Sending as EMAIL. Use --staging for a staging EMAIL service binding.')
  if (Array.isArray(email?.allowed_sender_addresses) && !email.allowed_sender_addresses.includes(vars.UAM_EMAIL_FROM)) {
    problems.push('The EMAIL binding must allow UAM_EMAIL_FROM to send email.')
  }

  const limits = [...requestLimits]
  const bucket = namedBinding(config.r2_buckets, 'binding', 'PORTABILITY_BUCKET')
  if (bucket) {
    if (!populated(bucket.bucket_name)) problems.push('Bind PORTABILITY_BUCKET to its private bucket by name.')
    limits.push(...attachmentLimits)
  }

  const ai = config.ai?.binding === 'UAM_EMBEDDINGS'
  const vectors = namedBinding(config.vectorize, 'binding', 'UAM_VECTORS')
  if (ai || vectors) {
    if (!ai || !populated(vectors?.index_name)) problems.push('Bind both UAM_EMBEDDINGS and the named UAM_VECTORS index.')
    if (!Array.isArray(config.triggers?.crons) || !config.triggers.crons.some(populated)) {
      problems.push('Configure a cron trigger for semantic indexing.')
    }
    limits.push(...semanticLimits)
  }
  for (const name of limits) {
    const mandatoryCapacity = requestLimits.includes(name)
    if (!decimalInteger(vars[name], mandatoryCapacity ? 1 : 0)) {
      problems.push(`${name} must be a quoted, ${mandatoryCapacity ? 'positive' : 'nonnegative'} safe decimal integer.`)
    }
  }
  return problems
}

function main(args) {
  const [path, option] = args
  if (!path || args.length > 2 || (option !== undefined && option !== '--staging')) {
    console.error('Usage: node scripts/check-free-tier-config.mjs WRANGLER_CONFIG.json [--staging]')
    return 1
  }
  let config
  try {
    config = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    console.error('Could not read the Wrangler configuration as JSON.')
    return 1
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    console.error('The Wrangler configuration must be a JSON object.')
    return 1
  }
  const problems = validateManagedFreeConfig(config, option === '--staging')
  for (const problem of problems) console.error(problem)
  return problems.length ? 1 : 0
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
