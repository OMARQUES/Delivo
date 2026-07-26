import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  custodyHandoffs, deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs,
  fulfillmentTasks, ledgerEntries, orders, users,
} from '../src/db/schema'
import { completeCustomerReceipt, confirmCustomerReceiptSelf } from '../src/services/custody-handoff.service'
import { deriveCustomerHandoffCode } from '../src/security/handoff-crypto'

const SECRET = new Uint8Array(32).fill(7)

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let driverId: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

async function makeOrder(fulfillment: 'DELIVERY' | 'PICKUP' = 'DELIVERY') {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment, paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: fulfillment === 'DELIVERY' ? 500 : null, totalCents: 2500,
    status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  return order!
}

async function customerCode(orderId: string) {
  const [c] = await testDb.select({ mode: users.handoffCodeMode, version: users.handoffCodeVersion }).from(users).where(eq(users.id, customerId))
  return deriveCustomerHandoffCode(SECRET, { customerId, orderId, mode: c!.mode, version: c!.version })
}

/** A delivery task ACTIVE inside a job with an ACTIVE assignment for `driverId`. */
async function activeDriverTask(orderId: string) {
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'ACTIVE',
  }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE' }).returning()
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  const [assignment] = await testDb.insert(deliveryAssignments).values({
    jobId: job!.id,
    driverUserId: driverId,
    status: 'ACTIVE',
    assignmentMode: 'GENERAL_POOL',
    pickupConfirmationModeSnapshot: 'CLICK',
  }).returning()
  await testDb.insert(deliveryAssignmentTasks).values({
    assignmentId: assignment!.id,
    taskId: task!.id,
    payCents: 500,
  })
  return task!.id
}

