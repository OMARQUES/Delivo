import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  fulfillmentIncidents, fulfillmentTaskItems, fulfillmentTasks, incidentItemClaims,
  incidentRefundRemedies, incidentRemedies, ledgerEntries, orderItems, orders,
  paymentOperations, payments,
} from '../src/db/schema'
import {
  customerContestTaskClaim, openTaskItemClaim, storeDecideTaskClaim,
} from '../src/services/fulfillment-item-claim.service'
import type { FulfillmentTaskStatus } from '@delivery/shared'
import { claimDueOperations } from '../src/payments/operation-queue.service'
import { processPaymentOperation } from '../src/payments/operation.service'
import type { PaymentProvider, ProviderOrderSnapshot } from '../src/payments/provider'
import { PaymentProviderError } from '../src/payments/provider'
import { settleIncidentsForChangedTask } from '../src/services/incident-settlement.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let orderId: string
let paymentId: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'DELIVERED',
    addressText: 'Rua Cliente', addressLat: -23.4, addressLng: -46.5, idempotencyKey: crypto.randomUUID(),
  }).returning()
  orderId = order!.id
  const [payment] = await testDb.insert(payments).values({
    orderId,
    status: 'APPROVED',
    method: 'PIX',
    expectedAmountCents: 2500,
    expectedApplicationId: 'app-test',
    expectedAccountId: 'account-test',
    expectedLiveMode: false,
    createIdempotencyKey: crypto.randomUUID(),
    providerOrderId: `provider-${crypto.randomUUID()}`,
    providerTransactionId: `transaction-${crypto.randomUUID()}`,
    providerStatus: 'processed',
    reconciliationState: 'HEALTHY',
    refundedAmountCents: 0,
  }).returning()
  paymentId = payment!.id
})

/** A DELIVERED task with `n` manifest lines and an open claim window. */
async function deliveredTask(windowOpen = true) {
  const [item] = await testDb.insert(orderItems).values({ orderId, nameSnapshot: 'X-Burger', quantity: 2, unitPriceCents: 1000, totalCents: 2000 }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'DELIVERED', closedAt: new Date(),
    claimWindowUntil: new Date(Date.now() + (windowOpen ? 3_600_000 : -1_000)),
  }).returning()
  const [line] = await testDb.insert(fulfillmentTaskItems).values({ taskId: task!.id, orderItemId: item!.id, quantity: 2, nameSnapshot: 'X-Burger', unitValueCents: 1000 }).returning()
  return { taskId: task!.id, orderItemId: item!.id, taskItemId: line!.id }
}

async function siblingTask(status: FulfillmentTaskStatus, orderItemId: string) {
  const [task] = await testDb.insert(fulfillmentTasks).values({ orderId, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status }).returning()
  await testDb.insert(fulfillmentTaskItems).values({ taskId: task!.id, orderItemId, quantity: 1, nameSnapshot: 'X-Burger', unitValueCents: 1000 })
}

function refundSnapshot(refundedAmountCents: number): ProviderOrderSnapshot {
  return {
    providerOrderId: 'provider-placeholder',
    providerTransactionId: 'transaction-placeholder',
    orderStatus: 'processed',
    orderStatusDetail: 'partially_refunded',
    transactionStatus: 'partially_refunded',
    transactionStatusDetail: 'partially_refunded',
    externalReference: orderId,
    totalAmountCents: 2500,
    refundedAmountCents,
    countryCode: 'BR',
    currency: 'BRL',
    processingMode: 'automatic',
    method: 'PIX',
    paymentMethodId: 'pix',
    applicationId: 'app-test',
    accountId: 'account-test',
    liveMode: false,
    transactionCount: 1,
    pix: null,
    updatedAt: new Date(),
  }
}

function refundProvider(overrides: Partial<PaymentProvider> = {}): PaymentProvider {
  const snapshot = refundSnapshot(2000)
  return {
    createOrder: vi.fn(),
    getOrder: vi.fn(async () => snapshot),
    searchOrders: vi.fn(async () => []),
    cancelOrder: vi.fn(async () => snapshot),
    refundOrder: vi.fn(async () => snapshot),
    refundPartial: vi.fn(async () => snapshot),
    getAccountId: vi.fn(async () => 'account-test'),
    ...overrides,
  } as PaymentProvider
}

