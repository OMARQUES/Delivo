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
  incidentClaimComponents,
  ledgerEntries,
  orderItemOptions,
  orderIncidentEvents,
  orderItems,
  orders,
  paymentOperations,
  payments,
} from '../src/db/schema'
import {
  disputeClaim,
  escalateStoreResponseTimeout,
  openItemClaim,
  storeRespondClaim,
  valueClaimComponents,
} from '../src/services/item-claim.service'
import { adminResolveIncident } from '../src/services/admin-incident.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

// ---------- pure valuation ----------

const order = { id: 'o1', subtotalCents: 3000, deliveryFeeCents: 500 } as never
const items = [
  { id: 'i1', orderId: 'o1', quantity: 2, unitPriceCents: 1000 },
  { id: 'i2', orderId: 'o1', quantity: 1, unitPriceCents: 1000 },
] as never
const options = [{ id: 'op1', orderItemId: 'i1', priceCents: 300 }] as never

describe('valueClaimComponents', () => {
  it('values a full item unit (add-ons already in unit price)', () => {
    const v = valueClaimComponents(order, items, options, [{ kind: 'ITEM', orderItemId: 'i1', quantity: 1 }])
    expect(v.affectedCents).toBe(1000)
    expect(v.includesDeliveryFee).toBe(false)
    expect(v.refundableCents).toBe(1000)
  })

  it('values an option-only claim as just that option', () => {
    const v = valueClaimComponents(order, items, options, [{ kind: 'OPTION', orderItemId: 'i1', orderItemOptionId: 'op1', quantity: 2 }])
    expect(v.affectedCents).toBe(600)
    expect(v.components[0]!.baseUnitValueCents).toBe(0)
    expect(v.components[0]!.optionUnitValueCents).toBe(300)
  })

  it('adds the delivery fee when every ordered unit is affected', () => {
    const v = valueClaimComponents(order, items, options, [
      { kind: 'ITEM', orderItemId: 'i1', quantity: 2 },
      { kind: 'ITEM', orderItemId: 'i2', quantity: 1 },
    ])
    expect(v.affectedCents).toBe(3000)
    expect(v.includesDeliveryFee).toBe(true)
    expect(v.refundableCents).toBe(3500)
  })

  it('rejects a quantity above what was ordered and a cross-order item', () => {
    expect(() => valueClaimComponents(order, items, options, [{ kind: 'ITEM', orderItemId: 'i1', quantity: 3 }])).toThrow()
    expect(() => valueClaimComponents(order, items, options, [{ kind: 'ITEM', orderItemId: 'ghost', quantity: 1 }])).toThrow()
  })

  it('rejects an option that does not belong to the claimed item', () => {
    expect(() => valueClaimComponents(order, items, options, [{ kind: 'OPTION', orderItemId: 'i2', orderItemOptionId: 'op1', quantity: 1 }])).toThrow()
  })

  it('rejects duplicate and overlapping full-item/option components defensively', () => {
    expect(() => valueClaimComponents(order, items, options, [
      { kind: 'ITEM', orderItemId: 'i1', quantity: 1 },
      { kind: 'ITEM', orderItemId: 'i1', quantity: 1 },
    ])).toThrow()
    expect(() => valueClaimComponents(order, items, options, [
      { kind: 'ITEM', orderItemId: 'i1', quantity: 1 },
      { kind: 'OPTION', orderItemId: 'i1', orderItemOptionId: 'op1', quantity: 1 },
    ])).toThrow()
  })
})

// ---------- DB-backed lifecycle ----------

type Fixture = { orderId: string; storeId: string; storeOwnerId: string; customerId: string; itemId: string; optionId: string }

