import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'
import { incidentEvidence, incidentEvidenceAudit, orderIncidents, orders } from '../src/db/schema'
import {
  INCIDENT_EVIDENCE_SLOT_LIMIT,
  attachIncidentEvidence,
  authorizeIncidentEvidenceAttachment,
  readIncidentEvidence,
} from '../src/services/incident-evidence.service'
import type { LivePrincipal } from '../src/services/security-session.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function setup() {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId: customer.id, status: 'DELIVERED', fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [incident] = await testDb.insert(orderIncidents).values({
    orderId: order!.id, storeId: store.id, customerId: customer.id, type: 'ITEM_DAMAGED', originRole: 'CUSTOMER',
    originUserId: customer.id, state: 'AWAITING_STORE', holdsStoreProceeds: true,
  }).returning()
  return { store, customer, order: order!, incident: incident! }
}

const key = () => `incident-evidence/v1/${crypto.randomUUID()}.webp`
const attach = (incidentId: string, authorUserId: string, sizeBytes = 1000, quota = 5_000_000) =>
  attachIncidentEvidence(testDb, {
    incidentId, authorUserId, authorRole: 'CUSTOMER', objectKey: key(),
    contentType: 'image/webp', sizeBytes, now: new Date(), privateQuotaBytes: quota,
  })

describe('attachIncidentEvidence', () => {
  it('authorizes the actor and order before image processing', async () => {
    const { incident, customer, order } = await setup()
    await expect(authorizeIncidentEvidenceAttachment(testDb, {
      incidentId: incident.id, orderId: order.id, actorUserId: customer.id, actorRole: 'CUSTOMER',
    })).resolves.toBeUndefined()
    await expect(authorizeIncidentEvidenceAttachment(testDb, {
      incidentId: incident.id, orderId: crypto.randomUUID(), actorUserId: customer.id, actorRole: 'CUSTOMER',
    })).rejects.toMatchObject({ status: 404 })
    await expect(authorizeIncidentEvidenceAttachment(testDb, {
      incidentId: incident.id, orderId: order.id, actorUserId: customer.id, actorRole: 'DRIVER',
    })).rejects.toMatchObject({ status: 403 })
  })
  it('enforces the per-incident slot limit', async () => {
    const { incident, customer } = await setup()
    for (let i = 0; i < INCIDENT_EVIDENCE_SLOT_LIMIT; i += 1) await attach(incident.id, customer.id)
    await expect(attach(incident.id, customer.id)).rejects.toMatchObject({ status: 400 })
  })

  it('rejects a non-author and enforces the private quota', async () => {
    const { incident } = await setup()
    await expect(attach(incident.id, crypto.randomUUID())).rejects.toMatchObject({ status: 403 })
    const { incident: i2, customer } = await setup()
    await expect(attach(i2.id, customer.id, 6_000_000, 5_000_000)).rejects.toMatchObject({ status: 409 })
  })

  it('rejects a non-canonical object key at the DB boundary', async () => {
    const { incident, customer } = await setup()
    await expect(attachIncidentEvidence(testDb, {
      incidentId: incident.id, authorUserId: customer.id, authorRole: 'CUSTOMER', objectKey: 'bad/key.webp',
      contentType: 'image/webp', sizeBytes: 1000, now: new Date(), privateQuotaBytes: 5_000_000,
    })).rejects.toBeTruthy()
  })
})

describe('readIncidentEvidence authorization', () => {
  const stubBucket = { get: async () => ({ body: new ReadableStream(), size: 1000 }) } as unknown as R2Bucket

  it('serves to the author, denies a cross-tenant reader (indistinguishable not-found)', async () => {
    const { incident, customer } = await setup()
    const descriptor = await attach(incident.id, customer.id)

    const author: LivePrincipal = { sub: customer.id, role: 'CUSTOMER', name: 'C', storeId: null } as LivePrincipal
    const served = await readIncidentEvidence(testDb, stubBucket, { evidenceId: descriptor.id, principal: author, requestId: 'r1', now: new Date() })
    expect(served.kind).toBe('served')

    const intruderUser = await createVerifiedTestUser({ name: 'Intruso', email: `x-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
    const intruder: LivePrincipal = { sub: intruderUser.id, role: 'CUSTOMER', name: 'X', storeId: null } as LivePrincipal
    const denied = await readIncidentEvidence(testDb, stubBucket, { evidenceId: descriptor.id, principal: intruder, requestId: 'r2', now: new Date() })
    expect(denied.kind).toBe('not_found')

    const audits = await testDb.select().from(incidentEvidenceAudit)
    expect(audits.some((a) => a.result === 'SERVED')).toBe(true)
    expect(audits.some((a) => a.result === 'DENIED')).toBe(true)
  })

  it('returns not-found (with audit) for an invalid or unknown id', async () => {
    const adminUser = await createVerifiedTestUser({ name: 'Admin', email: `a-${crypto.randomUUID()}@t.local`, role: 'ADMIN', status: 'ACTIVE' })
    const anyone: LivePrincipal = { sub: adminUser.id, role: 'ADMIN', name: 'A', storeId: null } as LivePrincipal
    const bad = await readIncidentEvidence(testDb, stubBucket, { evidenceId: 'not-a-uuid', principal: anyone, requestId: 'r3', now: new Date() })
    expect(bad.kind).toBe('not_found')
    const missing = await readIncidentEvidence(testDb, stubBucket, { evidenceId: crypto.randomUUID(), principal: anyone, requestId: 'r4', now: new Date() })
    expect(missing.kind).toBe('not_found')
    expect(await testDb.select().from(incidentEvidenceAudit)).toHaveLength(2)
    void incidentEvidence
  })
})
