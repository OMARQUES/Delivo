import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'
import { incidentEvidenceAudit, fulfillmentTaskItems, fulfillmentTasks, orderItems, orders } from '../src/db/schema'
import {
  attachIncidentDraftEvidence,
  createCustomerClaimDraft,
  submitIncidentDraft,
} from '../src/services/incident-draft.service'
import { readIncidentEvidence } from '../src/services/incident-evidence.service'
import type { LivePrincipal } from '../src/services/security-session.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function setupSubmittedEvidence() {
  const store = await createActiveStoreTestFixture({
    name: 'Loja',
    slug: `loja-${crypto.randomUUID().slice(0, 8)}`,
    category: 'RESTAURANTE',
    phone: '11999999999',
    city: 'São Paulo',
    addressText: 'Rua 1',
    lat: -23.5,
    lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  const customer = await createVerifiedTestUser({
    name: 'Cliente',
    email: `c-${crypto.randomUUID()}@t.local`,
    role: 'CUSTOMER',
  })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id,
    customerId: customer.id,
    status: 'DELIVERED',
    fulfillment: 'DELIVERY',
    paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000,
    deliveryFeeCents: 500,
    totalCents: 2500,
    idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [item] = await testDb.insert(orderItems).values({
    orderId: order!.id,
    nameSnapshot: 'Item',
    quantity: 1,
    unitPriceCents: 2000,
    totalCents: 2000,
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id,
    storeId: store.id,
    customerId: customer.id,
    fulfillment: 'DELIVERY',
    origin: 'ORIGINAL',
    status: 'DELIVERED',
    closedAt: new Date(),
    claimWindowUntil: new Date(Date.now() + 60_000),
  }).returning()
  const [line] = await testDb.insert(fulfillmentTaskItems).values({
    taskId: task!.id,
    orderItemId: item!.id,
    quantity: 1,
    nameSnapshot: 'Item',
    unitValueCents: 2000,
  }).returning()
  const draft = await createCustomerClaimDraft(testDb, {
    orderId: order!.id,
    taskId: task!.id,
    customerUserId: customer.id,
    type: 'ITEM_DAMAGED',
    preference: 'REFUND',
    components: [{ fulfillmentTaskItemId: line!.id, quantity: 1 }],
    requestKey: crypto.randomUUID(),
    now: new Date(),
    ttlMinutes: 30,
  })
  const evidence = await attachIncidentDraftEvidence(testDb, {
    draftId: draft.id,
    actorUserId: customer.id,
    actorRole: 'CUSTOMER',
    slot: 1,
    objectKey: `incident-evidence/v1/${crypto.randomUUID()}.webp`,
    contentType: 'image/webp',
    sizeBytes: 1000,
    privateQuotaBytes: 5_000_000,
    now: new Date(),
  })
  return { store, customer, draft, evidence }
}

describe('readIncidentEvidence authorization', () => {
  const stubBucket = {
    get: async () => ({ body: new ReadableStream(), size: 1000 }),
  } as unknown as R2Bucket

  it('never serves draft evidence before submit', async () => {
    const { customer, evidence } = await setupSubmittedEvidence()
    const author = {
      sub: customer.id,
      role: 'CUSTOMER',
      name: 'C',
      storeId: null,
    } as LivePrincipal
    const result = await readIncidentEvidence(testDb, stubBucket, {
      evidenceId: evidence.id,
      principal: author,
      requestId: 'draft-read',
      now: new Date(),
    })
    expect(result.kind).toBe('not_found')
  })

  it('serves submitted evidence to author and denies a cross-tenant reader', async () => {
    const { customer, draft, evidence } = await setupSubmittedEvidence()
    await submitIncidentDraft(testDb, {
      draftId: draft.id,
      actorUserId: customer.id,
      actorRole: 'CUSTOMER',
      requestKey: crypto.randomUUID(),
      now: new Date(),
    })
    const author = {
      sub: customer.id,
      role: 'CUSTOMER',
      name: 'C',
      storeId: null,
    } as LivePrincipal
    expect((await readIncidentEvidence(testDb, stubBucket, {
      evidenceId: evidence.id,
      principal: author,
      requestId: 'served',
      now: new Date(),
    })).kind).toBe('served')

    const intruder = await createVerifiedTestUser({
      name: 'Intruso',
      email: `x-${crypto.randomUUID()}@t.local`,
      role: 'CUSTOMER',
    })
    const denied = await readIncidentEvidence(testDb, stubBucket, {
      evidenceId: evidence.id,
      principal: {
        sub: intruder.id,
        role: 'CUSTOMER',
        name: 'X',
        storeId: null,
      } as LivePrincipal,
      requestId: 'denied',
      now: new Date(),
    })
    expect(denied.kind).toBe('not_found')
    const audits = await testDb.select().from(incidentEvidenceAudit)
    expect(audits.some((row) => row.result === 'SERVED')).toBe(true)
    expect(audits.some((row) => row.result === 'DENIED')).toBe(true)
  })
})
