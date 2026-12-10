import { VaultError } from './contracts'
import { pilotVaults, type EvidenceEnvironment } from './evidence-index'
import { budgetLimit, managedFree, reserveHostedUsage, type HostedUsageEnvironment } from './hosted-usage'
import { json, readBody } from './http'
import type { Principal } from './vault'

export type BillingEnvironment = Pick<EvidenceEnvironment, 'UAM_PILOT_VAULTS'> & HostedUsageEnvironment & {
  DB: D1Database
  OAUTH_ISSUER?: string
  UAM_BILLING?: string
  STRIPE_TEST_SECRET?: string
  STRIPE_TEST_WEBHOOK_SECRET?: string
  STRIPE_TEST_MONTHLY_PRICE?: string
  STRIPE_TEST_YEARLY_PRICE?: string
  UAM_STRIPE_TEST_TRANSPORT?: Fetcher
}

const products = {
  free: [1_500_000_000, 5_000, 3, 30, 3_000],
  personal: [10_000_000_000, 50_000, 20, 365, 30_000],
} as const

export const privatePlanCount = `SELECT count(*) FROM vault_entitlements e
  WHERE e.plan IN ('free', 'personal') AND NOT EXISTS (SELECT 1 FROM teams t WHERE t.id = e.vault_id)`

export function freePlanEntitlement(db: D1Database, vaultId: string, cap: number | null = null) {
  return db.prepare(`
    INSERT INTO vault_entitlements
    SELECT id, 'free', ?2, ?3, ?4, ?5, ?6 FROM vaults
    WHERE id = ?1 AND (?7 IS NULL OR (${privatePlanCount}) < ?7)
    ON CONFLICT (vault_id) DO NOTHING
  `).bind(vaultId, ...products.free, cap)
}

const updateLimits = `ON CONFLICT (vault_id) DO UPDATE SET plan = excluded.plan,
  attachment_bytes = excluded.attachment_bytes, indexed_notes = excluded.indexed_notes,
  space_limit = excluded.space_limit, history_days = excluded.history_days, monthly_searches = excluded.monthly_searches
  WHERE vault_entitlements.plan <> 'organization'`

type Plan = keyof typeof products
type StripeEvent = { id: string; type: string; livemode: boolean; data: { object: { customer?: string } } }
type StripeSubscription = { id: string; status: string; livemode: boolean; items: { data: { price: { id: string } }[] } }
type Checkout = { checkout_key: string; checkout_price: string; checkout_expires: number }

function stripeEnabled(env: BillingEnvironment) {
  return env.UAM_BILLING === 'test' && /^sk_test_[A-Za-z0-9]+$/.test(env.STRIPE_TEST_SECRET ?? '')
    && Boolean(env.STRIPE_TEST_WEBHOOK_SECRET) && /^price_\w+$/.test(env.STRIPE_TEST_MONTHLY_PRICE ?? '')
    && /^price_\w+$/.test(env.STRIPE_TEST_YEARLY_PRICE ?? '')
}

async function stripe<T>(env: BillingEnvironment, path: string, fields?: Record<string, string>, replay?: string) {
  const headers = new Headers({ Authorization: `Bearer ${env.STRIPE_TEST_SECRET}` })
  if (replay) headers.set('Idempotency-Key', replay)
  const request = new Request(`https://api.stripe.com/v1/${path}`, {
    headers, method: fields ? 'POST' : 'GET',
    body: fields ? new URLSearchParams(fields) : undefined,
    redirect: 'manual',
  })
  const response = env.UAM_STRIPE_TEST_TRANSPORT ? await env.UAM_STRIPE_TEST_TRANSPORT.fetch(request) : await fetch(request)
  if (!response.ok) throw new VaultError('billing_unavailable', 'Test billing is temporarily unavailable.')
  return response.json<T>()
}

export function quotaError(error: unknown): VaultError | undefined {
  if (!(error instanceof Error)) return undefined
  if (error instanceof VaultError && error.code === 'quota_reached') return error
  if (error.message.includes('uam_note_quota')) return new VaultError('quota_reached', 'This vault reached its note limit.')
  if (error.message.includes('uam_space_quota')) return new VaultError('quota_reached', 'This vault reached its space limit.')
  if (error.message.includes('uam_storage_quota')) return new VaultError('quota_reached', 'This vault reached its retained storage limit.')
  return undefined
}

