export const trialName = 'universal-agent-memory-pilot'
export const trialConfigPath = 'wrangler.trial.jsonc'

const accountIdPattern = /^[a-f0-9]{32}$/i
const databaseIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const placeholderDatabaseIds = new Set([
  '00000000-0000-0000-0000-000000000000',
  '00000000-0000-4000-8000-000000000001',
])

export function trialTarget(config) {
  const database = config.d1_databases?.[0]
  if (config.name !== trialName || config.workers_dev !== true || config.preview_urls !== false ||
      config.route || config.routes?.length || config.access?.dev || config.vars?.TRIAL_MODE !== 'disabled' ||
      config.d1_databases?.length !== 1 || database?.binding !== 'DB' || database.database_name !== trialName) {
    throw new Error('Use the dedicated hosted pilot config with trial routes disabled.')
  }
  const accountId = config.account_id?.toLowerCase()
  const databaseId = database.database_id?.toLowerCase()
  if (!accountIdPattern.test(accountId) || !databaseIdPattern.test(databaseId) ||
      placeholderDatabaseIds.has(databaseId)) {
    throw new Error('Supply the Cloudflare account ID and the dedicated pilot D1 database ID.')
  }
  return { accountId, databaseId }
}

export function createTrialConfig(base, { accountId, databaseId }) {
  const { $schema, main, compatibility_date, compatibility_flags, rules, ratelimits, triggers } = base
  const database = base.d1_databases?.find(({ binding }) => binding === 'DB')
  if (!database) throw new Error('The local Worker config must define the DB binding.')
  const config = {
    $schema,
    name: trialName,
    account_id: accountId,
    main,
    compatibility_date,
    compatibility_flags,
    send_metrics: false,
    workers_dev: true,
    preview_urls: false,
    rules,
    ratelimits,
    triggers,
    observability: {
      enabled: true,
      redact_query_string: true,
      issues: { enabled: true },
      logs: { enabled: true, invocation_logs: false },
      traces: { enabled: false },
    },
    vars: { TRIAL_MODE: 'disabled' },
    d1_databases: [{ ...database, database_name: trialName, database_id: databaseId }],
  }
  trialTarget(config)
  return config
}

export function verifyTrialDatabase(target, database) {
  if (database.name !== trialName || database.uuid?.toLowerCase() !== target.databaseId) {
    throw new Error('The Cloudflare account does not contain the configured dedicated pilot database.')
  }
}
