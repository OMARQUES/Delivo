import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { migrateTestDb, truncateAll, testDb, closeTestDb } from './helpers/test-db'

const dbMockState = vi.hoisted(() => ({ clientEnds: [] as string[], clientNumber: 0 }))

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return {
    ...actual,
    createDb: () => {
      const id = `client-${++dbMockState.clientNumber}`
      return { db: testDb, client: { end: async () => { dbMockState.clientEnds.push(id) } } }
    },
  }
})

import { app } from '../src/app'
import { paymentWebhookInbox } from '../src/db/schema'
import { enqueueWebhook, processWebhookInboxItem } from '../src/payments/webhook-inbox.service'
import { createProviderGetBudget } from '../src/payments/provider-budget'
import { PaymentProviderError } from '../src/payments/provider'
import { verifyMercadoPagoSignature } from '../src/payments/webhook-signature'
import type { PaymentProvider, ProviderOrderSnapshot } from '../src/payments/provider'

const SECRET = 'whsec-test'
const env = {
  APP_ENV: 'local' as const,
  JWT_SECRET: 'test-secret',
  RATE_LIMIT_HMAC_SECRET: 'rate-secret',
  TURNSTILE_SECRET_KEY: 'turnstile-secret',
  TURNSTILE_EXPECTED_HOSTNAMES: 'localhost',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  MP_WEBHOOK_SECRET: SECRET,
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
}

beforeAll(migrateTestDb)
beforeEach(async () => { await truncateAll(); vi.restoreAllMocks(); dbMockState.clientEnds.length = 0; dbMockState.clientNumber = 0 })
afterAll(closeTestDb)

async function sign(dataId: string, requestId: string, timestamp: string) {
  const manifest = `id:${dataId};request-id:${requestId};ts:${timestamp};`
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const bytes = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(manifest))
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Signature whose timestamp is fresh relative to the route's real wall clock. */
async function freshSignature(dataId: string, requestId: string, tsOverride?: string) {
  const ts = tsOverride ?? String(Date.now())
  return `ts=${ts},v1=${await sign(dataId, requestId, ts)}`
}

function officialNotificationBody() {
  return {
    action: 'order.processed',
    api_version: 'v1',
    application_id: 'body-app-must-not-select-state',
    data: {
      id: 'body-order-must-not-be-trusted',
      external_reference: 'body-reference-must-not-be-trusted',
      status: 'processed',
      status_detail: 'accredited',
      total_paid_amount: 100000,
    },
    date_created: '2026-07-16T12:00:00.000Z',
    live_mode: true,
    type: 'order',
    user_id: 'body-user-must-not-select-state',
  }
}

function req(type: string, signature: string, dataId = 'order-1', requestId = 'req-1') {
  return app.request(`/webhooks/mercadopago?type=${type}&data.id=${dataId}`, {
    method: 'POST',
    headers: { 'x-signature': signature, 'x-request-id': requestId, 'Content-Type': 'application/json' },
    body: JSON.stringify(officialNotificationBody()),
  }, env)
}

const allowBudget = { consume: async () => ({ allowed: true, retryAfterSeconds: 0 }) }

function provider(overrides: Partial<PaymentProvider> = {}): PaymentProvider {
  const snapshot: ProviderOrderSnapshot = {
    providerOrderId: 'order-1', providerTransactionId: 'tx-1', orderStatus: 'created', orderStatusDetail: 'pending', transactionStatus: 'pending', transactionStatusDetail: 'pending', externalReference: 'missing-order', totalAmountCents: 100, refundedAmountCents: 0, countryCode: 'BR', currency: 'BRL', processingMode: 'aggregator', method: 'PIX', paymentMethodId: 'pix', applicationId: 'app', accountId: 'account', liveMode: false, transactionCount: 1, pix: null, updatedAt: new Date(),
  }
  return { createOrder: vi.fn(), getOrder: vi.fn(async () => snapshot), searchOrders: vi.fn(async () => []), cancelOrder: vi.fn(), refundOrder: vi.fn(), refundPartial: vi.fn(), getAccountId: vi.fn(async () => 'account'), ...overrides } as PaymentProvider
}

