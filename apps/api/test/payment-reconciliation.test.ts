import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createActiveStoreTestFixture, createVerifiedTestAccount, migrateTestDb, truncateAll, testDb, closeTestDb, type StoreFixtureInput } from './helpers/test-db'
import { createCategory, createProduct } from '../src/services/catalog.service'
import { createOrder } from '../src/services/order.service'
import { updateStore } from '../src/services/store.service'
import { orderEvents, orders, paymentOperations, paymentWebhookInbox, payments, pushOutbox } from '../src/db/schema'
import { enqueueWebhook, processWebhookInboxItem } from '../src/payments/webhook-inbox.service'
import { createProviderGetBudget, PROVIDER_BUDGET_SUBJECT } from '../src/payments/provider-budget'
import { POLICIES } from '../src/security/rate-limit-policies'
import { PostgresRateLimiter } from '../src/security/rate-limit'
import { runPaymentReconciliation, type ReconciliationOptions, type ReconciliationStage } from '../src/payments/reconciliation.service'
import { PaymentProviderError, type PaymentProvider, type ProviderOrderSnapshot } from '../src/payments/provider'
import { enqueuePaymentOperation } from '../src/payments/operation-queue.service'
import { registerPushDevice } from '../src/push/device.service'
import { applyProviderSnapshot } from '../src/payments/transition.service'

const storeInput: StoreFixtureInput = { name: 'Pizzaria', slug: 'pizzaria', category: 'PIZZARIA', phone: '4433334444', city: 'C', addressText: 'Rua A, 1', lat: -23.55, lng: -51.9, owner: { name: 'João', email: 'recon-store@test.local', password: 'senha123' } }
let customerId: string
let productId: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture(storeInput)
  await updateStore(testDb, store.id, { openingHours: Array.from({ length: 7 }, (_, dow) => ({ dow, open: '00:00', close: '23:59' })), deliveryFeeMode: 'FIXED', deliveryFixedFeeCents: 0, minOrderCents: 1000 })
  customerId = (await createVerifiedTestAccount(testDb, { name: 'Recon', phone: '44999998888', password: 'senha123', role: 'CUSTOMER', acceptedTerms: true }, 'test-secret')).user.id
  await registerPushDevice(testDb, customerId, 'CUSTOMER', {
    installationId: 'recon-customer-browser', client: 'CUSTOMER_WEB', fid: 'fid_recon_customer_abcdefgh',
  })
  const category = await createCategory(testDb, store.id, { name: 'Pizzas' })
  productId = (await createProduct(testDb, store.id, { categoryId: category.id, name: 'Pizza', basePriceCents: 6000, isAvailable: true })).id
})
afterAll(closeTestDb)

async function pendingPayment(expiresAt: Date | null = null, method: 'PIX' | 'CARD' = 'PIX', orderStatus: 'PENDING' | 'AWAITING_PAYMENT' = 'PENDING') {
  const { order } = await createOrder(testDb, customerId, { storeSlug: 'pizzaria', fulfillment: 'PICKUP', paymentMethod: 'CASH', items: [{ productId, quantity: 1, selections: [] }], idempotencyKey: crypto.randomUUID() })
  await testDb.update(orders).set({ status: orderStatus, paymentMethod: method === 'CARD' ? 'CARD_ONLINE' : 'PIX_ONLINE' }).where(eq(orders.id, order.id))
  const [payment] = await testDb.insert(payments).values({ orderId: order.id, providerOrderId: `mp-${order.id}`, providerTransactionId: `tx-${order.id}`, method, expectedAmountCents: order.totalCents, expectedCurrency: 'BRL', expectedCountry: 'BR', expectedApplicationId: 'app-test', expectedAccountId: 'account-test', expectedLiveMode: false, createIdempotencyKey: crypto.randomUUID(), expiresAt }).returning()
  return payment!
}

function snapshot(payment: typeof payments.$inferSelect, patch: Partial<ProviderOrderSnapshot> = {}): ProviderOrderSnapshot {
  return { providerOrderId: payment.providerOrderId!, providerTransactionId: payment.providerTransactionId!, orderStatus: 'created', orderStatusDetail: 'pending', transactionStatus: 'pending', transactionStatusDetail: 'pending', externalReference: payment.orderId, totalAmountCents: payment.expectedAmountCents, refundedAmountCents: 0, countryCode: 'BR', currency: 'BRL', processingMode: 'automatic', method: payment.method, paymentMethodId: payment.method === 'CARD' ? 'visa' : 'pix', applicationId: payment.expectedApplicationId, accountId: payment.expectedAccountId, liveMode: false, transactionCount: 1, pix: null, updatedAt: new Date(), ...patch }
}

function provider(overrides: Partial<PaymentProvider> = {}, payment?: typeof payments.$inferSelect): PaymentProvider {
  const base = payment ? snapshot(payment) : { providerOrderId: 'unknown', providerTransactionId: 'tx', orderStatus: 'created', orderStatusDetail: 'pending', transactionStatus: 'pending', transactionStatusDetail: 'pending', externalReference: 'missing', totalAmountCents: 100, refundedAmountCents: 0, countryCode: 'BR', currency: 'BRL', processingMode: 'automatic', method: 'PIX' as const, paymentMethodId: 'pix', applicationId: 'app', accountId: 'account', liveMode: false, transactionCount: 1, pix: null, updatedAt: new Date() }
  return { getAccountId: vi.fn(async () => 'account-test'), getOrder: vi.fn(async () => base), searchOrders: vi.fn(async () => []), createOrder: vi.fn(), cancelOrder: vi.fn(), refundOrder: vi.fn(), refundPartial: vi.fn(), ...overrides } as PaymentProvider
}

const allowBudget = { consume: async () => ({ allowed: true, retryAfterSeconds: 0 }) }
const context = { resolvePayerEmail: (email: string | null) => email ?? 'masked@test.local', providerBudget: allowBudget }
const only = (...stages: ReconciliationStage[]): ReconciliationOptions => ({ stages, limits: { inbox: 1, operations: 1, creates: 1, snapshots: 1, expirations: 1, reviews: 1 } })
const stages = ['leases', 'dependencies', 'inbox', 'creates', 'snapshots', 'expirations', 'operations', 'reviews'] as const

async function configureFastRefreshCandidate(paymentId: string, createdAt: Date, updatedAt: Date) {
  await testDb.update(payments).set({
    createdAt,
    updatedAt,
    lastReconciledAt: updatedAt,
    nextReconcileAt: new Date(createdAt.getTime() + 5 * 60_000),
  }).where(eq(payments.id, paymentId))
}

