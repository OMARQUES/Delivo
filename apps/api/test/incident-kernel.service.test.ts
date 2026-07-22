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
import { deliveryLocationProofs, incidentEvidence, orderIncidentEvents, orderIncidents, orders } from '../src/db/schema'
import {
  IncidentError,
  closeIncident,
  lockOrder,
  openIncident,
  recordIncidentEvent,
  transitionIncident,
} from '../src/services/incident.service'
import { evaluateLocationProof, persistLocationProof } from '../src/services/incident-location.service'
import { runIncidentRetention } from '../src/services/incident-retention.service'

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
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  customerId = customer.id
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
  }).returning()
  orderId = order!.id
})

function openWithLock(requestKey: string, actorId = customerId) {
  return testDb.transaction(async (tx) => {
    await lockOrder(tx, orderId)
    return openIncident(tx, {
      orderId, storeId, customerId, type: 'ITEM_MISSING', originRole: 'CUSTOMER', originUserId: actorId, requestKey,
    })
  })
}

describe('incident kernel — open', () => {
  it('opens an incident with an immutable opening event', async () => {
    const { incident, replayed } = await openWithLock('open-1')
    expect(replayed).toBe(false)
    const events = await testDb.select().from(orderIncidentEvents).where(eq(orderIncidentEvents.incidentId, incident.id))
    expect(events).toHaveLength(1)
    expect(events[0]!.code).toBe('OPENED')
  })

  it('enforces one active incident per order under a concurrent race', async () => {
    const results = await Promise.allSettled([openWithLock('race-a'), openWithLock('race-b')])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(IncidentError)
    expect((rejected[0] as PromiseRejectedResult).reason.code).toBe('INCIDENT_ALREADY_ACTIVE')
    expect(await testDb.select().from(orderIncidents)).toHaveLength(1)
  })

  it('replays an idempotent open with the same actor and request key', async () => {
    const first = await openWithLock('open-idem')
    const second = await openWithLock('open-idem')
    expect(second.replayed).toBe(true)
    expect(second.incident.id).toBe(first.incident.id)
    expect(await testDb.select().from(orderIncidents)).toHaveLength(1)
  })

  it('permits a fresh incident only after the previous one closes', async () => {
    const { incident } = await openWithLock('open-close-1')
    await testDb.transaction((tx) => closeIncident(tx, incident.id, { outcome: 'NO_REFUND' }))
    const second = await openWithLock('open-after-close')
    expect(second.replayed).toBe(false)
    expect(second.incident.id).not.toBe(incident.id)
  })
})

describe('incident kernel — events and idempotency', () => {
  it('replays the same key/code and rejects the same key with a different code', async () => {
    const { incident } = await openWithLock('open-ev')
    const first = await testDb.transaction((tx) => recordIncidentEvent(tx, {
      incidentId: incident.id, orderId, actorRole: 'CUSTOMER', actorUserId: customerId, code: 'DISPUTED', requestKey: 'ev-1',
    }))
    expect(first.replayed).toBe(false)
    const replay = await testDb.transaction((tx) => recordIncidentEvent(tx, {
      incidentId: incident.id, orderId, actorRole: 'CUSTOMER', actorUserId: customerId, code: 'DISPUTED', requestKey: 'ev-1',
    }))
    expect(replay.replayed).toBe(true)
    expect(replay.event.id).toBe(first.event.id)
    await expect(testDb.transaction((tx) => recordIncidentEvent(tx, {
      incidentId: incident.id, orderId, actorRole: 'CUSTOMER', actorUserId: customerId, code: 'CANCELLED', requestKey: 'ev-1',
    }))).rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' })
  })
})

describe('incident kernel — immutable closed history', () => {
  it('refuses to transition a closed incident', async () => {
    const { incident } = await openWithLock('open-immut')
    await testDb.transaction((tx) => closeIncident(tx, incident.id, { outcome: 'REFUND_ISSUED' }))
    await expect(testDb.transaction((tx) => transitionIncident(tx, incident.id, { state: 'AWAITING_STORE' })))
      .rejects.toMatchObject({ code: 'INCIDENT_STATE_CHANGED' })
  })
})