describe('Mercado Pago webhook signature', () => {
  const NOW = new Date('2026-07-19T12:00:00.000Z')
  const NOW_MS = NOW.getTime()
  const NOW_SECONDS = Math.floor(NOW_MS / 1000)
  const MAX_AGE_MS = 30 * 60_000
  const FUTURE_SKEW_MS = 5 * 60_000

  async function verify(dataId: string, requestId: string, ts: string, now: Date = NOW, v1?: string) {
    const digest = v1 ?? await sign(dataId, requestId, ts)
    return verifyMercadoPagoSignature({ secret: SECRET, dataId, requestId, signature: `ts=${ts},v1=${digest}` }, now)
  }

  it('accepts a fresh canonical signature in epoch seconds and preserves the original ts text', async () => {
    const result = await verify('order-1', 'req-1', String(NOW_SECONDS))
    expect(result).toEqual({ valid: true, timestamp: String(NOW_SECONDS) })
  })

  it('accepts a fresh canonical signature in epoch milliseconds', async () => {
    const result = await verify('order-1', 'req-1', String(NOW_MS))
    expect(result).toEqual({ valid: true, timestamp: String(NOW_MS) })
  })

  it('accepts the exact 30-minute age boundary and rejects one millisecond older', async () => {
    expect((await verify('order-1', 'req-1', String(NOW_MS - MAX_AGE_MS))).valid).toBe(true)
    expect((await verify('order-1', 'req-1', String(NOW_MS - MAX_AGE_MS - 1))).valid).toBe(false)
  })

  it('accepts the exact 5-minute future boundary and rejects one millisecond further', async () => {
    expect((await verify('order-1', 'req-1', String(NOW_MS + FUTURE_SKEW_MS))).valid).toBe(true)
    expect((await verify('order-1', 'req-1', String(NOW_MS + FUTURE_SKEW_MS + 1))).valid).toBe(false)
  })

  it('rejects an HMAC-valid but stale signature without altering the invalid path', async () => {
    const staleTs = String(NOW_MS - MAX_AGE_MS - 60_000)
    const result = await verifyMercadoPagoSignature({ secret: SECRET, dataId: 'order-1', requestId: 'req-1', signature: `ts=${staleTs},v1=${await sign('order-1', 'req-1', staleTs)}` }, NOW)
    expect(result.valid).toBe(false)
  })

  it('rejects malformed, negative, overflow, empty, ambiguous, oversized, and bad-digest signatures', async () => {
    const good = await sign('order-1', 'req-1', String(NOW_MS))
    // bounded ASCII / oversize guards
    expect((await verifyMercadoPagoSignature({ secret: SECRET, dataId: 'bad id', requestId: 'req', signature: `ts=${NOW_MS},v1=${good}` }, NOW)).valid).toBe(false)
    expect((await verifyMercadoPagoSignature({ secret: SECRET, dataId: 'x'.repeat(257), requestId: 'req', signature: `ts=${NOW_MS},v1=00` }, NOW)).valid).toBe(false)
    // bad / short digest
    expect((await verifyMercadoPagoSignature({ secret: SECRET, dataId: 'order', requestId: 'req', signature: 'ts=1,v1=deadbeef' }, NOW)).valid).toBe(false)
    // non-decimal, negative, empty timestamps
    expect((await verify('order-1', 'req-1', 'abc', NOW, good)).valid).toBe(false)
    expect((await verify('order-1', 'req-1', '-1', NOW, good)).valid).toBe(false)
    expect((await verify('order-1', 'req-1', '', NOW, good)).valid).toBe(false)
    // overflow beyond safe integer range
    expect((await verify('order-1', 'req-1', '99999999999999999999', NOW, good)).valid).toBe(false)
    // duplicate / ambiguous ts component
    expect((await verifyMercadoPagoSignature({ secret: SECRET, dataId: 'order-1', requestId: 'req-1', signature: `ts=${NOW_MS},ts=${NOW_MS},v1=${good}` }, NOW)).valid).toBe(false)
  })

  it('normalizes uppercase hex digests and stays constant-work for valid-size hex', async () => {
    const digest = await sign('order-1', 'req-1', String(NOW_MS))
    const upper = await verify('order-1', 'req-1', String(NOW_MS), NOW, digest.toUpperCase())
    expect(upper.valid).toBe(true)
    // A valid-length but wrong digest fails without throwing.
    expect((await verify('order-1', 'req-1', String(NOW_MS), NOW, 'a'.repeat(64))).valid).toBe(false)
  })
})

