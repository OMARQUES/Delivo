import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'
import {
  customerAddresses,
  incidentClaimComponents,
  incidentEvidence,
  incidentFulfillmentOrders,
  incidentFulfillmentRuns,
  incidentRouteChangeProposals,
  orderIncidentEvents,
  orderIncidents,
  orderItems,
  orders,
} from '../src/db/schema'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let orderId: string
let orderItemId: string
let addressId: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  customerId = customer.id
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
  }).returning()
  orderId = order!.id
  const [item] = await testDb.insert(orderItems).values({
    orderId, nameSnapshot: 'Item', quantity: 2, unitPriceCents: 1000, totalCents: 2000,
  }).returning()
  orderItemId = item!.id
  const [addr] = await testDb.insert(customerAddresses).values({
    userId: customerId, addressText: 'Rua Nova', lat: -23.4, lng: -46.5,
  }).returning()
  addressId = addr!.id
})

async function openIncident(overrides: Record<string, unknown> = {}) {
  const [row] = await testDb.insert(orderIncidents).values({
    orderId, storeId, customerId, type: 'ITEM_MISSING', originRole: 'CUSTOMER', originUserId: customerId, ...overrides,
  }).returning()
  return row!
}

describe('order_incidents constraints', () => {
  it('allows at most one active incident per order', async () => {
    await openIncident()
    await expect(openIncident()).rejects.toThrow()
  })

  it('permits a second incident once the first is closed', async () => {
    const first = await openIncident()
    await testDb.update(orderIncidents)
      .set({ state: 'RESOLVED', outcome: 'REFUND_ISSUED', closedAt: new Date() })
      .where(eq(orderIncidents.id, first.id))
    await expect(openIncident({ type: 'ITEM_WRONG' })).resolves.toBeTruthy()
  })

  it('rejects a terminal outcome without closure and closure without RESOLVED state', async () => {
    await expect(openIncident({ outcome: 'REFUND_ISSUED' })).rejects.toThrow()
    await expect(openIncident({ closedAt: new Date(), state: 'OPEN' })).rejects.toThrow()
  })
})

describe('order_incident_events request-key uniqueness', () => {
  it('rejects a duplicate request key per actor/incident', async () => {
    const incident = await openIncident()
    await testDb.insert(orderIncidentEvents).values({
      incidentId: incident.id, orderId, actorRole: 'CUSTOMER', actorUserId: customerId, code: 'OPENED', requestKey: 'req-1',
    })
    await expect(testDb.insert(orderIncidentEvents).values({
      incidentId: incident.id, orderId, actorRole: 'CUSTOMER', actorUserId: customerId, code: 'DISPUTED', requestKey: 'req-1',
    })).rejects.toThrow()
  })
})

describe('incident_claim_components constraints', () => {
  it('rejects non-positive quantity and totals', async () => {
    const incident = await openIncident()
    await expect(testDb.insert(incidentClaimComponents).values({
      incidentId: incident.id, orderItemId, kind: 'ITEM', quantity: 0, baseUnitValueCents: 1000, componentTotalCents: 1000,
    })).rejects.toThrow()
    await expect(testDb.insert(incidentClaimComponents).values({
      incidentId: incident.id, orderItemId, kind: 'ITEM', quantity: 1, baseUnitValueCents: 1000, componentTotalCents: 0,
    })).rejects.toThrow()
  })

  it('enforces OPTION↔option-id coherence and one full-item claim per item', async () => {
    const incident = await openIncident()
    await expect(testDb.insert(incidentClaimComponents).values({
      incidentId: incident.id, orderItemId, kind: 'OPTION', quantity: 1, baseUnitValueCents: 0, componentTotalCents: 100,
    })).rejects.toThrow()
    await testDb.insert(incidentClaimComponents).values({
      incidentId: incident.id, orderItemId, kind: 'ITEM', quantity: 1, baseUnitValueCents: 1000, componentTotalCents: 1000,
    })
    await expect(testDb.insert(incidentClaimComponents).values({
      incidentId: incident.id, orderItemId, kind: 'ITEM', quantity: 1, baseUnitValueCents: 1000, componentTotalCents: 1000,
    })).rejects.toThrow()
  })
})

describe('incident_route_change_proposals constraints', () => {
  it('allows only one pending proposal per order', async () => {
    const base = {
      orderId, customerId, proposedAddressId: addressId, addressText: 'Rua Nova',
      lat: -23.4, lng: -46.5, generation: crypto.randomUUID(),
    }
    await testDb.insert(incidentRouteChangeProposals).values({ ...base, requestKey: 'rk-1' })
    await expect(testDb.insert(incidentRouteChangeProposals).values({ ...base, requestKey: 'rk-2' })).rejects.toThrow()
  })
})

describe('incident_evidence canonical keys', () => {
  it('rejects a non-canonical object key and accepts a canonical one', async () => {
    const incident = await openIncident()
    const base = {
      incidentId: incident.id, orderId, storeId, authorUserId: customerId, authorRole: 'CUSTOMER' as const,
      contentType: 'image/webp', sizeBytes: 1234, expiresAt: new Date(Date.now() + 86_400_000),
    }
    await expect(testDb.insert(incidentEvidence).values({ ...base, objectKey: 'evil/../key.webp' })).rejects.toThrow()
    await expect(testDb.insert(incidentEvidence).values({
      ...base, objectKey: `incident-evidence/v1/${crypto.randomUUID()}.webp`,
    })).resolves.toBeTruthy()
  })
})

describe('incident_fulfillment_orders membership', () => {
  it('lets an order appear only once per run', async () => {
    const incident = await openIncident()
    const [run] = await testDb.insert(incidentFulfillmentRuns).values({
      incidentId: incident.id, kind: 'CORRECTIVE', storeId, businessKey: `corr-${crypto.randomUUID()}`,
    }).returning()
    await testDb.insert(incidentFulfillmentOrders).values({ runId: run!.id, orderId, incidentId: incident.id })
    await expect(testDb.insert(incidentFulfillmentOrders).values({
      runId: run!.id, orderId, incidentId: incident.id,
    })).rejects.toThrow()
  })
})