export async function meteredSearch<T>(db: D1Database, spaceId: string, run: () => Promise<T>, env: HostedUsageEnvironment = {}) {
  const entitlement = await db.prepare(`
    SELECT e.vault_id, e.plan FROM vault_entitlements e JOIN spaces s ON s.vault_id = e.vault_id WHERE s.id = ?
  `).bind(spaceId).first<{ vault_id: string; plan: string }>()
  if (!entitlement) return run()
  const today = new Date().toISOString().slice(0, 10)
  const month = today.slice(0, 7)
  const admitted = await db.prepare(`
    INSERT INTO search_quota_months (vault_id, month, used)
    SELECT vault_id, ?2, 1 FROM vault_entitlements WHERE vault_id = ?1 AND monthly_searches > 0
    ON CONFLICT (vault_id, month) DO UPDATE SET used = used + 1
    WHERE used < (SELECT monthly_searches FROM vault_entitlements WHERE vault_id = ?1)
    RETURNING used
  `).bind(entitlement.vault_id, month).first()
  if (!admitted) throw new VaultError('quota_reached', 'This vault reached its search limit for the month.')
  try {
    if (entitlement.plan === 'free' && managedFree(env) && !await reserveHostedUsage(db, 'free_searches', today, 1,
      budgetLimit(env.UAM_FREE_SEARCHES_PER_DAY))) {
      throw new VaultError('quota_reached', 'Free search has reached its shared daily limit. Try again after 00:00 UTC.')
    }
    return await run()
  } catch (error) {
    await db.prepare('UPDATE search_quota_months SET used = used - 1 WHERE vault_id = ? AND month = ? AND used > 0')
      .bind(entitlement.vault_id, month).run()
    throw error
  }
}

export async function revisionAvailable(db: D1Database, spaceId: string, committedAt: string) {
  const days = await db.prepare(`
    SELECT e.history_days FROM vault_entitlements e JOIN spaces s ON s.vault_id = e.vault_id WHERE s.id = ?
  `).bind(spaceId).first<number>('history_days')
  return days === null || Date.parse(committedAt) >= Date.now() - days * 86_400_000
}

async function customer(env: BillingEnvironment, vaultId: string) {
  const found = await env.DB.prepare('SELECT customer_id FROM billing_customers WHERE vault_id = ?')
    .bind(vaultId).first<string>('customer_id')
  if (found) return found
  const created = await stripe<{ id: string; livemode: boolean }>(env, 'customers',
    { 'metadata[uam_vault]': vaultId }, `uam-test-customer-${vaultId}`)
  if (created.livemode !== false || !/^cus_\w+$/.test(created.id)) {
    throw new VaultError('billing_unavailable', 'Test billing is temporarily unavailable.')
  }
  await env.DB.prepare('INSERT OR IGNORE INTO billing_customers (vault_id, customer_id) VALUES (?, ?)')
    .bind(vaultId, created.id).run()
  return created.id
}

async function openCheckout(request: Request, env: BillingEnvironment, vaultId: string) {
  const body = await readBody(request, 2048)
  const period = new URLSearchParams(body).get('period')
  if (period !== 'monthly' && period !== 'yearly') return json({ code: 'invalid_period' }, 400)
  const plan = await env.DB.prepare('SELECT plan FROM vault_entitlements WHERE vault_id = ?')
    .bind(vaultId).first<string>('plan')
  if (plan && plan !== 'free') return json({ code: 'already_enrolled' }, 409)
  const id = await customer(env, vaultId)
  const now = Math.floor(Date.now() / 1000)
  const price = (period === 'monthly' ? env.STRIPE_TEST_MONTHLY_PRICE : env.STRIPE_TEST_YEARLY_PRICE)!
  const claim = await env.DB.prepare(`
    UPDATE billing_customers SET checkout_key = ?1, checkout_price = ?2, checkout_expires = ?3
    WHERE vault_id = ?4 AND (checkout_expires IS NULL OR checkout_expires <= ?5) AND subscription_id IS NULL
    RETURNING checkout_key, checkout_price, checkout_expires
  `).bind(crypto.randomUUID(), price, now + 3600, vaultId, now).first<Checkout>()
  const reserved = claim ?? await env.DB.prepare(`
    SELECT checkout_key, checkout_price, checkout_expires FROM billing_customers
    WHERE vault_id = ?1 AND checkout_expires > ?2 AND subscription_id IS NULL
  `).bind(vaultId, now).first<Checkout>()
  if (!reserved) return json({ code: 'already_enrolled' }, 409)
  if (reserved.checkout_price !== price) {
    return json({ code: 'other_checkout_open', message: 'Resume the earlier checkout or wait for it to expire.' }, 409)
  }
  const location = new URL('/vault/billing', env.OAUTH_ISSUER ?? request.url).href
  const checkout = await stripe<{ url: string; livemode: boolean }>(env, 'checkout/sessions', {
    mode: 'subscription',
    customer: id,
    client_reference_id: vaultId,
    'line_items[0][price]': reserved.checkout_price,
    'line_items[0][quantity]': '1',
    expires_at: String(reserved.checkout_expires),
    success_url: location,
    cancel_url: location,
  }, `uam-test-checkout-${reserved.checkout_key}`)
  if (checkout.livemode !== false || new URL(checkout.url).origin !== 'https://checkout.stripe.com') {
    throw new VaultError('billing_unavailable', 'Test checkout is temporarily unavailable.')
  }
  return new Response(null, { status: 303, headers: { Location: checkout.url, 'Cache-Control': 'no-store' } })
}