describe('bounded local PIX APRO eager reconciliation', () => {
  it('suppresses the synchronous initiating result but not a later authoritative approval', async () => {
    const sync = await pendingPayment(null, 'PIX', 'AWAITING_PAYMENT')
    const approvedSync = snapshot(sync, { orderStatus: 'processed', orderStatusDetail: 'accredited', transactionStatus: 'processed' })
    await applyProviderSnapshot(testDb, sync.id, approvedSync, new Date(), { notifyInitiatingCustomer: false })
    expect((await testDb.select().from(pushOutbox).where(eq(pushOutbox.orderId, sync.orderId))).filter((row) => row.kind === 'PAYMENT_APPROVED')).toHaveLength(0)

    const authoritative = await pendingPayment(null, 'PIX', 'AWAITING_PAYMENT')
    const approved = snapshot(authoritative, { orderStatus: 'processed', orderStatusDetail: 'accredited', transactionStatus: 'processed' })
    await applyProviderSnapshot(testDb, authoritative.id, approved, new Date())
    await applyProviderSnapshot(testDb, authoritative.id, approved, new Date())
    expect((await testDb.select().from(pushOutbox).where(eq(pushOutbox.orderId, authoritative.orderId))).filter((row) => row.kind === 'PAYMENT_APPROVED')).toHaveLength(1)
  })

  it('uses one reason-specific cancellation event for rejected payment', async () => {
    const payment = await pendingPayment(null, 'CARD', 'AWAITING_PAYMENT')
    const rejected = snapshot(payment, { orderStatus: 'failed', orderStatusDetail: 'cc_rejected_other_reason', transactionStatus: 'failed' })
    await applyProviderSnapshot(testDb, payment.id, rejected, new Date())
    const rows = await testDb.select().from(pushOutbox).where(eq(pushOutbox.orderId, payment.orderId))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'ORDER_CANCELLED', reasonCode: 'PAYMENT_REJECTED' })
  })

  it('eagerly refreshes a recent identified pending PIX and releases it once', async () => {
    const createdAt = new Date('2026-07-17T12:00:00.000Z')
    const now = new Date(createdAt.getTime() + 10_000)
    const payment = await pendingPayment(null, 'PIX', 'AWAITING_PAYMENT')
    await testDb.update(payments).set({ createdAt, updatedAt: createdAt, lastReconciledAt: createdAt, nextReconcileAt: new Date(createdAt.getTime() + 5 * 60_000) }).where(eq(payments.id, payment.id))
    const approved = snapshot(payment, { orderStatus: 'processed', orderStatusDetail: 'accredited', transactionStatus: 'processed', transactionStatusDetail: 'accredited', pix: null })
    const getOrder = vi.fn(async () => approved)
    const options = { ...only('snapshots'), eagerPendingPix: true }
    const first = await runPaymentReconciliation(testDb, provider({ getOrder }, payment), now, context, options)
    const second = await runPaymentReconciliation(testDb, provider({ getOrder }, payment), new Date(now.getTime() + 10_000), context, options)
    expect(first.snapshotsRefreshed).toBe(1)
    expect(second.snapshotsRefreshed).toBe(0)
    expect(getOrder).toHaveBeenCalledTimes(1)
    expect((await testDb.select().from(payments).where(eq(payments.id, payment.id)))[0]).toMatchObject({ status: 'APPROVED', reconciliationState: 'HEALTHY', reconciliationFailure: null })
    expect((await testDb.select().from(orders).where(eq(orders.id, payment.orderId)))[0]?.status).toBe('PENDING')
    const events = await testDb.select().from(orderEvents).where(eq(orderEvents.orderId, payment.orderId))
    expect(events.filter((event) => event.note === 'pagamento confirmado')).toHaveLength(1)
  })

  it('does not eagerly refresh before 10 seconds, after 60 seconds, or for CARD', async () => {
    const createdAt = new Date('2026-07-17T12:00:00.000Z')
    const now = new Date(createdAt.getTime() + 10_000)
    const tooSoon = await pendingPayment(null, 'PIX', 'AWAITING_PAYMENT')
    await configureFastRefreshCandidate(tooSoon.id, createdAt, new Date(now.getTime() - 5_000))
    const tooOld = await pendingPayment(null, 'PIX', 'AWAITING_PAYMENT')
    await configureFastRefreshCandidate(tooOld.id, new Date(now.getTime() - 61_000), new Date(now.getTime() - 11_000))
    const card = await pendingPayment(null, 'CARD', 'AWAITING_PAYMENT')
    await configureFastRefreshCandidate(card.id, createdAt, createdAt)
    const getOrder = vi.fn()
    await runPaymentReconciliation(testDb, provider({ getOrder }), now, context, { ...only('snapshots'), eagerPendingPix: true, limits: { ...only('snapshots').limits, snapshots: 10 } })
    expect(getOrder).not.toHaveBeenCalled()
  })

  it('keeps a recent PIX on the normal five-minute schedule without the eager option', async () => {
    const createdAt = new Date('2026-07-17T12:00:00.000Z')
    const now = new Date(createdAt.getTime() + 20_000)
    const payment = await pendingPayment(null, 'PIX', 'AWAITING_PAYMENT')
    await configureFastRefreshCandidate(payment.id, createdAt, createdAt)
    const getOrder = vi.fn()
    await runPaymentReconciliation(testDb, provider({ getOrder }), now, context, { ...only('snapshots'), eagerPendingPix: false })
    expect(getOrder).not.toHaveBeenCalled()
  })

  it('does not let an eager review row consume the bounded snapshot batch', async () => {
    const createdAt = new Date('2026-07-17T12:00:00.000Z')
    const now = new Date(createdAt.getTime() + 10_000)
    const reviewed = await pendingPayment(null, 'PIX', 'AWAITING_PAYMENT')
    const actionable = await pendingPayment(null, 'PIX', 'AWAITING_PAYMENT')
    await configureFastRefreshCandidate(reviewed.id, createdAt, createdAt)
    await configureFastRefreshCandidate(actionable.id, createdAt, createdAt)
    await testDb.update(payments).set({ reconciliationState: 'REVIEW_REQUIRED', reconciliationFailure: 'MISMATCH_ACCOUNT', nextReconcileAt: null }).where(eq(payments.id, reviewed.id))
    const getOrder = vi.fn(async () => snapshot(actionable))
    const summary = await runPaymentReconciliation(testDb, provider({ getOrder }, actionable), now, context, { ...only('snapshots'), eagerPendingPix: true })
    expect(summary.snapshotsRefreshed).toBe(1)
    expect(getOrder).toHaveBeenCalledWith(actionable.providerOrderId)
  })

  it('polls a local APRO PIX at most once per interval and stops the eager path after 60 seconds', async () => {
    const createdAt = new Date('2026-07-17T12:00:00.000Z')
    const payment = await pendingPayment(null, 'PIX', 'AWAITING_PAYMENT')
    await configureFastRefreshCandidate(payment.id, createdAt, createdAt)
    const pending = snapshot(payment, { orderStatus: 'action_required', orderStatusDetail: 'waiting_transfer', transactionStatus: 'action_required', transactionStatusDetail: 'waiting_transfer', pix: { qrCode: 'sanitized-test-marker', qrCodeBase64: null, ticketUrl: null, expiresAt: new Date(createdAt.getTime() + 30 * 60_000) } })
    const getOrder = vi.fn(async () => pending)
    const options = { ...only('snapshots'), eagerPendingPix: true }
    for (const seconds of [10, 20, 30, 40, 50, 60]) await runPaymentReconciliation(testDb, provider({ getOrder }, payment), new Date(createdAt.getTime() + seconds * 1_000), context, options)
    await runPaymentReconciliation(testDb, provider({ getOrder }, payment), new Date(createdAt.getTime() + 70_000), context, options)
    expect(getOrder).toHaveBeenCalledTimes(6)
    expect((await testDb.select().from(payments).where(eq(payments.id, payment.id)))[0]).toMatchObject({ status: 'PENDING', reconciliationState: 'HEALTHY', reconciliationAttemptCount: 0 })
  })

  it('claims one eager PIX refresh once across overlapping reconcilers', async () => {
    const createdAt = new Date('2026-07-17T12:00:00.000Z')
    const now = new Date(createdAt.getTime() + 10_000)
    const payment = await pendingPayment(null, 'PIX', 'AWAITING_PAYMENT')
    await configureFastRefreshCandidate(payment.id, createdAt, createdAt)
    const getOrder = vi.fn(async () => snapshot(payment, { orderStatus: 'action_required', orderStatusDetail: 'waiting_transfer', transactionStatus: 'action_required', transactionStatusDetail: 'waiting_transfer', pix: { qrCode: 'sanitized-test-marker', qrCodeBase64: null, ticketUrl: null, expiresAt: new Date(createdAt.getTime() + 30 * 60_000) } }))
    const fake = provider({ getOrder }, payment)
    const options = { ...only('snapshots'), eagerPendingPix: true }
    const [first, second] = await Promise.all([runPaymentReconciliation(testDb, fake, now, context, options), runPaymentReconciliation(testDb, fake, now, context, options)])
    expect(first.snapshotsRefreshed + second.snapshotsRefreshed).toBe(1)
    expect(getOrder).toHaveBeenCalledTimes(1)
  })

  it('does not let eager polling bypass a provider failure backoff', async () => {
    const createdAt = new Date('2026-07-17T12:00:00.000Z')
    const firstNow = new Date(createdAt.getTime() + 10_000)
    const payment = await pendingPayment(null, 'PIX', 'AWAITING_PAYMENT')
    await configureFastRefreshCandidate(payment.id, createdAt, createdAt)
    const getOrder = vi.fn(async () => { throw new PaymentProviderError('RATE_LIMITED', 429, 120) })
    const options = { ...only('snapshots'), eagerPendingPix: true }
    await runPaymentReconciliation(testDb, provider({ getOrder }, payment), firstNow, context, options)
    await runPaymentReconciliation(testDb, provider({ getOrder }, payment), new Date(firstNow.getTime() + 10_000), context, options)
    expect(getOrder).toHaveBeenCalledTimes(1)
    expect((await testDb.select().from(payments).where(eq(payments.id, payment.id)))[0]).toMatchObject({ reconciliationState: 'PENDING', reconciliationFailure: 'RATE_LIMITED', reconciliationAttemptCount: 1 })
  })
})