describe('completeCustomerReceipt — DRIVER_TO_CUSTOMER', () => {
  it('settles custody to the customer on the correct code', async () => {
    const order = await makeOrder()
    const taskId = await activeDriverTask(order.id)
    const code = await customerCode(order.id)
    const out = await completeCustomerReceipt(testDb, { policy: 'DRIVER_TO_CUSTOMER', taskId, driverUserId: driverId, submittedCode: code, secret: SECRET, now: new Date() })
    expect(out.result).toBe('COMPLETED')
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
    expect(task!.status).toBe('DELIVERED')
    // The post-delivery claim window is snapshotted on the task at settlement.
    expect(task!.claimWindowUntil).not.toBeNull()
    const [custody] = await testDb.select().from(custodyHandoffs).where(eq(custodyHandoffs.taskId, taskId))
    expect(custody).toMatchObject({ policy: 'DRIVER_TO_CUSTOMER', toUserId: customerId, fromUserId: driverId })
  })

  it('a wrong code commits an attempt and unlocks per-task self-confirm once', async () => {
    const order = await makeOrder()
    const taskId = await activeDriverTask(order.id)
    const out = await completeCustomerReceipt(testDb, { policy: 'DRIVER_TO_CUSTOMER', taskId, driverUserId: driverId, submittedCode: '000000', secret: SECRET, now: new Date() })
    expect(out.result).toBe('INVALID_OR_LOCKED')
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
    expect(task!.status).toBe('ACTIVE')
    expect(task!.customerConfirmAvailableAt).not.toBeNull()
    expect(task!.customerConfirmReason).toBe('WRONG_CODE')
  })

  it('locks the task code after five wrong attempts; a correct code is then rejected', async () => {
    const order = await makeOrder()
    const taskId = await activeDriverTask(order.id)
    const now = new Date()
    for (let i = 0; i < 5; i++) {
      await completeCustomerReceipt(testDb, { policy: 'DRIVER_TO_CUSTOMER', taskId, driverUserId: driverId, submittedCode: '000000', secret: SECRET, now })
    }
    const code = await customerCode(order.id)
    const out = await completeCustomerReceipt(testDb, { policy: 'DRIVER_TO_CUSTOMER', taskId, driverUserId: driverId, submittedCode: code, secret: SECRET, now })
    expect(out.result).toBe('INVALID_OR_LOCKED')
  })

  it('rejects a stale generation (driver is not the active assignment driver)', async () => {
    const order = await makeOrder()
    const taskId = await activeDriverTask(order.id)
    const other = (await createVerifiedTestUser({ name: 'Outro', email: `o-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
    const code = await customerCode(order.id)
    await expect(completeCustomerReceipt(testDb, { policy: 'DRIVER_TO_CUSTOMER', taskId, driverUserId: other, submittedCode: code, secret: SECRET, now: new Date() })).rejects.toThrow()
  })

  it('returns ALREADY_TERMINAL for a delivered task', async () => {
    const order = await makeOrder()
    const taskId = await activeDriverTask(order.id)
    const code = await customerCode(order.id)
    await completeCustomerReceipt(testDb, { policy: 'DRIVER_TO_CUSTOMER', taskId, driverUserId: driverId, submittedCode: code, secret: SECRET, now: new Date() })
    const out = await completeCustomerReceipt(testDb, { policy: 'DRIVER_TO_CUSTOMER', taskId, driverUserId: driverId, submittedCode: code, secret: SECRET, now: new Date() })
    expect(out.result).toBe('ALREADY_TERMINAL')
  })

  it('isolates attempts per task: a wrong code on one task does not lock a sibling', async () => {
    const order = await makeOrder()
    const taskA = await activeDriverTask(order.id)
    const taskB = await activeDriverTask(order.id)
    const now = new Date()
    for (let i = 0; i < 5; i++) {
      await completeCustomerReceipt(testDb, { policy: 'DRIVER_TO_CUSTOMER', taskId: taskA, driverUserId: driverId, submittedCode: '000000', secret: SECRET, now })
    }
    const code = await customerCode(order.id)
    const out = await completeCustomerReceipt(testDb, { policy: 'DRIVER_TO_CUSTOMER', taskId: taskB, driverUserId: driverId, submittedCode: code, secret: SECRET, now })
    expect(out.result).toBe('COMPLETED')
  })

  it('serializes concurrent final deliveries in one multi-task generation', async () => {
    const order = await makeOrder()
    const tasks = await testDb.insert(fulfillmentTasks).values([0, 1].map(() => ({
      orderId: order.id,
      storeId,
      customerId,
      fulfillment: 'DELIVERY' as const,
      origin: 'ORIGINAL' as const,
      status: 'ACTIVE' as const,
    }))).returning()
    const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE' }).returning()
    await testDb.insert(deliveryJobTasks).values(tasks.map((task, routeSequence) => ({
      jobId: job!.id,
      taskId: task.id,
      routeSequence,
    })))
    const [assignment] = await testDb.insert(deliveryAssignments).values({
      jobId: job!.id,
      driverUserId: driverId,
      status: 'ACTIVE',
      assignmentMode: 'GENERAL_POOL',
      pickupConfirmationModeSnapshot: 'CLICK',
    }).returning()
    await testDb.insert(deliveryAssignmentTasks).values(tasks.map((task) => ({
      assignmentId: assignment!.id,
      taskId: task.id,
      payCents: 250,
    })))
    const code = await customerCode(order.id)

    const outcomes = await Promise.all(tasks.map((task) => completeCustomerReceipt(testDb, {
      policy: 'DRIVER_TO_CUSTOMER',
      taskId: task.id,
      driverUserId: driverId,
      submittedCode: code,
      secret: SECRET,
      now: new Date(),
    })))

    expect(outcomes.map((outcome) => outcome.result)).toEqual(['COMPLETED', 'COMPLETED'])
    const [closedJob] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, job!.id))
    const [closedAssignment] = await testDb.select().from(deliveryAssignments)
      .where(eq(deliveryAssignments.id, assignment!.id))
    expect(closedJob!.status).toBe('COMPLETED')
    expect(closedAssignment!.status).toBe('COMPLETED')
    const credits = await testDb.select().from(ledgerEntries)
    expect(credits.filter((entry) => entry.type === 'DRIVER_DELIVERY_CREDIT')).toHaveLength(2)
  })
})

describe('confirmCustomerReceiptSelf', () => {
  it('lets the owner customer self-confirm once the fallback is unlocked', async () => {
    const order = await makeOrder()
    const taskId = await activeDriverTask(order.id)
    await completeCustomerReceipt(testDb, { policy: 'DRIVER_TO_CUSTOMER', taskId, driverUserId: driverId, submittedCode: '000000', secret: SECRET, now: new Date() })
    const out = await confirmCustomerReceiptSelf(testDb, customerId, taskId, new Date())
    expect(out.result).toBe('COMPLETED')
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
    expect(task!.status).toBe('DELIVERED')
  })

  it('refuses self-confirm before the fallback is unlocked', async () => {
    const order = await makeOrder()
    const taskId = await activeDriverTask(order.id)
    await expect(confirmCustomerReceiptSelf(testDb, customerId, taskId, new Date())).rejects.toThrow()
  })
})

describe('completeCustomerReceipt — STORE_TO_CUSTOMER (counter pickup)', () => {
  it('settles a counter pickup on the correct code', async () => {
    const order = await makeOrder('PICKUP')
    const [task] = await testDb.insert(fulfillmentTasks).values({
      orderId: order.id, storeId, customerId, fulfillment: 'PICKUP', origin: 'ORIGINAL', status: 'READY',
    }).returning()
    const owner = (await testDb.select({ id: users.id }).from(users).limit(1))[0]!.id
    const code = await customerCode(order.id)
    const out = await completeCustomerReceipt(testDb, { policy: 'STORE_TO_CUSTOMER', taskId: task!.id, storeId, actorUserId: owner, submittedCode: code, secret: SECRET, now: new Date() })
    expect(out.result).toBe('COMPLETED')
    const [custody] = await testDb.select().from(custodyHandoffs).where(eq(custodyHandoffs.taskId, task!.id))
    expect(custody!.policy).toBe('STORE_TO_CUSTOMER')
  })
})
