import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks,
  deliveryAssignments,
  deliveryJobs,
  deliveryJobTasks,
  fulfillmentTasks,
  ledgerEntries,
  orderConversations,
  orders,
  returnObligations,
} from '../src/db/schema'
import {
  confirmReturn,
  driverDeclareReturn,
  waiveReturn,
} from '../src/services/return-obligation.service'
import { openTaskReturn } from '../src/services/fulfillment-generation.service'
import type { DriverAssignmentMode, ReturnReason } from '@delivery/shared'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let driverId: string
let ownerId: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  ownerId = store.ownerUserId
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

async function setup(mode: DriverAssignmentMode, payCents: number) {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'FULFILLING', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'ACTIVE',
  }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE' }).returning()
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  const [assignment] = await testDb.insert(deliveryAssignments).values({
    jobId: job!.id,
    driverUserId: driverId,
    status: 'ACTIVE',
    assignmentMode: mode,
    pickupConfirmationModeSnapshot: 'NONE',
  }).returning()
  await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId: task!.id, payCents })
  const conversations = await testDb.insert(orderConversations).values([
    {
      orderId: order!.id,
      taskId: task!.id,
      assignmentId: assignment!.id,
      kind: 'CUSTOMER_DRIVER',
      driverUserId: driverId,
      driverAccess: 'ACTIVE',
    },
    {
      orderId: order!.id,
      taskId: task!.id,
      assignmentId: assignment!.id,
      kind: 'STORE_DRIVER',
      driverUserId: driverId,
      driverAccess: 'ACTIVE',
    },
  ]).returning({ id: orderConversations.id })
  return {
    taskId: task!.id,
    assignmentId: assignment!.id,
    conversationIds: conversations.map((row) => row.id),
  }
}

async function open(
  reason: ReturnReason,
  mode: DriverAssignmentMode = 'GENERAL_POOL',
  payCents = 500,
  damageWaiverAllowed = false,
) {
  const generation = await setup(mode, payCents)
  const id = await openTaskReturn(testDb, {
    ...generation,
    reason,
    damageWaiverAllowed,
    now: new Date(),
  })
  return { ...generation, id }
}

describe('openTaskReturn', () => {
  it('freezes a standard pool compensation and its post-return state', async () => {
    const { id, taskId, assignmentId } = await open('CUSTOMER_UNAVAILABLE')
    const [obligation] = await testDb.select().from(returnObligations).where(eq(returnObligations.id, id))
    expect(obligation).toMatchObject({
      status: 'OPEN',
      taskId,
      assignmentId,
      driverUserId: driverId,
      reason: 'CUSTOMER_UNAVAILABLE',
      postReturnTaskStatus: 'FAILED',
      compensationPolicy: 'STANDARD',
      compensationMode: 'GENERAL_POOL',
      basePayCents: 500,
      damageWaiverAllowed: false,
    })
    expect(obligation!.bonusCents).toBe(Math.round((500 * obligation!.bonusPercent) / 100))
    expect(obligation!.totalPayCents).toBe(obligation!.basePayCents + obligation!.bonusCents)
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
    expect(task!.status).toBe('AWAITING_RETURN')
  })

  it('revokes write capability for the exact assignment channels when custody returns', async () => {
    const { conversationIds } = await open('CUSTOMER_UNAVAILABLE')
    const conversations = await testDb.select().from(orderConversations)
    expect(conversations.filter((row) => conversationIds.includes(row.id)).map((row) => ({
      access: row.driverAccess,
      terminal: row.terminalAt != null,
    }))).toEqual([
      { access: 'TERMINAL_RETAINED', terminal: true },
      { access: 'TERMINAL_RETAINED', terminal: true },
    ])
  })

  it('freezes shift pay without a return bonus', async () => {
    const { id } = await open('ORDER_CANCELLED', 'SHIFT', 250)
    const [obligation] = await testDb.select().from(returnObligations).where(eq(returnObligations.id, id))
    expect(obligation).toMatchObject({
      postReturnTaskStatus: 'CANCELLED',
      compensationPolicy: 'STANDARD',
      compensationMode: 'SHIFT',
      basePayCents: 250,
      bonusPercent: 0,
      bonusCents: 0,
      totalPayCents: 250,
    })
  })

  it('replays the exact intent and rejects a changed intent', async () => {
    const { id, taskId, assignmentId } = await open('CUSTOMER_UNAVAILABLE')
    await expect(openTaskReturn(testDb, {
      taskId, assignmentId, reason: 'CUSTOMER_UNAVAILABLE', now: new Date(),
    })).resolves.toBe(id)
    await expect(openTaskReturn(testDb, {
      taskId, assignmentId, reason: 'WRONG_ADDRESS', now: new Date(),
    })).rejects.toMatchObject({ status: 409 })
  })

  it('freezes an interrupted return at zero', async () => {
    const interrupted = await open('DRIVER_INTERRUPTED')
    const [first] = await testDb.select().from(returnObligations).where(eq(returnObligations.id, interrupted.id))
    expect(first).toMatchObject({
      compensationPolicy: 'ZERO',
      postReturnTaskStatus: 'READY',
      totalPayCents: 0,
    })
  })
})

describe('return lifecycle', () => {
  it('Driver declares; Store confirmation settles once and applies the frozen state', async () => {
    const { id, taskId } = await open('CUSTOMER_UNAVAILABLE')
    await driverDeclareReturn(testDb, driverId, id, new Date())
    await confirmReturn(testDb, storeId, id, ownerId, new Date())
    const [obligation] = await testDb.select().from(returnObligations).where(eq(returnObligations.id, id))
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
    expect(obligation).toMatchObject({ status: 'CONFIRMED' })
    expect(obligation!.closedAt).not.toBeNull()
    expect(task).toMatchObject({ status: 'FAILED' })
    expect(task!.closedAt).not.toBeNull()
    const entries = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.returnObligationId, id))
    expect(entries).toHaveLength(4)
    expect(entries.reduce((sum, entry) => sum + entry.amountCents, 0)).toBe(0)
    await expect(confirmReturn(testDb, storeId, id, ownerId, new Date())).rejects.toMatchObject({ status: 409 })
  })

  it('an interrupted return reopens the same task only after Store confirmation', async () => {
    const { id, taskId } = await open('DRIVER_INTERRUPTED')
    await confirmReturn(testDb, storeId, id, ownerId, new Date())
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
    expect(task).toMatchObject({ status: 'READY', closedAt: null })
    expect(await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.returnObligationId, id))).toHaveLength(0)
  })

  it('allows physical waiver only for a zero-pay damage obligation', async () => {
    const damaged = await open('CARGO_DAMAGED', 'GENERAL_POOL', 500, true)
    await waiveReturn(testDb, storeId, damaged.id, ownerId, new Date())
    const [waived] = await testDb.select().from(returnObligations).where(eq(returnObligations.id, damaged.id))
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, damaged.taskId))
    expect(waived).toMatchObject({ status: 'WAIVED', totalPayCents: 0 })
    expect(task).toMatchObject({ status: 'AWAITING_RESOLUTION', closedAt: null })
  })

  it('rejects waiver for a standard return and cross-Store confirmation', async () => {
    const { id } = await open('CUSTOMER_UNAVAILABLE')
    await expect(waiveReturn(testDb, storeId, id, ownerId, new Date())).rejects.toMatchObject({ status: 409 })
    await expect(confirmReturn(testDb, crypto.randomUUID(), id, ownerId, new Date())).rejects.toMatchObject({ status: 404 })
  })
})