type IsolationState = {
  leases: { inboxStatus: string; inboxAttemptCount: number; operationStatus: string; operationAttemptCount: number }
  dependencies: { childStatus: string; childFailureClass: string | null }
  inbox: { status: string; attemptCount: number; failureClass: string | null }
  operations: { status: string; attemptCount: number; resultCode: string | null; paymentStatus: string }
  creates: { providerOrderId: string | null; providerTransactionId: string | null; reconciliationState: string }
  snapshots: { reconciliationState: string; reconciliationAttemptCount: number; providerStatus: string | null; nextReconcileAt: Date | null }
  expirations: { cancelOperationCount: number }
  reviews: { reconciliationState: string; reconciliationFailure: string | null; reconciliationAttemptCount: number; nextReconcileAt: Date | null }
}

type IsolationFixture = {
  provider: PaymentProvider
  before: IsolationState
  selectedAfter: IsolationState
  readState: () => Promise<IsolationState>
}

async function createIsolationFixture(now: Date): Promise<IsolationFixture> {
  const operationAt = new Date(now.getTime() - 5 * 60_000)
  const createAt = new Date(now.getTime() - 4 * 60_000)
  const snapshotAt = new Date(now.getTime() - 3 * 60_000)
  const reviewAt = new Date(now.getTime() - 2 * 60_000)
  const leaseAt = new Date(now.getTime() - 60_000)
  const expiredAt = new Date(now.getTime() - 1_000)
  const futureAt = new Date(now.getTime() + 60 * 60_000)
  const retryAt = new Date(now.getTime() + 5 * 60_000)

  const operationPayment = await pendingPayment()
  await testDb.update(payments).set({ status: 'APPROVED' }).where(eq(payments.id, operationPayment.id))
  const operationKey = 'cancel:' + operationPayment.id + ':isolation-operation'
  const operation = await enqueuePaymentOperation(testDb, {
    paymentId: operationPayment.id,
    type: 'CANCEL',
    amountCents: null,
    businessKey: operationKey,
    idempotencyKey: operationKey,
  }, operationAt)

  const leasePayment = await pendingPayment()
  await testDb.update(payments).set({ status: 'APPROVED' }).where(eq(payments.id, leasePayment.id))
  const leaseOperationKey = 'cancel:' + leasePayment.id + ':isolation-lease'
  const leaseOperation = await enqueuePaymentOperation(testDb, {
    paymentId: leasePayment.id,
    type: 'CANCEL',
    amountCents: null,
    businessKey: leaseOperationKey,
    idempotencyKey: leaseOperationKey,
  }, leaseAt)
  await testDb.update(paymentOperations).set({ status: 'PROCESSING', leaseOwner: 'expired-lease', leasedUntil: expiredAt }).where(eq(paymentOperations.id, leaseOperation.id))
  const leaseInbox = await enqueueWebhook(testDb, { topic: 'order', resourceId: 'lease-isolation-resource', requestId: crypto.randomUUID(), signatureTimestamp: '1' }, leaseAt)
  await testDb.update(paymentWebhookInbox).set({ status: 'PROCESSING', leaseOwner: 'expired-lease', leasedUntil: expiredAt }).where(eq(paymentWebhookInbox.id, leaseInbox.id))

  const dependencyPayment = await pendingPayment()
  await testDb.update(payments).set({ status: 'APPROVED' }).where(eq(payments.id, dependencyPayment.id))
  const predecessorKey = 'cancel:' + dependencyPayment.id + ':isolation-predecessor'
  const predecessor = await enqueuePaymentOperation(testDb, {
    paymentId: dependencyPayment.id,
    type: 'CANCEL',
    amountCents: null,
    businessKey: predecessorKey,
    idempotencyKey: predecessorKey,
  }, now)
  await testDb.update(paymentOperations).set({ status: 'REVIEW_REQUIRED' }).where(eq(paymentOperations.id, predecessor.id))
  const [dependencyChild] = await testDb.insert(paymentOperations).values({
    paymentId: dependencyPayment.id,
    type: 'CANCEL',
    amountCents: null,
    expectedRefundedAmountCents: null,
    businessKey: 'cancel:' + dependencyPayment.id + ':isolation-child',
    idempotencyKey: 'cancel:' + dependencyPayment.id + ':isolation-child',
    dependsOnOperationId: predecessor.id,
    status: 'PENDING',
    nextAttemptAt: now,
    createdAt: now,
    updatedAt: now,
  }).returning()

  const inboxResourceId = 'unknown-isolation-' + crypto.randomUUID()
  const inbox = await enqueueWebhook(testDb, { topic: 'order', resourceId: inboxResourceId, requestId: crypto.randomUUID(), signatureTimestamp: '1' }, now)

  const createPayment = await pendingPayment()
  await testDb.update(payments).set({ providerOrderId: null, providerTransactionId: null, nextReconcileAt: createAt }).where(eq(payments.id, createPayment.id))
  const recoveredOrderId = 'recovered-' + createPayment.id
  const recoveredTransactionId = 'recovered-tx-' + createPayment.id
  const recoveredCreateSnapshot = snapshot(createPayment, { providerOrderId: recoveredOrderId, providerTransactionId: recoveredTransactionId })

  const snapshotPayment = await pendingPayment()
  await testDb.update(payments).set({ nextReconcileAt: snapshotAt }).where(eq(payments.id, snapshotPayment.id))

  const expirationPayment = await pendingPayment(expiredAt, 'PIX', 'AWAITING_PAYMENT')
  await testDb.update(payments).set({ nextReconcileAt: futureAt }).where(eq(payments.id, expirationPayment.id))
  const expirationKey = 'cancel:' + expirationPayment.id + ':ORDER_CANCELLED'

  const reviewPayment = await pendingPayment()
  await testDb.update(payments).set({ reconciliationState: 'REVIEW_REQUIRED', reconciliationFailure: 'ORDER_NOT_FOUND', nextReconcileAt: reviewAt }).where(eq(payments.id, reviewPayment.id))

  const inboxUnknownSnapshot = snapshot(snapshotPayment, {
    providerOrderId: 'unknown-order-' + snapshotPayment.id,
    providerTransactionId: 'unknown-tx-' + snapshotPayment.id,
    externalReference: 'missing-order',
  })
  const cancelledOperationSnapshot = snapshot(operationPayment, {
    orderStatus: 'canceled',
    orderStatusDetail: 'canceled',
    transactionStatus: 'canceled',
    transactionStatusDetail: 'canceled',
  })
  const stageProvider = provider({
    getOrder: vi.fn(async (providerOrderId: string) => {
      if (providerOrderId === inboxResourceId) return inboxUnknownSnapshot
      if (providerOrderId === recoveredOrderId) return recoveredCreateSnapshot
      if (providerOrderId === operationPayment.providerOrderId) return snapshot(operationPayment, { orderStatus: 'action_required', orderStatusDetail: 'waiting_transfer', transactionStatus: 'action_required', transactionStatusDetail: 'waiting_transfer' })
      if (providerOrderId === snapshotPayment.providerOrderId) return snapshot(snapshotPayment)
      if (providerOrderId === reviewPayment.providerOrderId) return snapshot(reviewPayment)
      throw new Error('unexpected getOrder target')
    }),
    searchOrders: vi.fn(async (orderId: string, createdAt: Date, reconciliationNow: Date) => {
      expect(createdAt).toEqual(createPayment.createdAt)
      expect(reconciliationNow).toEqual(now)
      if (orderId === createPayment.orderId) return [recoveredCreateSnapshot]
      throw new Error('unexpected searchOrders target')
    }),
    cancelOrder: vi.fn(async (providerOrderId: string) => {
      if (providerOrderId === operationPayment.providerOrderId) return cancelledOperationSnapshot
      throw new Error('unexpected cancelOrder target')
    }),
  })

  const readState = async (): Promise<IsolationState> => {
    const [leaseInboxRow] = await testDb.select().from(paymentWebhookInbox).where(eq(paymentWebhookInbox.id, leaseInbox.id))
    const [leaseOperationRow] = await testDb.select().from(paymentOperations).where(eq(paymentOperations.id, leaseOperation.id))
    const [dependencyChildRow] = await testDb.select().from(paymentOperations).where(eq(paymentOperations.id, dependencyChild!.id))
    const [inboxRow] = await testDb.select().from(paymentWebhookInbox).where(eq(paymentWebhookInbox.id, inbox.id))
    const [operationRow] = await testDb.select().from(paymentOperations).where(eq(paymentOperations.id, operation.id))
    const [operationPaymentRow] = await testDb.select().from(payments).where(eq(payments.id, operationPayment.id))
    const [createPaymentRow] = await testDb.select().from(payments).where(eq(payments.id, createPayment.id))
    const [snapshotPaymentRow] = await testDb.select().from(payments).where(eq(payments.id, snapshotPayment.id))
    const expirationOperations = await testDb.select({ id: paymentOperations.id }).from(paymentOperations).where(eq(paymentOperations.businessKey, expirationKey))
    const [reviewPaymentRow] = await testDb.select().from(payments).where(eq(payments.id, reviewPayment.id))

    return {
      leases: { inboxStatus: leaseInboxRow!.status, inboxAttemptCount: leaseInboxRow!.attemptCount, operationStatus: leaseOperationRow!.status, operationAttemptCount: leaseOperationRow!.attemptCount },
      dependencies: { childStatus: dependencyChildRow!.status, childFailureClass: dependencyChildRow!.failureClass },
      inbox: { status: inboxRow!.status, attemptCount: inboxRow!.attemptCount, failureClass: inboxRow!.failureClass },
      operations: { status: operationRow!.status, attemptCount: operationRow!.attemptCount, resultCode: operationRow!.resultCode, paymentStatus: operationPaymentRow!.status },
      creates: { providerOrderId: createPaymentRow!.providerOrderId, providerTransactionId: createPaymentRow!.providerTransactionId, reconciliationState: createPaymentRow!.reconciliationState },
      snapshots: { reconciliationState: snapshotPaymentRow!.reconciliationState, reconciliationAttemptCount: snapshotPaymentRow!.reconciliationAttemptCount, providerStatus: snapshotPaymentRow!.providerStatus, nextReconcileAt: snapshotPaymentRow!.nextReconcileAt },
      expirations: { cancelOperationCount: expirationOperations.length },
      reviews: { reconciliationState: reviewPaymentRow!.reconciliationState, reconciliationFailure: reviewPaymentRow!.reconciliationFailure, reconciliationAttemptCount: reviewPaymentRow!.reconciliationAttemptCount, nextReconcileAt: reviewPaymentRow!.nextReconcileAt },
    }
  }

  const before = await readState()
  const selectedAfter: IsolationState = {
    leases: { inboxStatus: 'PENDING', inboxAttemptCount: 0, operationStatus: 'PENDING', operationAttemptCount: 0 },
    dependencies: { childStatus: 'REVIEW_REQUIRED', childFailureClass: 'DEPENDENCY_REVIEW_REQUIRED' },
    inbox: { status: 'REVIEW_REQUIRED', attemptCount: 1, failureClass: 'UNKNOWN_ORDER' },
    operations: { status: 'SUCCEEDED', attemptCount: 1, resultCode: 'CANCELLED', paymentStatus: 'APPROVED' },
    creates: { providerOrderId: recoveredOrderId, providerTransactionId: recoveredTransactionId, reconciliationState: 'HEALTHY' },
    snapshots: { reconciliationState: 'HEALTHY', reconciliationAttemptCount: 0, providerStatus: 'created', nextReconcileAt: retryAt },
    expirations: { cancelOperationCount: 1 },
    reviews: { reconciliationState: 'HEALTHY', reconciliationFailure: null, reconciliationAttemptCount: 0, nextReconcileAt: retryAt },
  }

  return { provider: stageProvider, before, selectedAfter, readState }
}

