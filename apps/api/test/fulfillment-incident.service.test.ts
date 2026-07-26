import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import { fulfillmentIncidents, orders } from '../src/db/schema'
import {
  assertIncidentTenant,
  closeFulfillmentIncident,
  openFulfillmentIncident,
  recordFulfillmentIncidentEvent,
  transitionFulfillmentIncident,
} from '../src/services/fulfillment-incident.service'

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
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  orderId = order!.id
})

type OpenOverrides = Partial<Parameters<typeof openFulfillmentIncident>[1]>
function baseInput(over: OpenOverrides = {}) {
  return {
    orderId, storeId, customerId,
    family: 'ITEM_CLAIM' as const, type: 'ITEM_MISSING' as const,
    conflictKey: 'ITEM_CLAIM:c1', originRole: 'CUSTOMER' as const, originUserId: customerId,
    requestKey: crypto.randomUUID(), visibility: 'CUSTOMER' as const,
    ...over,
  }
}
const open = (over: OpenOverrides = {}) => testDb.transaction((tx) => openFulfillmentIncident(tx, baseInput(over)))

describe('openFulfillmentIncident', () => {
  it('rejects another operational family while the order already has an open incident', async () => {
    await open({ conflictKey: 'ITEM_CLAIM:c1' })
    await expect(open({
      family: 'DELIVERY_ATTEMPT',
      type: 'CUSTOMER_UNAVAILABLE',
      conflictKey: 'DELIVERY_ATTEMPT:t1',
      visibility: 'INTERNAL',
      originRole: 'DRIVER',
    })).rejects.toMatchObject({ code: 'INCIDENT_ALREADY_ACTIVE' })
    const rows = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.orderId, orderId))
    expect(rows).toHaveLength(1)
  })

  it('fails atomically when a second incident collides on the same conflict key', async () => {
    await open({ conflictKey: 'ITEM_CLAIM:c1', requestKey: 'r1' })
    await expect(open({ conflictKey: 'ITEM_CLAIM:c1', requestKey: 'r2' })).rejects.toMatchObject({ code: 'INCIDENT_ALREADY_ACTIVE' })
    const rows = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.conflictKey, 'ITEM_CLAIM:c1'))
    expect(rows).toHaveLength(1)
  })

  it('replays an exact retry (same conflict key + request key + actor)', async () => {
    const first = await open({ conflictKey: 'ITEM_CLAIM:c1', requestKey: 'same' })
    const again = await open({ conflictKey: 'ITEM_CLAIM:c1', requestKey: 'same' })
    expect(again.replayed).toBe(true)
    expect(again.incident.id).toBe(first.incident.id)
  })

  it('frees the conflict key once the incident is closed', async () => {
    const first = await open({ conflictKey: 'ITEM_CLAIM:c1', requestKey: 'r1' })
    await testDb.transaction((tx) => closeFulfillmentIncident(tx, first.incident.id, { outcome: 'REFUND_ISSUED' }))
    const [closed] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, first.incident.id))
    expect(closed!.closedAt).not.toBeNull()
    expect(closed!.outcome).toBe('REFUND_ISSUED')
    expect(closed!.state).toBe('RESOLVED')
    // Same key is now reusable.
    const reopened = await open({ conflictKey: 'ITEM_CLAIM:c1', requestKey: 'r3' })
    expect(reopened.replayed).toBe(false)
  })
})

describe('recordFulfillmentIncidentEvent', () => {
  it('is idempotent per request key and rejects a conflicting intent', async () => {
    const { incident } = await open({ requestKey: 'open' })
    const args = { incidentId: incident.id, orderId, actorRole: 'STORE' as const, actorUserId: null, code: 'STORE_ACK', requestKey: 'e1' }
    const a = await testDb.transaction((tx) => recordFulfillmentIncidentEvent(tx, args))
    const b = await testDb.transaction((tx) => recordFulfillmentIncidentEvent(tx, args))
    expect(a.replayed).toBe(false)
    expect(b.replayed).toBe(true)
    await expect(testDb.transaction((tx) => recordFulfillmentIncidentEvent(tx, { ...args, code: 'OTHER' })))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' })
  })
})

describe('transitionFulfillmentIncident', () => {
  it('updates mutable envelope fields', async () => {
    const { incident } = await open()
    const row = await testDb.transaction((tx) => transitionFulfillmentIncident(tx, incident.id, { holdsStoreProceeds: true, publicReasonCode: 'AWAITING_STORE' }))
    expect(row).toMatchObject({ holdsStoreProceeds: true, publicReasonCode: 'AWAITING_STORE' })
  })
})

describe('assertIncidentTenant', () => {
  const inc = { storeId: 's1', customerId: 'cust1', visibility: 'CUSTOMER' as const, originUserId: 'd1' }
  it('allows the owning tenant and blocks others', () => {
    expect(() => assertIncidentTenant(inc, { role: 'ADMIN' })).not.toThrow()
    expect(() => assertIncidentTenant(inc, { role: 'STORE', storeId: 's1' })).not.toThrow()
    expect(() => assertIncidentTenant(inc, { role: 'STORE', storeId: 'other' })).toThrow()
    expect(() => assertIncidentTenant(inc, { role: 'CUSTOMER', customerId: 'cust1' })).not.toThrow()
    expect(() => assertIncidentTenant({ ...inc, visibility: 'INTERNAL' }, { role: 'CUSTOMER', customerId: 'cust1' })).toThrow()
    expect(() => assertIncidentTenant(inc, { role: 'DRIVER', driverUserId: 'other' })).toThrow()
  })
})
