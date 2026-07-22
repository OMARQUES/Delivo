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
import { incidentEvidence, incidentFulfillmentRuns, ledgerEntries, orders } from '../src/db/schema'
import {
  cannotContinue,
  openDamageIncident,
  storeRespondDamage,
} from '../src/services/cargo-recovery.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function makeOrder(status: 'READY' | 'OUT_FOR_DELIVERY') {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  const driver = await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId: customer.id, driverId: driver.id, status, fulfillment: 'DELIVERY',
    paymentMethod: 'PIX_ONLINE', subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
    driverAssignmentMode: 'GENERAL_POOL', driverAssignmentPayCents: 500, addressLat: -23.51, addressLng: -46.61,
  }).returning()
  return { store, customer, driver, order: order! }
}

describe('cannotContinue', () => {
  it('releases the interrupted Driver with zero pay before pickup', async () => {
    const f = await makeOrder('READY')
    const result = await cannotContinue(testDb, { orderId: f.order.id, driverUserId: f.driver.id, requestId: 'cc1', appEnv: 'local' })
    expect(result.path).toBe('RELEASED')
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.driverId).toBeNull()
    expect(await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, f.order.id))).toHaveLength(0)
  })

  it('requires a recovery path with custody and freezes on Store return with zero pay', async () => {
    const noPath = await makeOrder('OUT_FOR_DELIVERY')
    await expect(cannotContinue(testDb, { orderId: noPath.order.id, driverUserId: noPath.driver.id, requestId: 'cc2', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'INCIDENT_NOT_ALLOWED' })

    const ret = await makeOrder('OUT_FOR_DELIVERY')
    const result = await cannotContinue(testDb, { orderId: ret.order.id, driverUserId: ret.driver.id, recoveryMode: 'STORE_RETURN', requestId: 'cc3', appEnv: 'local' })
    expect(result.path).toBe('STORE_RETURN')
    const [order] = await testDb.select().from(orders).where(eq(orders.id, ret.order.id))
    expect(order!.status).toBe('DELIVERY_FAILED')
    expect(order!.returnTotalPayCents).toBe(0)
    expect(order!.returnPendingAt).toBeTruthy()
    expect(result.incident.closedAt).toBeNull()
    expect(await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, ret.order.id))).toHaveLength(0)
  })

  it('opens a rescue run on the rescue path and marks the recovery slot', async () => {
    const f = await makeOrder('OUT_FOR_DELIVERY')
    const result = await cannotContinue(testDb, { orderId: f.order.id, driverUserId: f.driver.id, recoveryMode: 'RESCUE', requestId: 'cc4', appEnv: 'local' })
    expect(result.path).toBe('RESCUE')
    const runs = await testDb.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.incidentId, result.incident.id))
    expect(runs).toHaveLength(1)
    expect(runs[0]!.kind).toBe('RESCUE')
    expect(runs[0]!.status).toBe('PENDING')
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.activeRecoveryRunId).toBe(runs[0]!.id)
  })
})

describe('damaged cargo', () => {
  it('opens with mandatory evidence, holds proceeds, and never debits the Driver', async () => {
    const f = await makeOrder('OUT_FOR_DELIVERY')
    const { incident } = await openDamageIncident(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, category: 'SPILLED', note: 'caiu da mochila',
      evidenceObjectKey: `incident-evidence/v1/${crypto.randomUUID()}.webp`, evidenceSizeBytes: 2000,
      evidenceContentType: 'image/webp', requestId: 'dmg1', appEnv: 'local',
    })
    expect(incident.type).toBe('GOODS_DAMAGED_IN_TRANSIT')
    expect(incident.state).toBe('AWAITING_STORE')
    expect(incident.holdsStoreProceeds).toBe(true)
    const evidence = await testDb.select().from(incidentEvidence).where(eq(incidentEvidence.incidentId, incident.id))
    expect(evidence).toHaveLength(1)
    expect(evidence[0]!.damageCategory).toBe('SPILLED')

    const accepted = await storeRespondDamage(testDb, { orderId: f.order.id, incidentId: incident.id, storeUserId: f.store.ownerUserId, accept: true, requestId: 'dmgr1' })
    expect(accepted.incident.state).toBe('IN_CORRECTION')
    // No Driver debit is ever written for damaged cargo.
    const ledger = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, f.order.id))
    expect(ledger.filter((l) => l.party === 'DRIVER')).toHaveLength(0)
  })

  it('routes a contested damage claim to ADMIN', async () => {
    const f = await makeOrder('OUT_FOR_DELIVERY')
    const { incident } = await openDamageIncident(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, category: 'CRUSHED',
      evidenceObjectKey: `incident-evidence/v1/${crypto.randomUUID()}.webp`, evidenceSizeBytes: 2000,
      evidenceContentType: 'image/webp', requestId: 'dmg2', appEnv: 'local',
    })
    const contested = await storeRespondDamage(testDb, { orderId: f.order.id, incidentId: incident.id, storeUserId: f.store.ownerUserId, accept: false, requestId: 'dmgr2' })
    expect(contested.incident.state).toBe('AWAITING_ADMIN')
  })
})