describe('payment reconciliation', () => {
  it('processes due inbox with bounded limit and reports counts only', async () => {
    const now = new Date()
    await enqueueWebhook(testDb, { topic: 'order', resourceId: 'unknown', requestId: 'req', signatureTimestamp: '1' }, now)
    const summary = await runPaymentReconciliation(testDb, provider(), now, context, only('inbox'))
    expect(summary.inboxProcessed).toBe(1)
    expect(summary.stageFailures).toBe(0)
    expect(Object.keys(summary)).not.toContain('resourceId')
  })

  it.each(stages)('isolates reconciliation stage %s', async (stage) => {
    const now = new Date()
    const fixture = await createIsolationFixture(now)
    const summary = await runPaymentReconciliation(testDb, fixture.provider, now, context, only(stage))
    const after = await fixture.readState()

    for (const unrelatedStage of stages.filter((candidate) => candidate !== stage)) {
      expect(after[unrelatedStage]).toEqual(fixture.before[unrelatedStage])
    }
    expect(after[stage]).toEqual(fixture.selectedAfter[stage])

    const expectedSummary = {
      leasesRecovered: 0,
      dependenciesReviewed: 0,
      operationsReleased: 0,
      inboxProcessed: 0,
      inboxDeferred: 0,
      operationsProcessed: 0,
      createsRecovered: 0,
      snapshotsRefreshed: 0,
      paymentsExpired: 0,
      reviewsRechecked: 0,
      stageFailures: 0,
    }
    if (stage === 'leases') expectedSummary.leasesRecovered = 2
    if (stage === 'dependencies') expectedSummary.dependenciesReviewed = 1
    if (stage === 'inbox') expectedSummary.inboxProcessed = 1
    if (stage === 'operations') {
      expectedSummary.operationsReleased = 1
      expectedSummary.operationsProcessed = 1
    }
    if (stage === 'creates') expectedSummary.createsRecovered = 1
    if (stage === 'snapshots') expectedSummary.snapshotsRefreshed = 1
    if (stage === 'expirations') expectedSummary.paymentsExpired = 1
    if (stage === 'reviews') expectedSummary.reviewsRechecked = 1
    expect(summary).toEqual(expectedSummary)

    const calls = {
      getAccountId: fixture.provider.getAccountId,
      getOrder: fixture.provider.getOrder,
      searchOrders: fixture.provider.searchOrders,
      createOrder: fixture.provider.createOrder,
      cancelOrder: fixture.provider.cancelOrder,
      refundOrder: fixture.provider.refundOrder,
      refundPartial: fixture.provider.refundPartial,
    }
    const expectedCalls: Record<ReconciliationStage, Partial<Record<keyof typeof calls, number>>> = {
      leases: {},
      dependencies: {},
      inbox: { getAccountId: 1, getOrder: 1 },
      operations: { getOrder: 1, cancelOrder: 1 },
      creates: { getOrder: 1, searchOrders: 1 },
      snapshots: { getOrder: 1 },
      expirations: {},
      reviews: { getOrder: 1 },
    }
    for (const [name, spy] of Object.entries(calls)) {
      expect(spy).toHaveBeenCalledTimes(expectedCalls[stage][name as keyof typeof calls] ?? 0)
    }
  })

  it('keeps reconciliation summaries, logs, and errors sanitized', async () => {
    const forbidden = ['provider-body-9f4a', 'access-token-9f4a', 'webhook-secret-9f4a', 'signature-9f4a', 'payer@example.invalid', 'qr-content-9f4a', 'postgresql://forbidden.invalid/db']
    const pending = await pendingPayment()
    const providerError = new Error(forbidden.join('|'))
    const getOrder = vi.fn(async () => { throw providerError })
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let result: Awaited<ReturnType<typeof runPaymentReconciliation>> | undefined
    let thrownText = ''

    try {
      try {
        result = await runPaymentReconciliation(
          testDb,
          provider({ getOrder }, pending),
          new Date(),
          context,
          only('snapshots'),
        )
      } catch (error) {
        thrownText = error instanceof Error ? error.message : String(error)
      }

      expect(getOrder).toHaveBeenCalledTimes(1)
      expect(result).toMatchObject({ snapshotsRefreshed: 0, stageFailures: 1 })
      const [persisted] = await testDb.select().from(payments).where(eq(payments.id, pending.id))
      expect(persisted).toMatchObject({
        reconciliationState: 'PENDING',
        reconciliationFailure: 'UNEXPECTED',
        reconciliationAttemptCount: 1,
      })
      expect(persisted?.nextReconcileAt).not.toBeNull()

      const output = JSON.stringify(result) + thrownText + [...logs.mock.calls, ...errors.mock.calls].flat().join(' ')
      expect(forbidden.some((marker) => output.includes(marker))).toBe(false)
    } finally {
      logs.mockRestore()
      errors.mockRestore()
    }
  })

  it('persists known account mismatch as stable review', async () => {
    const pending = await pendingPayment()
    const now = new Date()
    const accountSpy = vi.fn(async () => { throw new Error('account lookup must not run') })
    const mismatchProvider = provider({
      getAccountId: accountSpy,
      getOrder: vi.fn(async () => snapshot(pending, { accountId: 'wrong-account' })),
    }, pending)
    const summary = await runPaymentReconciliation(testDb, mismatchProvider, now, context, only('snapshots'))
    expect(summary.stageFailures).toBe(0)
    expect(accountSpy).not.toHaveBeenCalled()
    expect((await testDb.select().from(payments).where(eq(payments.id, pending.id)))[0]).toMatchObject({
      providerOrderId: pending.providerOrderId,
      providerTransactionId: pending.providerTransactionId,
      status: pending.status,
      reconciliationState: 'REVIEW_REQUIRED',
      reconciliationFailure: 'MISMATCH_ACCOUNT',
      nextReconcileAt: null,
    })
  })

  it('moves attempt eight provider failure to terminal review', async () => {
    const pending = await pendingPayment()
    await testDb.update(payments).set({ reconciliationAttemptCount: 7 }).where(eq(payments.id, pending.id))
    const now = new Date()
    const failing = provider({ getOrder: vi.fn(async () => { throw new PaymentProviderError('PROVIDER_UNAVAILABLE') }) }, pending)
    await runPaymentReconciliation(testDb, failing, now, context, only('snapshots'))
    expect((await testDb.select().from(payments).where(eq(payments.id, pending.id)))[0]).toMatchObject({ reconciliationState: 'REVIEW_REQUIRED', reconciliationFailure: 'RETRY_EXHAUSTED', reconciliationAttemptCount: 8 })
  })

  it('keeps a zero-result CARD create bounded and never replays createOrder', async () => {
    const payment = await pendingPayment()
    const now = new Date('2026-07-16T12:00:00.000Z')
    await testDb.update(payments).set({
      method: 'CARD', providerOrderId: null, providerTransactionId: null,
      nextReconcileAt: now, qrCode: null, qrCodeBase64: null,
    }).where(eq(payments.id, payment.id))
    const searchOrders = vi.fn(async () => [])
    const createOrder = vi.fn()

    await runPaymentReconciliation(testDb, provider({ searchOrders, createOrder }), now, context, only('creates'))

    expect(searchOrders).toHaveBeenCalledOnce()
    expect(createOrder).not.toHaveBeenCalled()
    expect((await testDb.select().from(payments).where(eq(payments.id, payment.id)))[0]).toMatchObject({
      status: 'PENDING', providerOrderId: null, reconciliationState: 'PENDING',
      reconciliationFailure: 'CREATE_NOT_VISIBLE', reconciliationAttemptCount: 1,
    })
  })

  it('applies a later authoritative CARD result after a bounded zero-result run', async () => {
    const payment = await pendingPayment()
    const firstNow = new Date('2026-07-16T12:00:00.000Z')
    await testDb.update(payments).set({
      method: 'CARD', providerOrderId: null, providerTransactionId: null,
      nextReconcileAt: firstNow, qrCode: null, qrCodeBase64: null,
    }).where(eq(payments.id, payment.id))
    await runPaymentReconciliation(testDb, provider({ searchOrders: vi.fn(async () => []) }), firstNow, context, only('creates'))

    const secondNow = new Date('2026-07-16T13:00:00.000Z')
    await testDb.update(payments).set({ nextReconcileAt: secondNow }).where(eq(payments.id, payment.id))
    const found = snapshot(payment, {
      providerOrderId: 'found-card-order', providerTransactionId: 'found-card-transaction',
      method: 'CARD', paymentMethodId: 'master', pix: null,
      orderStatus: 'processed', orderStatusDetail: 'accredited',
      transactionStatus: 'processed', transactionStatusDetail: 'accredited',
    })
    const getOrder = vi.fn(async () => found)
    const result = await runPaymentReconciliation(testDb, provider({
      searchOrders: vi.fn(async () => [found]), getOrder, createOrder: vi.fn(),
    }), secondNow, context, only('creates'))

    expect(result.createsRecovered).toBe(1)
    expect(getOrder).toHaveBeenCalledWith(found.providerOrderId)
    expect((await testDb.select().from(payments).where(eq(payments.id, payment.id)))[0]).toMatchObject({
      status: 'APPROVED', providerOrderId: found.providerOrderId,
      providerTransactionId: found.providerTransactionId, reconciliationState: 'HEALTHY',
    })
  })

  it('moves zero-result CARD create attempt eight to retry-exhausted review', async () => {
    const payment = await pendingPayment()
    const now = new Date('2026-07-16T12:00:00.000Z')
    await testDb.update(payments).set({
      method: 'CARD', providerOrderId: null, providerTransactionId: null,
      reconciliationAttemptCount: 7, nextReconcileAt: now,
      qrCode: null, qrCodeBase64: null,
    }).where(eq(payments.id, payment.id))
    const createOrder = vi.fn()

    await runPaymentReconciliation(testDb, provider({ searchOrders: vi.fn(async () => []), createOrder }), now, context, only('creates'))

    expect(createOrder).not.toHaveBeenCalled()
    expect((await testDb.select().from(payments).where(eq(payments.id, payment.id)))[0]).toMatchObject({
      reconciliationState: 'REVIEW_REQUIRED', reconciliationFailure: 'RETRY_EXHAUSTED',
      reconciliationAttemptCount: 8, nextReconcileAt: null,
    })
  })

  it('retries zero-result PIX with its original key and stops at the shared budget', async () => {
    const payment = await pendingPayment()
    const now = new Date('2026-07-16T12:00:00.000Z')
    await testDb.update(payments).set({
      providerOrderId: null, providerTransactionId: null,
      reconciliationAttemptCount: 7, nextReconcileAt: now,
    }).where(eq(payments.id, payment.id))
    const createOrder = vi.fn(async () => { throw new PaymentProviderError('RESOURCE_LOCKED', 423) })

    await runPaymentReconciliation(testDb, provider({ searchOrders: vi.fn(async () => []), createOrder }), now, context, only('creates'))

    expect(createOrder).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: payment.createIdempotencyKey }))
    expect((await testDb.select().from(payments).where(eq(payments.id, payment.id)))[0]).toMatchObject({
      reconciliationState: 'REVIEW_REQUIRED', reconciliationFailure: 'RETRY_EXHAUSTED',
      reconciliationAttemptCount: 8, nextReconcileAt: null,
    })
  })

  it('moves multiple create matches directly to ambiguous review', async () => {
    const payment = await pendingPayment()
    const now = new Date('2026-07-16T12:00:00.000Z')
    await testDb.update(payments).set({ providerOrderId: null, providerTransactionId: null, nextReconcileAt: now }).where(eq(payments.id, payment.id))
    const match = snapshot(payment, { providerOrderId: 'first-match' })

    await runPaymentReconciliation(testDb, provider({
      searchOrders: vi.fn(async () => [match, { ...match, providerOrderId: 'second-match' }]),
    }), now, context, only('creates'))

    expect((await testDb.select().from(payments).where(eq(payments.id, payment.id)))[0]).toMatchObject({
      reconciliationState: 'REVIEW_REQUIRED', reconciliationFailure: 'AMBIGUOUS_PROVIDER_CREATE',
      reconciliationAttemptCount: 1,
    })
  })

  it('does not let a null-ID review row consume the bounded create batch', async () => {
    const reviewed = await pendingPayment()
    const actionable = await pendingPayment()
    const now = new Date('2026-07-16T12:00:00.000Z')
    await testDb.update(payments).set({
      providerOrderId: null, providerTransactionId: null,
      reconciliationState: 'REVIEW_REQUIRED', reconciliationFailure: 'AMBIGUOUS_PROVIDER_CREATE',
      nextReconcileAt: new Date(now.getTime() - 60_000),
    }).where(eq(payments.id, reviewed.id))
    await testDb.update(payments).set({
      providerOrderId: null, providerTransactionId: null, nextReconcileAt: now,
    }).where(eq(payments.id, actionable.id))
    const found = snapshot(actionable, { providerOrderId: 'actionable-order', providerTransactionId: 'actionable-transaction' })

    const result = await runPaymentReconciliation(testDb, provider({
      searchOrders: vi.fn(async () => [found]),
      getOrder: vi.fn(async () => found),
    }), now, context, only('creates'))

    expect(result.createsRecovered).toBe(1)
    expect((await testDb.select().from(payments).where(eq(payments.id, actionable.id)))[0]!.providerOrderId).toBe(found.providerOrderId)
  })

  it('continues to expiration after snapshot-stage failure', async () => {
    const expired = await pendingPayment(new Date(Date.now() - 1_000), 'PIX', 'AWAITING_PAYMENT')
    const now = new Date()
    const failing = provider({ getOrder: vi.fn(async () => { throw new PaymentProviderError('PROVIDER_UNAVAILABLE') }) }, expired)
    const summary = await runPaymentReconciliation(testDb, failing, now, context, only('snapshots', 'expirations'))
    expect(summary.stageFailures).toBe(1)
    expect(summary.paymentsExpired).toBe(1)
    const [operation] = await testDb.select().from(paymentOperations).where(eq(paymentOperations.businessKey, `cancel:${expired.id}:ORDER_CANCELLED`))
    expect(operation).toMatchObject({ businessKey: `cancel:${expired.id}:ORDER_CANCELLED` })
    expect(operation!.idempotencyKey).toMatch(/^[A-Za-z0-9:_-]{1,64}$/)
  })

  it.each(['PIX', 'CARD'] as const)('expires due %s payment only at deadline', async (method) => {
    const now = new Date('2026-07-16T12:00:00.000Z')
    const due = await pendingPayment(new Date(now.getTime()), method, 'AWAITING_PAYMENT')
    const early = await pendingPayment(new Date(now.getTime() + 1), method, 'AWAITING_PAYMENT')
    const summary = await runPaymentReconciliation(testDb, provider(), now, context, only('expirations'))

    expect(summary.paymentsExpired).toBe(1)
    const [dueOrder] = await testDb.select({ status: orders.status }).from(orders).where(eq(orders.id, due.orderId))
    const [earlyOrder] = await testDb.select({ status: orders.status }).from(orders).where(eq(orders.id, early.orderId))
    expect(dueOrder?.status).toBe('CANCELLED')
    expect(earlyOrder?.status).toBe('AWAITING_PAYMENT')
  })

  it.each(['PIX', 'CARD'] as const)('commercially cancels due %s and processes its operation in one run', async (method) => {
    const now = new Date('2026-07-16T12:30:00.000Z')
    const due = await pendingPayment(now, method, 'AWAITING_PAYMENT')
    await testDb.update(payments).set({ nextReconcileAt: new Date(now.getTime() + 60_000) }).where(eq(payments.id, due.id))
    const cancelled = snapshot(due, {
      orderStatus: 'canceled', orderStatusDetail: 'canceled',
      transactionStatus: 'canceled', transactionStatusDetail: 'canceled',
    })
    const fake = provider({ cancelOrder: vi.fn(async () => cancelled) }, due)
    const summary = await runPaymentReconciliation(testDb, fake, now, context)
    expect(summary.paymentsExpired).toBe(1)
    expect(summary.operationsProcessed).toBe(1)
    expect((await testDb.select({ status: orders.status }).from(orders).where(eq(orders.id, due.orderId)))[0]?.status).toBe('CANCELLED')
  })

  it('does not expire one millisecond before deadline', async () => {
    const deadline = new Date('2026-07-16T12:30:00.000Z')
    const due = await pendingPayment(deadline, 'CARD', 'AWAITING_PAYMENT')
    const summary = await runPaymentReconciliation(testDb, provider({}, due), new Date(deadline.getTime() - 1), context, only('expirations'))
    expect(summary.paymentsExpired).toBe(0)
    expect((await testDb.select({ status: orders.status }).from(orders).where(eq(orders.id, due.orderId)))[0]?.status).toBe('AWAITING_PAYMENT')
  })

  it('lets overlapping reconcilers transition each payment once', async () => {
    const pending = await pendingPayment()
    const now = new Date()
    const [first, second] = await Promise.all([
      runPaymentReconciliation(testDb, provider({}, pending), now, context, only('snapshots')),
      runPaymentReconciliation(testDb, provider({}, pending), now, context, only('snapshots')),
    ])
    expect(first.snapshotsRefreshed + second.snapshotsRefreshed).toBe(1)
    expect((await testDb.select().from(payments).where(eq(payments.id, pending.id)))[0]!.reconciliationAttemptCount).toBe(0)
  })

  it('counts each overlapping inbox, operation, and snapshot claim once', async () => {
    const operationPayment = await pendingPayment()
    const snapshotPayment = await pendingPayment()
    const now = new Date()
    await testDb.update(payments).set({ status: 'APPROVED' }).where(eq(payments.id, operationPayment.id))
    const cancelKey = `cancel:${operationPayment.id}:overlap`
    const queuedOperation = await enqueuePaymentOperation(testDb, {
      paymentId: operationPayment.id,
      type: 'CANCEL',
      amountCents: null,
      businessKey: cancelKey,
      idempotencyKey: cancelKey,
    }, now)
    const queuedInbox = await enqueueWebhook(testDb, {
      topic: 'order',
      resourceId: 'inbox-overlap-resource',
      requestId: 'inbox-overlap-request',
      signatureTimestamp: '1',
    }, now)
    const operationSnapshot = snapshot(operationPayment, { orderStatus: 'canceled', orderStatusDetail: 'canceled' })
    const inboxSnapshot = snapshot(snapshotPayment, {
      providerOrderId: 'inbox-only-order',
      providerTransactionId: 'inbox-only-transaction',
      externalReference: 'missing-order',
    })
    const sharedProvider = provider({
      getOrder: vi.fn(async (providerOrderId: string) => providerOrderId === 'inbox-overlap-resource'
        ? inboxSnapshot
        : providerOrderId === operationPayment.providerOrderId
          ? snapshot(operationPayment, { orderStatus: 'action_required', orderStatusDetail: 'waiting_transfer', transactionStatus: 'action_required', transactionStatusDetail: 'waiting_transfer' })
          : snapshot(snapshotPayment)),
      cancelOrder: vi.fn(async () => operationSnapshot),
    }, snapshotPayment)

    const [first, second] = await Promise.all([
      runPaymentReconciliation(testDb, sharedProvider, now, context, only('inbox', 'operations', 'snapshots')),
      runPaymentReconciliation(testDb, sharedProvider, now, context, only('inbox', 'operations', 'snapshots')),
    ])

    expect(first.inboxProcessed + second.inboxProcessed).toBe(1)
    expect(first.operationsReleased + second.operationsReleased).toBe(1)
    expect(first.operationsProcessed + second.operationsProcessed).toBe(1)
    expect(first.snapshotsRefreshed + second.snapshotsRefreshed).toBe(1)
    expect((await testDb.select().from(paymentWebhookInbox).where(eq(paymentWebhookInbox.id, queuedInbox.id)))[0]?.attemptCount).toBe(1)
    expect((await testDb.select().from(paymentOperations).where(eq(paymentOperations.id, queuedOperation.id)))[0]?.attemptCount).toBe(1)
    expect(sharedProvider.cancelOrder).toHaveBeenCalledTimes(1)
  })

  it('failure in one stage does not prevent later stages', async () => {
    const broken = provider()
    await pendingPayment()
    broken.getOrder = vi.fn(async () => { throw new Error('provider down') })
    const summary = await runPaymentReconciliation(testDb, broken, new Date(), context, only('snapshots', 'expirations'))
    expect(summary.stageFailures).toBe(1)
    expect(summary.operationsProcessed).toBe(0)
  })
})