describe('openTaskItemClaim', () => {
  it('opens a customer-visible claim with valued components and holds Store proceeds', async () => {
    const { taskId, taskItemId } = await deliveredTask()
    const { incidentId } = await openTaskItemClaim(testDb, {
      taskId, customerUserId: customerId, type: 'ITEM_WRONG', preference: 'REFUND',
      components: [{ fulfillmentTaskItemId: taskItemId, quantity: 2 }], requestKey: crypto.randomUUID(), now: new Date(),
    })
    const [inc] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(inc).toMatchObject({ family: 'ITEM_CLAIM', visibility: 'CUSTOMER', holdsStoreProceeds: true })
    const [claim] = await testDb.select().from(incidentItemClaims).where(eq(incidentItemClaims.incidentId, incidentId))
    expect(claim).toMatchObject({ type: 'ITEM_WRONG', taskId })
  })

  it('rejects a claim after the window closed', async () => {
    const { taskId, taskItemId } = await deliveredTask(false)
    await expect(openTaskItemClaim(testDb, {
      taskId, customerUserId: customerId, type: 'ITEM_WRONG', preference: 'REFUND',
      components: [{ fulfillmentTaskItemId: taskItemId, quantity: 1 }], requestKey: crypto.randomUUID(), now: new Date(),
    })).rejects.toMatchObject({ code: 'INCIDENT_WINDOW_CLOSED' })
  })

  it('blocks ITEM_MISSING while the item is still carried by another active task', async () => {
    const { taskId, orderItemId, taskItemId } = await deliveredTask()
    await siblingTask('ACTIVE', orderItemId)
    await expect(openTaskItemClaim(testDb, {
      taskId, customerUserId: customerId, type: 'ITEM_MISSING', preference: 'REFUND',
      components: [{ fulfillmentTaskItemId: taskItemId, quantity: 1 }], requestKey: crypto.randomUUID(), now: new Date(),
    })).rejects.toMatchObject({ code: 'COMPONENT_STILL_IN_TRANSIT' })
  })

  it('allows a claim for other items even while something is in transit', async () => {
    const { taskId, orderItemId, taskItemId } = await deliveredTask()
    await siblingTask('ACTIVE', orderItemId)
    // ITEM_WRONG on the received item is fine (only ITEM_MISSING is blocked by in-transit).
    await expect(openTaskItemClaim(testDb, {
      taskId, customerUserId: customerId, type: 'ITEM_WRONG', preference: 'REFUND',
      components: [{ fulfillmentTaskItemId: taskItemId, quantity: 1 }], requestKey: crypto.randomUUID(), now: new Date(),
    })).resolves.toBeTruthy()
  })
})

