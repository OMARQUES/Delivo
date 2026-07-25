import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  fulfillmentIncidents, fulfillmentTaskItems, fulfillmentTasks, incidentItemClaims, ledgerEntries, orderItems, orders,
} from '../src/db/schema'
import {
  customerContestTaskClaim, openTaskItemClaim, storeDecideTaskClaim,
} from '../src/services/fulfillment-item-claim.service'
import type { FulfillmentTaskStatus } from '@delivery/shared'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let orderId: string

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

  it('REFUND_EXACT issues the exact Store-funded refund and closes the claim', async () => {
    const incidentId = await openClaim()
    const { refundCents } = await storeDecideTaskClaim(testDb, { incidentId, storeId, decision: 'REFUND_EXACT', now: new Date() })
    expect(refundCents).toBe(2000)
    const refunds = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, orderId))
    expect(refunds.some((r) => r.type === 'STORE_ITEM_REFUND_DEBIT' && r.amountCents === -2000)).toBe(true)
    const [inc] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(inc!.outcome).toBe('REFUND_ISSUED')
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