describe('webhook resource serialization and coalescing', () => {
  const approvedPatch = { orderStatus: 'processed', orderStatusDetail: 'accredited', transactionStatus: 'processed' } as const

  async function enqueueFor(resourceId: string, requestId: string, now: Date) {
    return enqueueWebhook(testDb, { topic: 'order', resourceId, requestId, signatureTimestamp: '1' }, now)
  }

  async function inboxByResource(resourceId: string) {
    return testDb.select().from(paymentWebhookInbox).where(eq(paymentWebhookInbox.resourceId, resourceId))
  }

  it('coalesces two receipts for one resource into a single provider lookup', async () => {
    const now = new Date()
    const payment = await pendingPayment()
    const resourceId = payment.providerOrderId!
    const r1 = await enqueueFor(resourceId, 'coalesce-1', now)
    const r2 = await enqueueFor(resourceId, 'coalesce-2', now)
    const getOrder = vi.fn(async () => snapshot(payment, approvedPatch))
    const fake = provider({ getOrder }, payment)

    expect(await processWebhookInboxItem(testDb, fake, allowBudget, r1.id, 'A', now)).toBe('CLAIMED')
    expect(await processWebhookInboxItem(testDb, fake, allowBudget, r2.id, 'B', now)).toBe('NOT_CLAIMED')

    expect(getOrder).toHaveBeenCalledTimes(1)
    const rows = await inboxByResource(resourceId)
    expect(rows.map((row) => row.status).sort()).toEqual(['PROCESSED', 'PROCESSED'])
    expect(rows.every((row) => row.attemptCount === 1)).toBe(true)
  })

  it('lets only one processor own provider work for a shared resource', async () => {
    const now = new Date()
    const payment = await pendingPayment()
    const resourceId = payment.providerOrderId!
    const r1 = await enqueueFor(resourceId, 'race-1', now)
    const r2 = await enqueueFor(resourceId, 'race-2', now)
    const getOrder = vi.fn(async () => snapshot(payment, approvedPatch))
    const fake = provider({ getOrder }, payment)

    const results = await Promise.all([
      processWebhookInboxItem(testDb, fake, allowBudget, r1.id, 'A', now),
      processWebhookInboxItem(testDb, fake, allowBudget, r2.id, 'B', now),
    ])

    expect(results.filter((r) => r === 'CLAIMED')).toHaveLength(1)
    expect(results.filter((r) => r === 'NOT_CLAIMED')).toHaveLength(1)
    expect(getOrder).toHaveBeenCalledTimes(1)
    const rows = await inboxByResource(resourceId)
    expect(rows.every((row) => row.status === 'PROCESSED')).toBe(true)
  })

  it('completes only the captured cohort and leaves a late receipt for a later refresh', async () => {
    const now = new Date()
    const payment = await pendingPayment()
    const resourceId = payment.providerOrderId!
    const r1 = await enqueueFor(resourceId, 'late-1', now)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const getOrder = vi.fn(async () => { await gate; return snapshot(payment, approvedPatch) })
    const fake = provider({ getOrder }, payment)

    const inFlight = processWebhookInboxItem(testDb, fake, allowBudget, r1.id, 'A', now)
    await vi.waitFor(() => expect(getOrder).toHaveBeenCalledTimes(1))
    const r2 = await enqueueFor(resourceId, 'late-2', now)
    release()
    expect(await inFlight).toBe('CLAIMED')

    const afterFirst = Object.fromEntries((await inboxByResource(resourceId)).map((row) => [row.requestId, row.status]))
    expect(afterFirst['late-1']).toBe('PROCESSED')
    expect(afterFirst['late-2']).toBe('PENDING')

    expect(await processWebhookInboxItem(testDb, fake, allowBudget, r2.id, 'B', now)).toBe('CLAIMED')
    expect(getOrder).toHaveBeenCalledTimes(2)
  })

  it('schedules the whole captured cohort together on a transient provider failure', async () => {
    const now = new Date()
    const payment = await pendingPayment()
    const resourceId = payment.providerOrderId!
    await enqueueFor(resourceId, 'retry-1', now)
    const r2 = await enqueueFor(resourceId, 'retry-2', now)
    const getOrder = vi.fn(async () => { throw new PaymentProviderError('PROVIDER_UNAVAILABLE') })
    const fake = provider({ getOrder }, payment)

    await expect(processWebhookInboxItem(testDb, fake, allowBudget, r2.id, 'A', now)).rejects.toBeInstanceOf(PaymentProviderError)

    expect(getOrder).toHaveBeenCalledTimes(1)
    const rows = await inboxByResource(resourceId)
    expect(rows.every((row) => row.status === 'PENDING' && row.attemptCount === 1 && row.leaseOwner === null && row.leasedUntil === null)).toBe(true)
    expect(rows.every((row) => row.nextAttemptAt !== null && row.nextAttemptAt.getTime() > now.getTime())).toBe(true)
  })

  it('uses the max cohort attempt so a duplicate cannot reset retry exhaustion', async () => {
    const now = new Date()
    const payment = await pendingPayment()
    const resourceId = payment.providerOrderId!
    const r1 = await enqueueFor(resourceId, 'exhaust-1', now)
    const r2 = await enqueueFor(resourceId, 'exhaust-2', now)
    await testDb.update(paymentWebhookInbox).set({ attemptCount: 7 }).where(eq(paymentWebhookInbox.id, r1.id))
    await testDb.update(paymentWebhookInbox).set({ attemptCount: 2 }).where(eq(paymentWebhookInbox.id, r2.id))
    const getOrder = vi.fn(async () => { throw new PaymentProviderError('PROVIDER_UNAVAILABLE') })
    const fake = provider({ getOrder }, payment)

    // Claim via the lower-attempt duplicate; the cohort still exhausts at eight.
    expect(await processWebhookInboxItem(testDb, fake, allowBudget, r2.id, 'B', now)).toBe('CLAIMED')
    const rows = await inboxByResource(resourceId)
    expect(rows.every((row) => row.status === 'REVIEW_REQUIRED' && row.attemptCount === 8 && row.failureClass === 'RETRY_EXHAUSTED')).toBe(true)
  })

  it('blocks a second claim until the active lease is recovered', async () => {
    const now = new Date()
    const payment = await pendingPayment()
    const resourceId = payment.providerOrderId!
    const active = await enqueueFor(resourceId, 'lease-active', now)
    const waiting = await enqueueFor(resourceId, 'lease-waiting', now)
    await testDb.update(paymentWebhookInbox).set({ status: 'PROCESSING', leaseOwner: 'holder', leasedUntil: new Date(now.getTime() + 5 * 60_000) }).where(eq(paymentWebhookInbox.id, active.id))
    const getOrder = vi.fn(async () => snapshot(payment, approvedPatch))
    const fake = provider({ getOrder }, payment)

    expect(await processWebhookInboxItem(testDb, fake, allowBudget, waiting.id, 'B', now)).toBe('NOT_CLAIMED')
    expect(getOrder).not.toHaveBeenCalled()

    await testDb.update(paymentWebhookInbox).set({ leasedUntil: new Date(now.getTime() - 1) }).where(eq(paymentWebhookInbox.id, active.id))
    await runPaymentReconciliation(testDb, provider({ getOrder }, payment), now, context, only('leases'))

    expect(await processWebhookInboxItem(testDb, fake, allowBudget, waiting.id, 'B', now)).toBe('CLAIMED')
    expect(getOrder).toHaveBeenCalledTimes(1)
    expect((await inboxByResource(resourceId)).every((row) => row.status === 'PROCESSED')).toBe(true)
  })
})