describe('storeDecideTaskClaim', () => {
  async function openClaim() {
    const { taskId, taskItemId } = await deliveredTask()
    const { incidentId } = await openTaskItemClaim(testDb, {
      taskId, customerUserId: customerId, type: 'ITEM_WRONG', preference: 'REFUND',
      components: [{ fulfillmentTaskItemId: taskItemId, quantity: 2 }], requestKey: crypto.randomUUID(), now: new Date(),
    })
    return incidentId
  }

  it('REFUND_EXACT schedules the exact provider refund and keeps the claim open until success', async () => {
    const incidentId = await openClaim()
    const { refundCents } = await storeDecideTaskClaim(testDb, { incidentId, storeId, decision: 'REFUND_EXACT', now: new Date() })
    expect(refundCents).toBe(2000)
    const refunds = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, orderId))
    expect(refunds).toHaveLength(0)
    const [inc] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(inc).toMatchObject({ state: 'FINANCIAL_PROCESSING', outcome: null, closedAt: null })
    const [remedy] = await testDb.select().from(incidentRefundRemedies)
      .where(eq(incidentRefundRemedies.incidentId, incidentId))
    expect(remedy).toMatchObject({ paymentId, amountCents: 2000, status: 'PENDING' })
    const [operation] = await testDb.select().from(paymentOperations)
      .where(eq(paymentOperations.id, remedy!.paymentOperationId))
    expect(operation).toMatchObject({
      paymentId,
      type: 'REFUND_PARTIAL',
      amountCents: 2000,
      status: 'PENDING',
    })
  })

  it('rejects automatic refund when the approved online payment is not reconciled', async () => {
    await testDb.update(payments).set({ reconciliationState: 'REVIEW_REQUIRED' })
      .where(eq(payments.id, paymentId))
    const incidentId = await openClaim()
    await expect(storeDecideTaskClaim(testDb, {
      incidentId, storeId, decision: 'REFUND_EXACT', now: new Date(),
    })).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' })
    expect(await testDb.select().from(paymentOperations)).toHaveLength(0)
    expect(await testDb.select().from(incidentRefundRemedies)).toHaveLength(0)
  })

  it.each(['CASH', 'CARD_MACHINE'] as const)(
    'does not offer an automatic provider refund for %s',
    async (paymentMethod) => {
      await testDb.update(orders).set({ paymentMethod }).where(eq(orders.id, orderId))
      const incidentId = await openClaim()
      await expect(storeDecideTaskClaim(testDb, {
        incidentId,
        storeId,
        decision: 'REFUND_EXACT',
        now: new Date(),
      })).rejects.toMatchObject({ code: 'REFUND_NOT_AVAILABLE_FOR_TENDER' })
      expect(await testDb.select().from(paymentOperations)).toHaveLength(0)
      expect(await testDb.select().from(incidentRefundRemedies)).toHaveLength(0)
    },
  )

  it('closes and debits the Store exactly once only after the provider refund succeeds', async () => {
    const incidentId = await openClaim()
    await storeDecideTaskClaim(testDb, {
      incidentId,
      storeId,
      decision: 'REFUND_EXACT',
      now: new Date(),
    })
    const now = new Date()
    const [operationId] = await claimDueOperations(testDb, now, 1, 'refund-worker')
    const [payment] = await testDb.select().from(payments).where(eq(payments.id, paymentId))
    const successful = refundSnapshot(2000)
    successful.providerOrderId = payment!.providerOrderId!
    successful.providerTransactionId = payment!.providerTransactionId!
    await processPaymentOperation(testDb, refundProvider({
      refundPartial: vi.fn(async () => successful),
    }), operationId!, 'refund-worker', now)

    const [remedy] = await testDb.select().from(incidentRefundRemedies)
      .where(eq(incidentRefundRemedies.incidentId, incidentId))
    expect(remedy).toMatchObject({ status: 'SUCCEEDED', amountCents: 2000 })
    const [incident] = await testDb.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, incidentId))
    expect(incident).toMatchObject({ outcome: 'REFUND_ISSUED', state: 'RESOLVED' })
    const refunds = (await testDb.select().from(ledgerEntries))
      .filter((entry) => entry.type === 'STORE_ITEM_REFUND_DEBIT')
    expect(refunds).toHaveLength(1)
    expect(refunds[0]!.amountCents).toBe(-2000)

    await processPaymentOperation(
      testDb,
      refundProvider(),
      operationId!,
      'refund-worker',
      new Date(now.getTime() + 1000),
    )
    expect((await testDb.select().from(ledgerEntries))
      .filter((entry) => entry.type === 'STORE_ITEM_REFUND_DEBIT')).toHaveLength(1)
  })

  it('moves provider refund failures to ADMIN without claiming a refund happened', async () => {
    const incidentId = await openClaim()
    await storeDecideTaskClaim(testDb, {
      incidentId,
      storeId,
      decision: 'REFUND_EXACT',
      now: new Date(),
    })
    const now = new Date()
    const [operationId] = await claimDueOperations(testDb, now, 1, 'refund-worker')
    await processPaymentOperation(testDb, refundProvider({
      refundPartial: vi.fn(async () => {
        throw new PaymentProviderError('PROVIDER_RESPONSE_INVALID', 400)
      }),
    }), operationId!, 'refund-worker', now)
    const [remedy] = await testDb.select().from(incidentRefundRemedies)
      .where(eq(incidentRefundRemedies.incidentId, incidentId))
    expect(remedy).toMatchObject({ status: 'REVIEW_REQUIRED' })
    const [incident] = await testDb.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, incidentId))
    expect(incident).toMatchObject({ state: 'AWAITING_ADMIN', outcome: null, closedAt: null })
    expect(await testDb.select().from(ledgerEntries)).toHaveLength(0)
  })

  it('START_CORRECTION creates a normal remedy task and keeps the claim open', async () => {
    const incidentId = await openClaim()
    const { remedyTaskId } = await storeDecideTaskClaim(testDb, { incidentId, storeId, decision: 'START_CORRECTION', now: new Date() })
    expect(remedyTaskId).toBeTruthy()
    const [remedy] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, remedyTaskId!))
    expect(remedy).toMatchObject({ origin: 'REMEDY', status: 'READY' })
    const [inc] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(inc!.closedAt).toBeNull()
  })

  it('closes a correction only after its normal remedy task is delivered', async () => {
    const incidentId = await openClaim()
    const { remedyTaskId } = await storeDecideTaskClaim(testDb, {
      incidentId,
      storeId,
      decision: 'START_CORRECTION',
      now: new Date(),
    })
    await testDb.update(fulfillmentTasks).set({
      status: 'DELIVERED',
      closedAt: new Date(),
    }).where(eq(fulfillmentTasks.id, remedyTaskId!))
    await testDb.transaction((tx) => settleIncidentsForChangedTask(tx, remedyTaskId!, new Date()))
    const [incident] = await testDb.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, incidentId))
    expect(incident).toMatchObject({ state: 'RESOLVED', outcome: 'REDELIVERED' })
    expect(await testDb.select().from(incidentRemedies)
      .where(eq(incidentRemedies.incidentId, incidentId))).toHaveLength(1)
  })

  it('keeps a claim open when its correction task fails', async () => {
    const incidentId = await openClaim()
    const { remedyTaskId } = await storeDecideTaskClaim(testDb, {
      incidentId,
      storeId,
      decision: 'START_CORRECTION',
      now: new Date(),
    })
    await testDb.update(fulfillmentTasks).set({
      status: 'FAILED',
      closedAt: new Date(),
    }).where(eq(fulfillmentTasks.id, remedyTaskId!))
    await testDb.transaction((tx) => settleIncidentsForChangedTask(tx, remedyTaskId!, new Date()))
    const [incident] = await testDb.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, incidentId))
    expect(incident).toMatchObject({
      state: 'IN_CORRECTION',
      outcome: null,
      closedAt: null,
      holdsStoreProceeds: true,
    })
  })
})

describe('customerContestTaskClaim', () => {
  it('rejects a contest before a decision, accepts it after and cancels a collectible remedy', async () => {
    const { taskId, taskItemId } = await deliveredTask()
    const { incidentId } = await openTaskItemClaim(testDb, {
      taskId, customerUserId: customerId, type: 'ITEM_WRONG', preference: 'REDELIVERY',
      components: [{ fulfillmentTaskItemId: taskItemId, quantity: 2 }], requestKey: crypto.randomUUID(), now: new Date(),
    })
    await expect(customerContestTaskClaim(testDb, { incidentId, customerUserId: customerId, now: new Date() })).rejects.toThrow()
    const { remedyTaskId } = await storeDecideTaskClaim(testDb, { incidentId, storeId, decision: 'START_CORRECTION', now: new Date() })
    await customerContestTaskClaim(testDb, { incidentId, customerUserId: customerId, now: new Date() })
    const [claim] = await testDb.select().from(incidentItemClaims).where(eq(incidentItemClaims.incidentId, incidentId))
    expect(claim!.disputedAt).not.toBeNull()
    const [remedy] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, remedyTaskId!))
    expect(remedy!.status).toBe('CANCELLED')
  })
})
