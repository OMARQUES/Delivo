import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks, deliveryAssignments, deliveryJobRefusals, deliveryJobTasks, deliveryJobs,
  driverShifts, fulfillmentTasks, orders, storeDrivers,
} from '../src/db/schema'
import { listDriverActiveJobs, listDriverJobOpportunities } from '../src/services/driver-job-view.service'
import type { DeliveryJobStatus, DriverRequestTarget } from '@delivery/shared'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let poolDriver: string
let shiftDriver: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  poolDriver = (await createVerifiedTestUser({ name: 'Pool', email: `p-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
  shiftDriver = (await createVerifiedTestUser({ name: 'Turno', email: `s-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

async function jobWithTask(status: DeliveryJobStatus, target: DriverRequestTarget, requestedDriverId: string | null = null) {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({ orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'READY', destAddressText: 'Rua Cliente' }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status, target, requestedDriverId }).returning()
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  return { jobId: job!.id, taskId: task!.id }
}
async function startShift(driverUserId: string) {
  const [link] = await testDb.insert(storeDrivers).values({ storeId, driverUserId, status: 'CONFIRMED' }).returning()
  await testDb.insert(driverShifts).values({ storeId, driverUserId, storeDriverId: link!.id, dailyRateCents: 5000, perDeliveryCents: 300, workDate: '2026-07-24' })
}

describe('listDriverJobOpportunities', () => {
  it('shows a pool driver the general offered jobs with task cards, hiding refusals', async () => {
    const a = await jobWithTask('OFFERED', 'GENERAL')
    await jobWithTask('OFFERED', 'OWN') // own job: not for the pool
    const refused = await jobWithTask('OFFERED', 'GENERAL')
    await testDb.insert(deliveryJobRefusals).values({ jobId: refused.jobId, driverUserId: poolDriver, requestKey: crypto.randomUUID() })

    const opps = await listDriverJobOpportunities(testDb, poolDriver)
    expect(opps.map((o) => o.id)).toEqual([a.jobId])
    expect(opps[0]!.tasks).toHaveLength(1)
    // Pre-accept the customer's street address is withheld from the pool.
    expect(opps[0]!.tasks[0]!.destAddressText).toBeNull()
  })

  it('shows a shift driver own/specific jobs at the store, not the general pool', async () => {
    await startShift(shiftDriver)
    await jobWithTask('OFFERED', 'GENERAL')
    const own = await jobWithTask('OFFERED', 'OWN')
    const opps = await listDriverJobOpportunities(testDb, shiftDriver)
    expect(opps.map((o) => o.id)).toEqual([own.jobId])
  })
})

describe('listDriverActiveJobs', () => {
  it('lists the jobs the driver holds an active assignment for, with frozen pay', async () => {
    const { jobId, taskId } = await jobWithTask('ASSIGNED', 'GENERAL')
    const [assignment] = await testDb.insert(deliveryAssignments).values({ jobId, driverUserId: poolDriver, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL' }).returning()
    await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId, payCents: 500 })
    const active = await listDriverActiveJobs(testDb, poolDriver)
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({ id: jobId, payCents: 500 })
    expect(active[0]!.tasks).toHaveLength(1)
  })
})