describe('webhook provider budget', () => {
  async function enqueueFor(resourceId: string, requestId: string, now: Date) {
    return enqueueWebhook(testDb, { topic: 'order', resourceId, requestId, signatureTimestamp: '1' }, now)
  }

  it('does not consume budget for a duplicate or lost claim', async () => {
    const now = new Date()
    const payment = await pendingPayment()
    const resourceId = payment.providerOrderId!
    const active = await enqueueFor(resourceId, 'budget-active', now)
    const waiting = await enqueueFor(resourceId, 'budget-waiting', now)
    // An active lease already owns the resource, so the second claim loses.
    await testDb.update(paymentWebhookInbox).set({ status: 'PROCESSING', leaseOwner: 'holder', leasedUntil: new Date(now.getTime() + 5 * 60_000) }).where(eq(paymentWebhookInbox.id, active.id))
    const consume = vi.fn(async () => ({ allowed: true, retryAfterSeconds: 0 }))

    expect(await processWebhookInboxItem(testDb, provider({}, payment), { consume }, waiting.id, 'B', now)).toBe('NOT_CLAIMED')
    expect(consume).not.toHaveBeenCalled()
  })

  it('consumes exactly one unit per claimed cohort before any provider call', async () => {
    const now = new Date()
    const payment = await pendingPayment()
    const resourceId = payment.providerOrderId!
    const r1 = await enqueueFor(resourceId, 'budget-one-1', now)
    await enqueueFor(resourceId, 'budget-one-2', now)
    const getAccountId = vi.fn(async () => 'account-test')
    const getOrder = vi.fn(async () => snapshot(payment, { orderStatus: 'processed', orderStatusDetail: 'accredited', transactionStatus: 'processed' }))
    let consumedBefore = 0
    const consume = vi.fn(async () => { consumedBefore = getAccountId.mock.calls.length + getOrder.mock.calls.length; return { allowed: true, retryAfterSeconds: 0 } })

    expect(await processWebhookInboxItem(testDb, provider({ getAccountId, getOrder }, payment), { consume }, r1.id, 'A', now)).toBe('CLAIMED')
    expect(consume).toHaveBeenCalledTimes(1)
    expect(consumedBefore).toBe(0) // charged before the first provider call
    expect(getOrder).toHaveBeenCalledTimes(1)
    expect((await testDb.select().from(paymentWebhookInbox).where(eq(paymentWebhookInbox.resourceId, resourceId))).every((row) => row.status === 'PROCESSED')).toBe(true)
  })

  it('defers a claimed cohort when budget is denied without touching provider or attempts', async () => {
    const now = new Date()
    const payment = await pendingPayment()
    const resourceId = payment.providerOrderId!
    const r1 = await enqueueFor(resourceId, 'deny-1', now)
    const r2 = await enqueueFor(resourceId, 'deny-2', now)
    await testDb.update(paymentWebhookInbox).set({ attemptCount: 3 }).where(eq(paymentWebhookInbox.id, r1.id))
    const getAccountId = vi.fn(async () => 'account-test')
    const getOrder = vi.fn()
    const fake = provider({ getAccountId, getOrder }, payment)
    const consume = vi.fn(async () => ({ allowed: false, retryAfterSeconds: 42 }))

    expect(await processWebhookInboxItem(testDb, fake, { consume }, r1.id, 'A', now)).toBe('BUDGET_DEFERRED')

    expect(getAccountId).not.toHaveBeenCalled()
    expect(getOrder).not.toHaveBeenCalled()
    const rows = await testDb.select().from(paymentWebhookInbox).where(eq(paymentWebhookInbox.resourceId, resourceId))
    expect(rows.every((row) => row.status === 'PENDING' && row.leaseOwner === null && row.leasedUntil === null)).toBe(true)
    // Attempt counts unchanged: this was not a provider attempt.
    expect(rows.find((row) => row.id === r1.id)!.attemptCount).toBe(3)
    expect(rows.find((row) => row.id === r2.id)!.attemptCount).toBe(0)
    // Rescheduled from the limiter retry delay.
    expect(rows.every((row) => row.nextAttemptAt!.getTime() === now.getTime() + 42_000)).toBe(true)
    expect((await testDb.select().from(payments).where(eq(payments.id, payment.id)))[0]).toMatchObject({ status: 'PENDING', reconciliationState: 'PENDING' })
  })

  it('reports a scheduled budget defer separately from stage failures', async () => {
    const now = new Date()
    const payment = await pendingPayment()
    await enqueueFor(payment.providerOrderId!, 'defer-count', now)
    const denyContext = { ...context, providerBudget: { consume: async () => ({ allowed: false, retryAfterSeconds: 5 }) } }
    const getOrder = vi.fn()
    const summary = await runPaymentReconciliation(testDb, provider({ getOrder }, payment), now, denyContext, only('inbox'))
    expect(summary.inboxDeferred).toBe(1)
    expect(summary.inboxProcessed).toBe(0)
    expect(summary.stageFailures).toBe(0)
    expect(getOrder).not.toHaveBeenCalled()
  })

  it('shares one global bucket of 60 units per minute and reopens the next minute', async () => {
    const budget = createProviderGetBudget(testDb, 'budget-secret')
    const minute = new Date('2026-07-19T12:00:00.000Z')
    for (let i = 0; i < 60; i++) {
      expect((await budget.consume(minute)).allowed).toBe(true)
    }
    const denied = await budget.consume(minute)
    expect(denied.allowed).toBe(false)
    expect(denied.retryAfterSeconds).toBeGreaterThan(0)
    // A fresh isolate over the same DB and subject sees the same exhausted bucket.
    const other = createProviderGetBudget(testDb, 'budget-secret')
    expect((await other.consume(minute)).allowed).toBe(false)
    // The following minute reopens.
    expect((await budget.consume(new Date(minute.getTime() + 60_000))).allowed).toBe(true)
  })

  it('binds the global budget to the fixed policy and opaque subject', async () => {
    const limiter = new PostgresRateLimiter(testDb, 'budget-secret')
    const minute = new Date('2026-07-19T13:00:00.000Z')
    // Draining the raw policy/subject exhausts the adapter: they are the same bucket.
    for (let i = 0; i < 60; i++) await limiter.consume(POLICIES.paymentWebhookProviderGetGlobalMinute, PROVIDER_BUDGET_SUBJECT, minute)
    const budget = createProviderGetBudget(testDb, 'budget-secret')
    expect((await budget.consume(minute)).allowed).toBe(false)
  })
})