async function makeDeliveredOrder(opts: { paymentMethod?: 'PIX_ONLINE' | 'CASH'; approvedPayment?: boolean; deadlineMs?: number } = {}): Promise<Fixture> {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  const method = opts.paymentMethod ?? 'PIX_ONLINE'
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId: customer.id, status: 'DELIVERED', fulfillment: 'DELIVERY', paymentMethod: method,
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
    postDeliveryClaimDeadlineAt: new Date(Date.now() + (opts.deadlineMs ?? 600_000)),
    postDeliveryClaimWindowMinutes: 10,
  }).returning()
  const [item] = await testDb.insert(orderItems).values({
    orderId: order!.id, nameSnapshot: 'Burger', quantity: 2, unitPriceCents: 1000, totalCents: 2000,
  }).returning()
  const [option] = await testDb.insert(orderItemOptions).values({
    orderItemId: item!.id, label: 'Extra: Bacon', priceCents: 300,
  }).returning()
  if (method === 'PIX_ONLINE' && opts.approvedPayment) {
    await testDb.insert(payments).values({
      orderId: order!.id, method: 'PIX', status: 'APPROVED', providerOrderId: `prov-${crypto.randomUUID()}`,
      expectedAmountCents: 2500, expectedApplicationId: 'app', expectedAccountId: 'acc', expectedLiveMode: false,
      createIdempotencyKey: `cik-${crypto.randomUUID()}`,
    })
  }
  return { orderId: order!.id, storeId: store.id, storeOwnerId: store.ownerUserId, customerId: customer.id, itemId: item!.id, optionId: option!.id }
}