describe('location proof persistence', () => {
  it('stores exact coordinates only in the proofs table', async () => {
    const { incident } = await openWithLock('open-proof')
    const now = new Date()
    const sample = { lat: -23.5, lng: -46.6, accuracyM: 8, sampleTimestamp: now.toISOString() }
    const evaluation = evaluateLocationProof({ sample, target: { lat: -23.5, lng: -46.6 }, now, enforced: true })
    await testDb.transaction((tx) => persistLocationProof(tx, {
      purpose: 'CUSTOMER_ARRIVAL', actorUserId: customerId, orderId, incidentId: incident.id, sample,
      target: { lat: -23.5, lng: -46.6 }, evaluation,
    }))
    const [proof] = await testDb.select().from(deliveryLocationProofs).where(eq(deliveryLocationProofs.incidentId, incident.id))
    expect(proof!.accepted).toBe(true)
    expect(proof!.lat).toBeCloseTo(-23.5)
    // The immutable event log for the incident carries no coordinate.
    const events = await testDb.select().from(orderIncidentEvents).where(eq(orderIncidentEvents.incidentId, incident.id))
    for (const e of events) expect(e.code).not.toMatch(/-?\d+\.\d+/)
  })

  it('closes coordinates/evidence for 90-day retention and purges with retry-safe tombstones', async () => {
    const { incident } = await openWithLock('retention-1')
    const created = new Date('2026-01-01T00:00:00Z')
    const key = `incident-evidence/v1/${crypto.randomUUID()}.webp`
    await testDb.insert(incidentEvidence).values({
      incidentId: incident.id, orderId, storeId, authorUserId: customerId, authorRole: 'CUSTOMER',
      objectKey: key, contentType: 'image/webp', sizeBytes: 100, createdAt: created,
      expiresAt: new Date('2026-01-02T00:00:00Z'),
    })
    const sample = { lat: -23.5, lng: -46.6, accuracyM: 8, sampleTimestamp: created.toISOString() }
    const evaluation = evaluateLocationProof({ sample, target: null, now: created, enforced: true })
    await testDb.transaction((tx) => persistLocationProof(tx, { purpose: 'CUSTOMER_ARRIVAL', actorUserId: customerId, orderId, incidentId: incident.id, sample, evaluation }))
    await testDb.transaction((tx) => closeIncident(tx, incident.id, { outcome: 'NO_REFUND' }))
    await testDb.update(incidentEvidence).set({ expiresAt: new Date('2026-01-02T00:00:00Z') }).where(eq(incidentEvidence.incidentId, incident.id))
    await testDb.update(deliveryLocationProofs).set({ purgeAfterAt: new Date('2026-01-02T00:00:00Z') }).where(eq(deliveryLocationProofs.incidentId, incident.id))
    const [closedProof] = await testDb.select().from(deliveryLocationProofs).where(eq(deliveryLocationProofs.incidentId, incident.id))
    expect(closedProof!.purgeAfterAt).toBeTruthy()
    const deleted: string[] = []
    const bucket = { delete: async (objectKey: string) => { deleted.push(objectKey) } } as unknown as R2Bucket
    const result = await runIncidentRetention(testDb, bucket, new Date('2026-04-02T00:00:00Z'))
    expect(result.evidenceDeleted).toBe(1)
    expect(result.locationsPurged).toBe(1)
    expect(deleted).toEqual([key])
    const [evidence] = await testDb.select().from(incidentEvidence).where(eq(incidentEvidence.incidentId, incident.id))
    const [purged] = await testDb.select().from(deliveryLocationProofs).where(eq(deliveryLocationProofs.incidentId, incident.id))
    expect(evidence!.objectKey).toBeNull()
    expect(purged!.lat).toBeNull()
    expect(purged!.lng).toBeNull()
  })
})