describe('POST /webhooks/mercadopago', () => {
  it('persists valid order notification, deduplicates, ignores body id', async () => {
    const signature = await freshSignature('order-1', 'req-1')
    const first = await req('order', signature)
    const second = await req('order', signature)
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    const rows = await testDb.select().from(paymentWebhookInbox)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ topic: 'order', resourceId: 'order-1', requestId: 'req-1' })
    expect(JSON.stringify(rows[0])).not.toContain('body-order-must-not-be-trusted')
    expect(JSON.stringify(rows[0])).not.toContain('body-app-must-not-select-state')
  })

  it('invalid signature is 401; unsupported topic is harmless 200', async () => {
    expect((await req('order', 'ts=1,v1=deadbeef')).status).toBe(401)
    expect(await testDb.select().from(paymentWebhookInbox)).toHaveLength(0)
    expect((await req('payment', '')).status).toBe(200)
  })

  it('rejects stale and future signatures with the generic 401 and no durable work', async () => {
    const staleTs = String(Date.now() - 31 * 60_000)
    const futureTs = String(Date.now() + 6 * 60_000)
    const stale = await req('order', `ts=${staleTs},v1=${await sign('order-1', 'req-1', staleTs)}`)
    const future = await req('order', `ts=${futureTs},v1=${await sign('order-1', 'req-2', futureTs)}`)
    expect(stale.status).toBe(401)
    expect(future.status).toBe(401)
    expect(await testDb.select().from(paymentWebhookInbox)).toHaveLength(0)
  })

  it('does not schedule background processing for a stale signature', async () => {
    const staleTs = String(Date.now() - 31 * 60_000)
    const signature = `ts=${staleTs},v1=${await sign('order-1', 'stale-bg', staleTs)}`
    const pending: Promise<unknown>[] = []
    const executionCtx = { waitUntil: (promise: Promise<unknown>) => { pending.push(promise) }, passThroughOnException: () => {} } as ExecutionContext
    const response = await app.fetch(new Request('http://localhost/webhooks/mercadopago?type=order&data.id=order-1', {
      method: 'POST',
      headers: { 'x-signature': signature, 'x-request-id': 'stale-bg' },
    }), env, executionCtx)
    await Promise.all(pending)
    expect(response.status).toBe(401)
    // Only the per-request middleware client was created; no distinct background client.
    expect(dbMockState.clientEnds).toHaveLength(1)
    expect(await testDb.select().from(paymentWebhookInbox)).toHaveLength(0)
  })

  it('missing secret is 503', async () => {
    const noSecret = await app.request('/webhooks/mercadopago?type=order&data.id=x', { method: 'POST' }, { ...env, MP_WEBHOOK_SECRET: undefined })
    expect(noSecret.status).toBe(503)
  })

  it('still returns 200 and durably persists when the provider budget is exhausted', async () => {
    // Freeze only Date so the pre-exhaust window and the route's real-clock read land in
    // the same rate-limit minute; postgres.js timers stay real. Restore in finally.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-07-19T12:00:00.000Z'))
    try {
      // A configured provider whose background refresh will be deferred by the budget.
      const budgetEnv = { ...env, MP_ACCESS_TOKEN: 'test-token', MP_APPLICATION_ID: 'app', MP_ACCOUNT_ID: 'acct', MP_LIVE_MODE: 'false' as const }
      const now = new Date()
      const budget = createProviderGetBudget(testDb, env.RATE_LIMIT_HMAC_SECRET)
      for (let i = 0; i < 60; i++) await budget.consume(now)
      // Any external provider call would be a bug: the budget must defer first.
      const fetchSpy = vi.fn<typeof fetch>(async () => { throw new Error('provider must not be called when budget is exhausted') })
      vi.stubGlobal('fetch', fetchSpy)

      const signature = await freshSignature('order-1', 'budget-exhausted')
      const pending: Promise<unknown>[] = []
      const executionCtx = { waitUntil: (promise: Promise<unknown>) => { pending.push(promise) }, passThroughOnException: () => {} } as ExecutionContext
      const response = await app.fetch(new Request('http://localhost/webhooks/mercadopago?type=order&data.id=order-1', {
        method: 'POST',
        headers: { 'x-signature': signature, 'x-request-id': 'budget-exhausted' },
      }), budgetEnv, executionCtx)
      await Promise.all(pending)

      expect(response.status).toBe(200)
      const rows = await testDb.select().from(paymentWebhookInbox)
      expect(rows).toHaveLength(1)
      expect(rows[0]!.status).toBe('PENDING')
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses and closes a distinct background database client', async () => {
    const signature = await freshSignature('order-1', 'background-1')
    const pending: Promise<unknown>[] = []
    const executionCtx = { waitUntil: (promise: Promise<unknown>) => { pending.push(promise) }, passThroughOnException: () => {} } as ExecutionContext
    const response = await app.fetch(new Request('http://localhost/webhooks/mercadopago?type=order&data.id=order-1', {
      method: 'POST',
      headers: { 'x-signature': signature, 'x-request-id': 'background-1' },
    }), env, executionCtx)
    expect(response.status).toBe(200)
    await Promise.all(pending)
    expect(new Set(dbMockState.clientEnds).size).toBe(2)
    expect(dbMockState.clientEnds).toHaveLength(2)
  })
})