describe('webhook lease recovery and crash safety', () => {
  const approvedPatch = { orderStatus: 'processed', orderStatusDetail: 'accredited', transactionStatus: 'processed' } as const

  async function enqueueFor(resourceId: string, requestId: string, now: Date) {
    return enqueueWebhook(testDb, { topic: 'order', resourceId, requestId, signatureTimestamp: '1' }, now)
  }

  it('persists the advanced attempt before the first provider call', async () => {
    const now = new Date()
    const payment = await pendingPayment()
    const resourceId = payment.providerOrderId!
    const r1 = await enqueueFor(resourceId, 'stamp-1', now)
    await enqueueFor(resourceId, 'stamp-2', now)
    let attemptWhenProviderCalled = -1
    const getAccountId = vi.fn(async () => {
      const [row] = await testDb.select().from(paymentWebhookInbox).where(eq(paymentWebhookInbox.id, r1.id))
      attemptWhenProviderCalled = row!.attemptCount
      return 'account-test'
    })
    const getOrder = vi.fn(async () => snapshot(payment, approvedPatch))

    await processWebhookInboxItem(testDb, provider({ getAccountId, getOrder }, payment), allowBudget, r1.id, 'A', now)

    expect(attemptWhenProviderCalled).toBe(1)
    const rows = await testDb.select().from(paymentWebhookInbox).where(eq(paymentWebhookInbox.resourceId, resourceId))
    expect(rows.every((row) => row.attemptCount === 1)).toBe(true)
  })

  it('does not lose the attempt increment when a crash interrupts an in-flight refresh', async () => {
    const now = new Date()
    const payment = await pendingPayment()
    const r1 = await enqueueFor(payment.providerOrderId!, 'crash-1', now)
    // Crash mid-refresh: attempt already stamped, lease expired, still PROCESSING.
    await testDb.update(paymentWebhookInbox).set({ status: 'PROCESSING', attemptCount: 3, leaseOwner: 'dead-worker', leasedUntil: new Date(now.getTime() - 1) }).where(eq(paymentWebhookInbox.id, r1.id))

    await runPaymentReconciliation(testDb, provider({}, payment), now, context, only('leases'))
    const recovered = (await testDb.select().from(paymentWebhookInbox).where(eq(paymentWebhookInbox.id, r1.id)))[0]!
    expect(recovered.status).toBe('PENDING')
    expect(recovered.attemptCount).toBe(3) // preserved, not reset

    const getOrder = vi.fn(async () => { throw new PaymentProviderError('PROVIDER_UNAVAILABLE') })
    await expect(processWebhookInboxItem(testDb, provider({ getOrder }, payment), allowBudget, r1.id, 'B', now)).rejects.toBeInstanceOf(PaymentProviderError)
    // The interrupted attempt advanced durably: the next real attempt is 4, not a replay of 3.
    expect((await testDb.select().from(paymentWebhookInbox).where(eq(paymentWebhookInbox.id, r1.id)))[0]!.attemptCount).toBe(4)
  })

  it('recovers a PROCESSING row with a missing lease so its resource is processable again', async () => {
    const now = new Date()
    const payment = await pendingPayment()
    const r1 = await enqueueFor(payment.providerOrderId!, 'no-lease-1', now)
    // A PROCESSING row with a null lease would otherwise block the resource forever
    // through the partial unique index.
    await testDb.update(paymentWebhookInbox).set({ status: 'PROCESSING', leaseOwner: null, leasedUntil: null }).where(eq(paymentWebhookInbox.id, r1.id))

    const summary = await runPaymentReconciliation(testDb, provider({}, payment), now, context, only('leases'))
    expect(summary.leasesRecovered).toBeGreaterThanOrEqual(1)
    expect((await testDb.select().from(paymentWebhookInbox).where(eq(paymentWebhookInbox.id, r1.id)))[0]!.status).toBe('PENDING')

    const getOrder = vi.fn(async () => snapshot(payment, approvedPatch))
    expect(await processWebhookInboxItem(testDb, provider({ getOrder }, payment), allowBudget, r1.id, 'B', now)).toBe('CLAIMED')
    expect(getOrder).toHaveBeenCalledTimes(1)
  })
})
