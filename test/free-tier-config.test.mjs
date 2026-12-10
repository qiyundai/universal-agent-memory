import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { validateManagedFreeConfig } from '../scripts/check-free-tier-config.mjs'

function managedConfig() {
  return {
    vars: {
      OAUTH_ISSUER: 'https://uam.example.invalid', UAM_EMAIL_SIGN_IN: 'enabled', UAM_EMAIL_FROM: 'owner@uam.example.invalid',
      UAM_FREE_VAULT_LIMIT: '25', UAM_FREE_REQUESTS_PER_DAY: '5000',
      UAM_FREE_REQUESTS_PER_VAULT_PER_DAY: '500', UAM_FREE_SEARCHES_PER_DAY: '1000',
    },
    kv_namespaces: [{ binding: 'OAUTH_KV', id: 'fixture-namespace' }],
    send_email: [{ name: 'EMAIL' }],
  }
}

test('leaves unmanaged configurations alone and accepts an explicit enrollment pause', () => {
  assert.deepEqual(validateManagedFreeConfig({}), [])
  assert.deepEqual(validateManagedFreeConfig({ vars: { UAM_EMAIL_SIGN_IN: 'disabled' }, ai: { binding: 'UAM_EMBEDDINGS' } }), [])
  const config = managedConfig()
  assert.deepEqual(validateManagedFreeConfig(config), [])
  config.vars.UAM_FREE_VAULT_LIMIT = '0'
  assert.deepEqual(validateManagedFreeConfig(config), [])
  config.keep_vars = true
  assert.match(validateManagedFreeConfig(config).join('\n'), /keep_vars/)
})

test('rejects ambiguous integers and missing sign-in dependencies', () => {
  const config = managedConfig()
  for (const value of ['01', ' 1', '1e4', '1.0', '9007199254740992', true, 1, {}]) {
    config.vars.UAM_FREE_VAULT_LIMIT = value
    assert.match(validateManagedFreeConfig(config).join('\n'), /UAM_FREE_VAULT_LIMIT/)
  }
  config.vars.UAM_FREE_VAULT_LIMIT = '1'
  config.vars.UAM_FREE_REQUESTS_PER_VAULT_PER_DAY = '0'
  config.vars.OAUTH_ISSUER = 'https://uam.example.invalid/extra'
  config.vars.UAM_EMAIL_SIGN_IN = 'disabled'
  config.vars.UAM_EMAIL_FROM = 'not an address'
  config.kv_namespaces[0].id = ''
  const errors = validateManagedFreeConfig(config).join('\n')
  for (const name of ['UAM_FREE_REQUESTS_PER_VAULT_PER_DAY', 'OAUTH_ISSUER', 'OAUTH_KV', 'UAM_EMAIL_SIGN_IN', 'UAM_EMAIL_FROM']) {
    assert.ok(errors.includes(name))
  }
})

test('requires provider budgets and accepts a fixture email service only with explicit staging', () => {
  const config = managedConfig()
  delete config.send_email
  config.services = [{ binding: 'EMAIL', service: 'uam-staging-test-mail' }]
  assert.match(validateManagedFreeConfig(config).join('\n'), /Cloudflare Email Sending/)
  assert.deepEqual(validateManagedFreeConfig(config, true), [])
  config.r2_buckets = [{ binding: 'PORTABILITY_BUCKET', bucket_name: 'uam-staging-fixtures' }]
  config.vectorize = [{ binding: 'UAM_VECTORS', index_name: 'uam-staging-fixtures' }]
  const errors = validateManagedFreeConfig(config, true).join('\n')
  for (const name of ['UAM_FREE_ATTACHMENT_POOL_BYTES', 'UAM_FREE_ATTACHMENT_POOL_OBJECTS', 'UAM_FREE_R2_PUTS_PER_MONTH',
    'UAM_FREE_R2_READS_PER_MONTH', 'UAM_EMBEDDINGS', 'cron', 'UAM_EMBEDDING_BYTES_PER_DAY', 'UAM_VECTOR_QUERIES_PER_MONTH',
    'UAM_VECTOR_PASSAGE_LIMIT']) assert.ok(errors.includes(name))

  config.ai = { binding: 'UAM_EMBEDDINGS' }
  config.triggers = { crons: ['* * * * *'] }
  Object.assign(config.vars, {
    UAM_FREE_ATTACHMENT_POOL_BYTES: '1000000', UAM_FREE_ATTACHMENT_POOL_OBJECTS: '100',
    UAM_FREE_R2_PUTS_PER_MONTH: '200', UAM_FREE_R2_READS_PER_MONTH: '500', UAM_EMBEDDING_BYTES_PER_DAY: '1000000',
    UAM_VECTOR_QUERIES_PER_MONTH: '1000', UAM_VECTOR_PASSAGE_LIMIT: '500',
  })
  assert.deepEqual(validateManagedFreeConfig(config, true), [])
  config.vars.UAM_VECTOR_QUERIES_PER_MONTH = '0'
  config.vars.UAM_EMBEDDING_BYTES_PER_DAY = '0'
  assert.deepEqual(validateManagedFreeConfig(config, true), [])
})

test('fails safely for unusable configuration input without printing values', () => {
  const directory = mkdtempSync(join(tmpdir(), 'uam-free-config-'))
  const path = join(directory, 'wrangler.json')
  const script = fileURLToPath(new URL('../scripts/check-free-tier-config.mjs', import.meta.url))
  try {
    const omitted = spawnSync(process.execPath, [script], { encoding: 'utf8' })
    assert.equal(omitted.status, 1)
    const config = managedConfig()
    config.vars.UAM_FREE_VAULT_LIMIT = 'fixture-value-never-print'
    writeFileSync(path, JSON.stringify(config))
    const result = spawnSync(process.execPath, [script, path], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /UAM_FREE_VAULT_LIMIT/)
    assert.doesNotMatch(result.stderr + result.stdout, /fixture-value-never-print/)
    writeFileSync(path, 'fixture-value-never-print')
    const malformed = spawnSync(process.execPath, [script, path], { encoding: 'utf8' })
    assert.equal(malformed.status, 1)
    assert.doesNotMatch(malformed.stderr + malformed.stdout, /fixture-value-never-print/)
  } finally {
    rmSync(path, { force: true })
    rmdirSync(directory)
  }
})
