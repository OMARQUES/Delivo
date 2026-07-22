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
import { customerAddresses, ledgerEntries, orders, stores } from '../src/db/schema'
import {
  driverDecideAddressChange,
  proposeAddressChange,
  replaceAddressChange,
} from '../src/services/delayed-address-change.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function setup(opts: { withDriver?: boolean; eligibleMsAgo?: number } = {}) {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  await testDb.update(stores).set({
    deliveryFeeMode: 'DISTANCE', deliveryPerKmCents: 100, deliveryMinFeeCents: 300, deliveryMaxKm: 10,
  }).where(eq(stores.id, store.id))
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  const driver = opts.withDriver ? await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' }) : null
  const eligible = new Date(Date.now() - (opts.eligibleMsAgo ?? 60_000))
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId: customer.id, driverId: driver?.id ?? null, status: driver ? 'OUT_FOR_DELIVERY' : 'READY',
    fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE', subtotalCents: 2000, deliveryFeeCents: 300, totalCents: 2300,
    idempotencyKey: crypto.randomUUID(), lateCancellationEligibleAt: eligible,
    driverAssignmentPayCents: driver ? 300 : null,
    communicationDriverGeneration: driver ? crypto.randomUUID() : null,
  }).returning()
  const near = await addressFor(customer.id, -23.51, -46.61)
  const far = await addressFor(customer.id, -24.6, -47.7)
  return { store, customer, driver, order: order!, near, far }
}
async function addressFor(userId: string, lat: number, lng: number) {
  const [a] = await testDb.insert(customerAddresses).values({ userId, addressText: 'Rua Nova', lat, lng }).returning()
  return a!
}

describe('proposeAddressChange', () => {
  it('applies immediately when no Driver is assigned', async () => {
    const f = await setup()
    const { applied, proposal } = await proposeAddressChange(testDb, { orderId: f.order.id, customerUserId: f.customer.id, addressId: f.near.id, requestId: 'rc-1', appEnv: 'local' })
    expect(applied).toBe(true)
    expect(proposal.status).toBe('COMPLETED')
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.addressLat).toBeCloseTo(-23.51)
    const replay = await proposeAddressChange(testDb, {
      orderId: f.order.id, customerUserId: f.customer.id, addressId: f.near.id,
      requestId: 'rc-1', appEnv: 'local',
    })
    expect(replay.proposal.id).toBe(proposal.id)
    expect(replay.applied).toBe(true)
    await expect(proposeAddressChange(testDb, {
      orderId: f.order.id, customerUserId: f.customer.id, addressId: f.far.id,
      requestId: 'rc-1', appEnv: 'local',
    })).rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' })
  })

  it('rejects before eligibility and for an unserviceable address', async () => {
    const notYet = await setup({ eligibleMsAgo: -60_000 })
    await expect(proposeAddressChange(testDb, { orderId: notYet.order.id, customerUserId: notYet.customer.id, addressId: notYet.near.id, requestId: 'rc-early', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'INCIDENT_NOT_ALLOWED' })
    const f = await setup()
    await expect(proposeAddressChange(testDb, { orderId: f.order.id, customerUserId: f.customer.id, addressId: f.far.id, requestId: 'rc-far', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'ADDRESS_NOT_SERVICEABLE' })
  })

  it('creates a pending proposal for an assigned Driver and never lowers promised pay', async () => {
    const f = await setup({ withDriver: true })
    const { applied, proposal } = await proposeAddressChange(testDb, { orderId: f.order.id, customerUserId: f.customer.id, addressId: f.near.id, requestId: 'rc-2', appEnv: 'local' })
    expect(applied).toBe(false)
    expect(proposal.status).toBe('PENDING')
    expect(proposal.proposedDriverPayCents!).toBeGreaterThanOrEqual(300)
  })

  it('allows only one pending proposal, replaced by the newest', async () => {
    const f = await setup({ withDriver: true })
    await proposeAddressChange(testDb, { orderId: f.order.id, customerUserId: f.customer.id, addressId: f.near.id, requestId: 'rc-3', appEnv: 'local' })
    await expect(proposeAddressChange(testDb, { orderId: f.order.id, customerUserId: f.customer.id, addressId: f.near.id, requestId: 'rc-3b', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'ROUTE_PROPOSAL_STALE' })
    const replaced = await replaceAddressChange(testDb, { orderId: f.order.id, customerUserId: f.customer.id, addressId: f.near.id, requestId: 'rc-3c', appEnv: 'local' })
    expect(replaced.proposal.status).toBe('PENDING')
    expect(replaced.proposal.version).toBe(2)
    const replay = await replaceAddressChange(testDb, { orderId: f.order.id, customerUserId: f.customer.id, addressId: f.near.id, requestId: 'rc-3c', appEnv: 'local' })
    expect(replay.proposal.id).toBe(replaced.proposal.id)
  })
})

describe('driverDecideAddressChange', () => {
  it('applies the change and records the Store-funded delta on accept', async () => {
    const f = await setup({ withDriver: true })
    const { proposal } = await proposeAddressChange(testDb, { orderId: f.order.id, customerUserId: f.customer.id, addressId: f.near.id, requestId: 'rc-4', appEnv: 'local' })
    const decided = await driverDecideAddressChange(testDb, { proposalId: proposal.id, driverUserId: f.driver!.id, accept: true, requestId: 'd-1' })
    expect(decided.applied).toBe(true)
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.addressLat).toBeCloseTo(-23.51)
    const ledger = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, f.order.id))
    // A pay increase, if any, is Store-funded (paired driver credit + store debit).
    const driverCredit = ledger.find((l) => l.type === 'DRIVER_CORRECTION_DELIVERY_CREDIT')
    const storeDebit = ledger.find((l) => l.type === 'STORE_CORRECTION_DELIVERY_DEBIT')
    if (driverCredit) {
      expect(storeDebit).toBeTruthy()
      expect(driverCredit.amountCents + storeDebit!.amountCents).toBe(0)
    }
    const replay = await driverDecideAddressChange(testDb, {
      proposalId: proposal.id, driverUserId: f.driver!.id, accept: true, requestId: 'd-1',
    })
    expect(replay.proposal.id).toBe(proposal.id)
    await expect(driverDecideAddressChange(testDb, {
      proposalId: proposal.id, driverUserId: f.driver!.id, accept: false, requestId: 'd-1',
    })).rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' })
  })

  it('treats refusal as no change', async () => {
    const f = await setup({ withDriver: true })
    const { proposal } = await proposeAddressChange(testDb, { orderId: f.order.id, customerUserId: f.customer.id, addressId: f.near.id, requestId: 'rc-5', appEnv: 'local' })
    const decided = await driverDecideAddressChange(testDb, { proposalId: proposal.id, driverUserId: f.driver!.id, accept: false, requestId: 'd-2' })
    expect(decided.proposal.status).toBe('REFUSED')
    const replay = await driverDecideAddressChange(testDb, { proposalId: proposal.id, driverUserId: f.driver!.id, accept: false, requestId: 'd-2' })
    expect(replay.proposal.status).toBe('REFUSED')
  })
})