export async function billingRoute(request: Request, env: BillingEnvironment, principal: Principal) {
  const staffPilot = pilotVaults(env).includes(principal.vault_id)
  if (principal.role !== 'owner' || (!staffPilot && !managedFree(env))) return json({ code: 'not_found' }, 404)
  if (request.method === 'POST') {
    if (!staffPilot) return json({ code: 'not_found' }, 404)
    if (request.headers.get('Origin') !== new URL(request.url).origin) return json({ code: 'origin_not_allowed' }, 403)
    if (!request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) {
      return json({ code: 'unsupported_media_type' }, 415)
    }
    const action = new URL(request.url).searchParams.get('action')
    if (action === 'enroll') {
      const cap = managedFree(env) ? budgetLimit(env.UAM_FREE_VAULT_LIMIT) : null
      const result = await freePlanEntitlement(env.DB, principal.vault_id, cap).run()
      if (!result.meta.changes && !await env.DB.prepare('SELECT 1 FROM vault_entitlements WHERE vault_id = ?')
        .bind(principal.vault_id).first()) return json({ code: 'free_capacity', message: 'All Free pilot places are reserved.' }, 429)
      return new Response(null, { status: 303, headers: { Location: '/vault/billing', 'Cache-Control': 'no-store' } })
    }
    if (action === 'checkout' && stripeEnabled(env)) {
      if (managedFree(env) && !await env.DB.prepare('SELECT 1 FROM vault_entitlements WHERE vault_id = ?')
        .bind(principal.vault_id).first()) return json({ code: 'not_found' }, 404)
      return openCheckout(request, env, principal.vault_id)
    }
    return json({ code: 'not_found' }, 404)
  }
  if (request.method !== 'GET') return json({ code: 'method_not_allowed' }, 405)
  const info = await env.DB.prepare(`
    SELECT e.plan, e.indexed_notes, e.space_limit, e.attachment_bytes, e.history_days, e.monthly_searches,
      coalesce(m.used, 0) AS used FROM vault_entitlements e
    LEFT JOIN search_quota_months m ON m.vault_id = e.vault_id AND m.month = strftime('%Y-%m', 'now') WHERE e.vault_id = ?
  `).bind(principal.vault_id).first<{
    plan: string; indexed_notes: number; space_limit: number; attachment_bytes: number;
    history_days: number; monthly_searches: number; used: number;
  }>()
  if (!staffPilot && !info) return json({ code: 'not_found' }, 404)
  const status = info ? `<p>Plan <strong>${info.plan}</strong></p>
    <p>${info.used} of ${info.monthly_searches} searches used this month</p>
    <p>${info.indexed_notes} notes · ${info.space_limit} spaces · ${info.attachment_bytes / 1e9} GB attachments
    · ${info.history_days} days of history</p>` :
    '<form method="post" action="/vault/billing?action=enroll"><button class="button button-primary">Activate Free pilot plan</button></form>'
  const actions = staffPilot && info?.plan === 'free' && stripeEnabled(env) ?
    `<form class="row" method="post" action="/vault/billing?action=checkout">
      <button class="button" name="period" value="monthly">$4.99 USD monthly · Test checkout</button>
      <button class="button" name="period" value="yearly">$49 USD yearly · Test checkout</button>
    </form>` : ''
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>Plans · UAM</title>
    <link rel="stylesheet" href="/vault/tokens.css"><link rel="stylesheet" href="/vault/explorer.css"></head>
    <body><main class="library stack"><p><a href="/vault">Vault</a></p><h1>Pilot plans</h1>
    <section class="panel panel-body stack" aria-label="Current plan">${status}${actions}</section></main></body></html>`, {
    headers: {
      'Content-Type': 'text/html; charset=UTF-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'self'; font-src 'self'; form-action 'self' https://checkout.stripe.com; frame-ancestors 'none'",
    },
  })
}

async function validSignature(request: Request, secret: string, raw: string) {
  const parts = request.headers.get('Stripe-Signature')?.split(',') ?? []
  const timestamp = Number(parts.find((part) => part.startsWith('t='))?.slice(2))
  if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) return false
  const signatures = parts.filter((part) => /^v1=[a-f0-9]{64}$/i.test(part)).map((part) => part.slice(3))
  const bytes = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', bytes.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
  const body = bytes.encode(`${timestamp}.${raw}`)
  for (const signature of signatures) {
    const digest = Uint8Array.from(signature.match(/../g)!, (octet) => Number.parseInt(octet, 16))
    if (await crypto.subtle.verify('HMAC', key, digest, body)) return true
  }
  return false
}

export async function billingWebhook(request: Request, env: BillingEnvironment) {
  if (!stripeEnabled(env)) return json({ code: 'not_found' }, 404)
  if (request.method !== 'POST') return json({ code: 'method_not_allowed' }, 405)
  const raw = await readBody(request, 128_000)
  if (!await validSignature(request, env.STRIPE_TEST_WEBHOOK_SECRET!, raw)) return json({ code: 'invalid_signature' }, 400)
  const event = JSON.parse(raw) as StripeEvent
  if (event.livemode !== false || !/^evt_\w+$/.test(event.id)) return json({ code: 'invalid_event' }, 400)
  if (!(event.type === 'checkout.session.completed' || event.type.startsWith('customer.subscription.'))) {
    return json({ received: true })
  }
  const customerId = event.data?.object?.customer
  if (!customerId || !/^cus_\w+$/.test(customerId)) return json({ received: true })
  const prior = await env.DB.prepare('SELECT id FROM billing_events WHERE id = ?').bind(event.id).first()
  if (prior) return json({ received: true })
  const customerRow = await env.DB.prepare(`
    UPDATE billing_customers SET check_version = check_version + 1
    WHERE customer_id = ? AND vault_id IN (SELECT value FROM json_each(?))
    RETURNING vault_id, check_version
  `).bind(customerId, JSON.stringify(pilotVaults(env))).first<{ vault_id: string; check_version: number }>()
  if (!customerRow) return json({ received: true })
  const subscriptions = await stripe<{ data: StripeSubscription[]; has_more: boolean }>(env,
    `subscriptions?customer=${customerId}&status=all&limit=100`)
  if (subscriptions.has_more) return json({ code: 'billing_unavailable' }, 503)
  const prices = [env.STRIPE_TEST_MONTHLY_PRICE, env.STRIPE_TEST_YEARLY_PRICE]
  const active = subscriptions.data.find((entry) => entry.livemode === false
    && ['active', 'trialing'].includes(entry.status)
    && entry.items.data.some(({ price }) => prices.includes(price.id)))
  const plan: Plan = active ? 'personal' : 'free'
  const key = [customerRow.vault_id, customerRow.check_version] as const
  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO vault_entitlements
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 FROM billing_customers WHERE vault_id = ?1 AND check_version = ?8
        AND (?9 = 0 OR EXISTS (SELECT 1 FROM vault_entitlements WHERE vault_id = ?1))
      ${updateLimits}
    `).bind(customerRow.vault_id, plan, ...products[plan], customerRow.check_version, Number(managedFree(env))),
    env.DB.prepare('UPDATE billing_customers SET subscription_id = ? WHERE vault_id = ? AND check_version = ?')
      .bind(active?.id ?? null, ...key),
    env.DB.prepare(`INSERT OR IGNORE INTO billing_events SELECT ?, ? FROM billing_customers
      WHERE vault_id = ? AND check_version = ?`).bind(event.id, new Date().toISOString(), ...key),
  ])
  return json({ received: true })
}