describe('webhook inbox processor', () => {
  it('marks unknown provider Order for review', async () => {
    const now = new Date()
    const queued = await enqueueWebhook(testDb, { topic: 'order', resourceId: 'order-1', requestId: 'req-1', signatureTimestamp: '1' }, now)
    await processWebhookInboxItem(testDb, provider(), allowBudget, queued.id, 'lease-1', now)
    const [row] = await testDb.select().from(paymentWebhookInbox).where(eq(paymentWebhookInbox.id, queued.id))
    expect(row?.status).toBe('REVIEW_REQUIRED')
    expect(row?.failureClass).toBe('UNKNOWN_ORDER')
  })

  it('moves the inbox to review instead of scheduling attempt nine', async () => {
    const now = new Date()
    const queued = await enqueueWebhook(testDb, { topic: 'order', resourceId: 'order-1', requestId: 'attempt-eight', signatureTimestamp: '1' }, now)
    await testDb.update(paymentWebhookInbox).set({ attemptCount: 7 }).where(eq(paymentWebhookInbox.id, queued.id))
    const failing = provider({ getOrder: vi.fn(async () => { throw new PaymentProviderError('PROVIDER_UNAVAILABLE') }) })
    await expect(processWebhookInboxItem(testDb, failing, allowBudget, queued.id, 'worker-a', now)).resolves.toBe('CLAIMED')
    expect((await testDb.select().from(paymentWebhookInbox).where(eq(paymentWebhookInbox.id, queued.id)))[0]).toMatchObject({
      status: 'REVIEW_REQUIRED',
      attemptCount: 8,
      failureClass: 'RETRY_EXHAUSTED',
      leaseOwner: null,
      leasedUntil: null,
    })
  })
})