describe('openItemClaim', () => {
  it('opens a claim holding Store proceeds with a Store-response deadline', async () => {
    const f = await makeDeliveredOrder()
    const { incident } = await openItemClaim(testDb, {
      orderId: f.orderId, actorUserId: f.customerId, type: 'ITEM_MISSING', preference: 'REFUND',
      components: [{ kind: 'ITEM', orderItemId: f.itemId, quantity: 1 }], requestId: 'claim-1', appEnv: 'local',
    })
    expect(incident.state).toBe('AWAITING_STORE')
    expect(incident.holdsStoreProceeds).toBe(true)
    expect(incident.currentDeadlineAt).toBeTruthy()
    const components = await testDb.select().from(incidentClaimComponents).where(eq(incidentClaimComponents.incidentId, incident.id))
    expect(components).toHaveLength(1)
    expect(components[0]!.componentTotalCents).toBe(1000)
  })

  it('rejects a claim after the window closed and forbids a second active incident', async () => {
    const closed = await makeDeliveredOrder({ deadlineMs: -1000 })
    await expect(openItemClaim(testDb, {
      orderId: closed.orderId, actorUserId: closed.customerId, type: 'ITEM_MISSING', preference: 'REFUND',
      components: [{ kind: 'ITEM', orderItemId: closed.itemId, quantity: 1 }], requestId: 'claim-late', appEnv: 'local',
    })).rejects.toMatchObject({ code: 'INCIDENT_WINDOW_CLOSED' })

    const f = await makeDeliveredOrder()
    await openItemClaim(testDb, { orderId: f.orderId, actorUserId: f.customerId, type: 'ITEM_MISSING', preference: 'REFUND', components: [{ kind: 'ITEM', orderItemId: f.itemId, quantity: 1 }], requestId: 'c-a', appEnv: 'local' })
    await expect(openItemClaim(testDb, { orderId: f.orderId, actorUserId: f.customerId, type: 'ITEM_WRONG', preference: 'REFUND', components: [{ kind: 'ITEM', orderItemId: f.itemId, quantity: 1 }], requestId: 'c-b', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'INCIDENT_ALREADY_ACTIVE' })
  })

  it('replays the exact open after progression and rejects changed intent with the same key', async () => {
    const f = await makeDeliveredOrder({ approvedPayment: true })
    const input = {
      orderId: f.orderId, actorUserId: f.customerId, type: 'ITEM_MISSING' as const,
      preference: 'REFUND' as const,
      components: [{ kind: 'ITEM' as const, orderItemId: f.itemId, quantity: 1 }],
      requestId: 'claim-replay', appEnv: 'local' as const,
    }
    const first = await openItemClaim(testDb, input)
    await storeRespondClaim(testDb, {
      orderId: f.orderId, incidentId: first.incident.id, storeUserId: f.storeOwnerId,
      decision: 'CONTEST', requestId: 'store-progress',
    })
    const replay = await openItemClaim(testDb, input)
    expect(replay.incident.id).toBe(first.incident.id)
    expect(replay.incident.state).toBe('AWAITING_ADMIN')
    await expect(openItemClaim(testDb, { ...input, preference: 'REDELIVERY' }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' })
  })
})

describe('storeRespondClaim', () => {
  it('enqueues an exact partial refund and a Store-funded debit for an approved online payment', async () => {
    const f = await makeDeliveredOrder({ approvedPayment: true })
    const { incident } = await openItemClaim(testDb, { orderId: f.orderId, actorUserId: f.customerId, type: 'ITEM_MISSING', preference: 'REFUND', components: [{ kind: 'ITEM', orderItemId: f.itemId, quantity: 1 }], requestId: 'c1', appEnv: 'local' })
    const result = await storeRespondClaim(testDb, { orderId: f.orderId, incidentId: incident.id, storeUserId: f.storeOwnerId, decision: 'REFUND_EXACT', requestId: 'r1' })
    expect(result.incident.state).toBe('FINANCIAL_PROCESSING')
    const ops = await testDb.select().from(paymentOperations)
    expect(ops).toHaveLength(1)
    expect(ops[0]!.type).toBe('REFUND_PARTIAL')
    expect(ops[0]!.amountCents).toBe(1000)
    expect(ops[0]!.businessKey).toBe(`incident-refund:${incident.id}`)
    const ledger = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, f.orderId))
    const refund = ledger.find((l) => l.type === 'STORE_ITEM_REFUND_DEBIT')
    expect(refund?.amountCents).toBe(-1000)
  })

  it('blocks a monetary refund for a CASH order', async () => {
    const f = await makeDeliveredOrder({ paymentMethod: 'CASH' })
    const { incident } = await openItemClaim(testDb, { orderId: f.orderId, actorUserId: f.customerId, type: 'ITEM_MISSING', preference: 'REFUND', components: [{ kind: 'ITEM', orderItemId: f.itemId, quantity: 1 }], requestId: 'c2', appEnv: 'local' })
    await expect(storeRespondClaim(testDb, { orderId: f.orderId, incidentId: incident.id, storeUserId: f.storeOwnerId, decision: 'REFUND_EXACT', requestId: 'r2' }))
      .rejects.toMatchObject({ code: 'REFUND_NOT_AVAILABLE_FOR_TENDER' })
  })

  it('routes CONTEST to ADMIN and START_CORRECTION into correction', async () => {
    const contest = await makeDeliveredOrder({ approvedPayment: true })
    const c = await openItemClaim(testDb, { orderId: contest.orderId, actorUserId: contest.customerId, type: 'ITEM_WRONG', preference: 'REFUND', components: [{ kind: 'ITEM', orderItemId: contest.itemId, quantity: 1 }], requestId: 'c3', appEnv: 'local' })
    const contested = await storeRespondClaim(testDb, { orderId: contest.orderId, incidentId: c.incident.id, storeUserId: contest.storeOwnerId, decision: 'CONTEST', requestId: 'r3' })
    expect(contested.incident.state).toBe('AWAITING_ADMIN')

    const corr = await makeDeliveredOrder({ approvedPayment: true })
    const c2 = await openItemClaim(testDb, { orderId: corr.orderId, actorUserId: corr.customerId, type: 'ITEM_WRONG', preference: 'REDELIVERY', components: [{ kind: 'ITEM', orderItemId: corr.itemId, quantity: 1 }], requestId: 'c4', appEnv: 'local' })
    const corrected = await storeRespondClaim(testDb, { orderId: corr.orderId, incidentId: c2.incident.id, storeUserId: corr.storeOwnerId, decision: 'START_CORRECTION', requestId: 'r4' })
    expect(corrected.incident.state).toBe('IN_CORRECTION')
  })

  it('is idempotent on replay of the same request key', async () => {
    const f = await makeDeliveredOrder({ approvedPayment: true })
    const { incident } = await openItemClaim(testDb, { orderId: f.orderId, actorUserId: f.customerId, type: 'ITEM_MISSING', preference: 'REFUND', components: [{ kind: 'ITEM', orderItemId: f.itemId, quantity: 1 }], requestId: 'c5', appEnv: 'local' })
    await storeRespondClaim(testDb, { orderId: f.orderId, incidentId: incident.id, storeUserId: f.storeOwnerId, decision: 'REFUND_EXACT', requestId: 'r5' })
    const replay = await storeRespondClaim(testDb, { orderId: f.orderId, incidentId: incident.id, storeUserId: f.storeOwnerId, decision: 'REFUND_EXACT', requestId: 'r5' })
    expect(replay.replayed).toBe(true)
    expect(await testDb.select().from(paymentOperations)).toHaveLength(1)
  })
})

describe('dispute and timeout', () => {
  it('customer dispute and store-response timeout both escalate to ADMIN', async () => {
    const f = await makeDeliveredOrder({ approvedPayment: true })
    const { incident } = await openItemClaim(testDb, { orderId: f.orderId, actorUserId: f.customerId, type: 'ITEM_MISSING', preference: 'REFUND', components: [{ kind: 'ITEM', orderItemId: f.itemId, quantity: 1 }], requestId: 'c6', appEnv: 'local' })
    const timedOut = await escalateStoreResponseTimeout(testDb, incident.id)
    expect(timedOut?.state).toBe('AWAITING_ADMIN')
    expect((await testDb.select().from(orderIncidentEvents).where(eq(orderIncidentEvents.incidentId, incident.id)))
      .some((event) => event.code === 'STORE_RESPONSE_TIMEOUT')).toBe(true)

    const correction = await makeDeliveredOrder({ approvedPayment: true })
    const opened = await openItemClaim(testDb, { orderId: correction.orderId, actorUserId: correction.customerId, type: 'ITEM_WRONG', preference: 'REDELIVERY', components: [{ kind: 'ITEM', orderItemId: correction.itemId, quantity: 1 }], requestId: 'c7', appEnv: 'local' })
    await storeRespondClaim(testDb, { orderId: correction.orderId, incidentId: opened.incident.id, storeUserId: correction.storeOwnerId, decision: 'START_CORRECTION', requestId: 'r7' })
    const disputed = await disputeClaim(testDb, { orderId: correction.orderId, incidentId: opened.incident.id, customerUserId: correction.customerId, requestId: 'd1' })
    expect(disputed.incident.state).toBe('AWAITING_ADMIN')
    // Proceeds remain held throughout the dispute.
    expect(disputed.incident.holdsStoreProceeds).toBe(true)
  })

  it('ADMIN exact refund uses the frozen value and debits the Store exactly once', async () => {
    const f = await makeDeliveredOrder({ approvedPayment: true })
    const { incident } = await openItemClaim(testDb, {
      orderId: f.orderId, actorUserId: f.customerId, type: 'ITEM_MISSING', preference: 'REFUND',
      components: [{ kind: 'ITEM', orderItemId: f.itemId, quantity: 1 }], requestId: 'admin-refund-claim', appEnv: 'local',
    })
    await storeRespondClaim(testDb, {
      orderId: f.orderId, incidentId: incident.id, storeUserId: f.storeOwnerId,
      decision: 'CONTEST', requestId: 'admin-refund-contest',
    })
    const admin = await createVerifiedTestUser({
      name: 'Admin', email: `claim-admin-${crypto.randomUUID()}@t.local`, role: 'ADMIN',
    })
    const input = {
      incidentId: incident.id, adminUserId: admin.id, command: 'REFUND_EXACT' as const,
      responsibility: 'STORE' as const, note: 'revisão administrativa', requestId: 'admin-refund-decision',
    }
    const first = await adminResolveIncident(testDb, input)
    expect(first).toMatchObject({ refundable: 1000, incident: { state: 'FINANCIAL_PROCESSING' } })
    expect((await testDb.select().from(paymentOperations)).map((row) => row.amountCents)).toEqual([1000])
    expect((await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, f.orderId)))
      .filter((row) => row.type === 'STORE_ITEM_REFUND_DEBIT').map((row) => row.amountCents)).toEqual([-1000])
  })
})
