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
  incidentFulfillmentItems,
  incidentFulfillmentRuns,
  customerAddresses,
  drivers,
  ledgerEntries,
  orderConversations,
  orderIncidents,
  orderItems,
  orderItemOptions,
  orders,
  stores,
} from '../src/db/schema'
import { openItemClaim, storeRespondClaim } from '../src/services/item-claim.service'
import { deriveCustomerHandoffCode } from '../src/security/handoff-crypto'
import {
  assignCorrectionRun,
  arriveCorrectionCustomer,
  arriveCorrectionStore,
  createCorrectionRun,
  completeCorrectionWithCode,
  completeCorrectionCustomerPickupWithCode,
  failCorrectionRun,
  listDriverCorrectionRuns,
  listAssignedDriverCorrectionRuns,
  proactiveCorrection,
  proposeCorrectionAddress,
  refuseCorrectionRun,
  releaseCorrectionRun,
} from '../src/services/incident-fulfillment.service'
import {
  consumePickupQr,
  getDriverCorrectionPickupProof,
  getStoreCorrectionPickupProof,
  storeConfirmCorrectionPickupProof,
} from '../src/services/pickup-handoff.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function setupInCorrection() {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  await testDb.update(stores).set({ deliveryFeeMode: 'DISTANCE', deliveryPerKmCents: 100, deliveryMinFeeCents: 300, deliveryMaxKm: 20 }).where(eq(stores.id, store.id))
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId: customer.id, status: 'DELIVERED', fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
    addressText: 'Rua Cliente', addressLat: -23.52, addressLng: -46.62,
    postDeliveryClaimDeadlineAt: new Date(Date.now() + 600_000), postDeliveryClaimWindowMinutes: 10,
  }).returning()
  const [item] = await testDb.insert(orderItems).values({ orderId: order!.id, nameSnapshot: 'Burger', quantity: 2, unitPriceCents: 1000, totalCents: 2000 }).returning()
  const { incident } = await openItemClaim(testDb, { orderId: order!.id, actorUserId: customer.id, type: 'ITEM_WRONG', preference: 'REDELIVERY', components: [{ kind: 'ITEM', orderItemId: item!.id, quantity: 1 }], requestId: 'claim-1', appEnv: 'local' })
  await storeRespondClaim(testDb, { orderId: order!.id, incidentId: incident.id, storeUserId: store.ownerUserId, decision: 'START_CORRECTION', requestId: 'resp-1' })
  return { store, customer, order: order!, item: item!, incidentId: incident.id }
}

async function collectCorrectionAtStore(input: {
  runId: string
  driverId: string
  storeId: string
  storeOwnerId: string
}) {
  const [store] = await testDb.select({ lat: stores.lat, lng: stores.lng })
    .from(stores).where(eq(stores.id, input.storeId))
  await arriveCorrectionStore(testDb, {
    runId: input.runId,
    driverUserId: input.driverId,
    location: {
      lat: store!.lat,
      lng: store!.lng,
      accuracyM: 5,
      sampleTimestamp: new Date().toISOString(),
    },
    requestId: `arrive-store-${input.runId}`,
    enforced: true,
  })
  return storeConfirmCorrectionPickupProof(
    testDb,
    input.storeId,
    input.runId,
    'CLICK',
    input.storeOwnerId,
  )
}

async function arriveCorrectionDestination(input: {
  runId: string
  driverId: string
  order: typeof orders.$inferSelect
}) {
  await arriveCorrectionCustomer(testDb, {
    runId: input.runId,
    driverUserId: input.driverId,
    location: {
      lat: input.order.addressLat!,
      lng: input.order.addressLng!,
      accuracyM: 5,
      sampleTimestamp: new Date().toISOString(),
    },
    requestId: `arrive-customer-${input.runId}`,
    enforced: true,
  })
}

describe('createCorrectionRun', () => {
  it('lets the Customer propose only an owned, serviceable alternative before the run freezes its destination', async () => {
    const f = await setupInCorrection()
    const [address] = await testDb.insert(customerAddresses).values({
      userId: f.customer.id, label: 'Trabalho', addressText: 'Rua Alternativa',
      lat: -23.53, lng: -46.63,
    }).returning()
    const request = {
      orderId: f.order.id, incidentId: f.incidentId, customerUserId: f.customer.id,
      addressId: address!.id, requestId: 'correction-address-1',
    }
    await expect(proposeCorrectionAddress(testDb, request)).resolves.toMatchObject({
      addressId: address!.id, replayed: false,
    })
    await expect(proposeCorrectionAddress(testDb, request)).resolves.toMatchObject({
      addressId: address!.id, replayed: true,
    })
    const [saved] = await testDb.select().from(orderIncidents).where(eq(orderIncidents.id, f.incidentId))
    expect(saved!.correctionAddressId).toBe(address!.id)

    const outsider = await createVerifiedTestUser({
      name: 'Outro', email: `other-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER',
    })
    const [foreign] = await testDb.insert(customerAddresses).values({
      userId: outsider.id, addressText: 'Rua de Outro', lat: -23.53, lng: -46.63,
    }).returning()
    await expect(proposeCorrectionAddress(testDb, {
      ...request, addressId: foreign!.id, requestId: 'correction-address-foreign',
    })).rejects.toMatchObject({ code: 'INCIDENT_NOT_ALLOWED' })

    const run = await createCorrectionRun(testDb, {
      orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId,
      pickupMode: 'STORE_PICKUP', destinationAddressId: address!.id,
      dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }],
      requestId: 'run-alternative-address',
    })
    expect(run.payCents).toBeGreaterThan(0)
    await expect(proposeCorrectionAddress(testDb, {
      ...request, requestId: 'correction-address-after-run',
    })).rejects.toMatchObject({ code: 'RECOVERY_PATH_FROZEN' })
  })

  it('validates the manifest against the original snapshot and keeps one commercial order', async () => {
    const f = await setupInCorrection()
    await expect(createCorrectionRun(testDb, {
      orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP',
      dispatchTarget: 'GENERAL', manifest: [{ orderItemId: crypto.randomUUID(), quantity: 1 }], requestId: 'run-bad',
    })).rejects.toMatchObject({ code: 'CLAIM_COMPONENT_INVALID' })

    const run = await createCorrectionRun(testDb, {
      orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP',
      dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-1',
    })
    expect(run.kind).toBe('CORRECTIVE')
    expect(run.payCents).toBeGreaterThan(0)
    const items = await testDb.select().from(incidentFulfillmentItems).where(eq(incidentFulfillmentItems.runId, run.id))
    expect(items).toHaveLength(1)
    expect(items[0]!.nameSnapshot).toBe('Burger')
    // No synthetic customer order was created.
    expect(await testDb.select().from(orders)).toHaveLength(1)
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.activeRecoveryRunId).toBe(run.id)

    const replay = await createCorrectionRun(testDb, {
      orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP',
      dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-1',
    })
    expect(replay.id).toBe(run.id)
    await expect(createCorrectionRun(testDb, {
      orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP',
      dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 2 }], requestId: 'run-1',
    })).rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' })
  })

  it('supports an option-only manifest from the original snapshot and rejects cross-item options', async () => {
    const f = await setupInCorrection()
    const [option] = await testDb.insert(orderItemOptions).values({
      orderItemId: f.item.id, label: 'Extra: Bacon', priceCents: 300,
    }).returning()
    const run = await createCorrectionRun(testDb, {
      orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId,
      pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL',
      manifest: [{ orderItemId: f.item.id, orderItemOptionId: option!.id, quantity: 1 }],
      requestId: 'run-option-only',
    })
    const [saved] = await testDb.select().from(incidentFulfillmentItems).where(eq(incidentFulfillmentItems.runId, run.id))
    expect(saved).toMatchObject({
      orderItemId: f.item.id, orderItemOptionId: option!.id,
      nameSnapshot: 'Burger: Extra: Bacon', unitValueCents: 300,
    })

    await failCorrectionRun(testDb, { runId: run.id })
    const [otherItem] = await testDb.insert(orderItems).values({
      orderId: f.order.id, nameSnapshot: 'Batata', quantity: 1, unitPriceCents: 500, totalCents: 500,
    }).returning()
    await expect(createCorrectionRun(testDb, {
      orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId,
      pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL',
      manifest: [{ orderItemId: otherItem!.id, orderItemOptionId: option!.id, quantity: 1 }],
      requestId: 'run-cross-option',
    })).rejects.toMatchObject({ code: 'CLAIM_COMPONENT_INVALID' })
  })

  it('freezes a second concurrent correction (recovery path frozen)', async () => {
    const f = await setupInCorrection()
    await createCorrectionRun(testDb, { orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-a' })
    await expect(createCorrectionRun(testDb, { orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-b' }))
      .rejects.toMatchObject({ code: 'RECOVERY_PATH_FROZEN' })
  })
})

describe('correction completion and failure', () => {
  it('persists refusal, hides the offer, and blocks later acceptance', async () => {
    const f = await setupInCorrection()
    const driver = await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER', status: 'ACTIVE' })
    await testDb.insert(drivers).values({ userId: driver.id, isAvailable: true })
    const run = await createCorrectionRun(testDb, {
      orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId,
      pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-refuse',
    })

    await expect(refuseCorrectionRun(testDb, { runId: run.id, driverUserId: driver.id, requestId: 'refuse-correction' }))
      .resolves.toEqual({ runId: run.id, status: 'REFUSED' })
    await expect(refuseCorrectionRun(testDb, { runId: run.id, driverUserId: driver.id, requestId: 'refuse-correction' }))
      .resolves.toEqual({ runId: run.id, status: 'REFUSED' })
    expect(await listDriverCorrectionRuns(testDb, driver.id)).toEqual([])
    await expect(assignCorrectionRun(testDb, { runId: run.id, driverUserId: driver.id, requestId: 'accept-after-refusal' }))
      .rejects.toMatchObject({ code: 'INCIDENT_NOT_ALLOWED' })
  })

  it('exposes an explicit correction resource and requires Store pickup before delivery', async () => {
    const f = await setupInCorrection()
    const driver = await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER', status: 'ACTIVE' })
    await testDb.insert(drivers).values({ userId: driver.id, isAvailable: true })
    const run = await createCorrectionRun(testDb, { orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-opportunity' })

    expect(await listDriverCorrectionRuns(testDb, driver.id)).toEqual([expect.objectContaining({
      resourceKind: 'CORRECTION_RUN', runId: run.id, status: 'PENDING', assignedToMe: false,
    })])
    await assignCorrectionRun(testDb, { runId: run.id, driverUserId: driver.id, requestId: 'accept-opportunity' })
    expect(await listDriverCorrectionRuns(testDb, driver.id)).toEqual([])
    expect(await listAssignedDriverCorrectionRuns(testDb, driver.id)).toEqual([
      expect.objectContaining({ runId: run.id, status: 'ASSIGNED', assignedToMe: true }),
    ])
    await collectCorrectionAtStore({
      runId: run.id, driverId: driver.id, storeId: f.store.id, storeOwnerId: f.store.ownerUserId,
    })
    const [picked] = await testDb.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, run.id))
    expect(picked!.status).toBe('PICKED_UP')
  })

  it('completes a corrective delivery only with the Customer current code', async () => {
    const f = await setupInCorrection()
    const driver = await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER', status: 'ACTIVE' })
    await testDb.insert(drivers).values({ userId: driver.id, isAvailable: true })
    const run = await createCorrectionRun(testDb, { orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-code' })
    await assignCorrectionRun(testDb, { runId: run.id, driverUserId: driver.id, requestId: 'accept-code' })
    const secret = new Uint8Array(32).fill(7)
    const code = await deriveCustomerHandoffCode(secret, { customerId: f.customer.id, orderId: f.order.id, mode: 'FIXED', version: 1 })
    await expect(completeCorrectionWithCode(testDb, {
      runId: run.id, driverUserId: driver.id, submittedCode: code, secret,
      now: new Date(), requestId: 'complete-before-arrival',
    })).rejects.toMatchObject({ code: 'INCIDENT_STATE_CHANGED' })
    await collectCorrectionAtStore({
      runId: run.id, driverId: driver.id, storeId: f.store.id, storeOwnerId: f.store.ownerUserId,
    })
    await expect(completeCorrectionWithCode(testDb, {
      runId: run.id, driverUserId: driver.id, submittedCode: code, secret,
      now: new Date(), requestId: 'complete-before-customer-arrival',
    })).rejects.toMatchObject({ code: 'INCIDENT_STATE_CHANGED' })
    await arriveCorrectionDestination({ runId: run.id, driverId: driver.id, order: f.order })

    expect(await completeCorrectionWithCode(testDb, { runId: run.id, driverUserId: driver.id, submittedCode: '000000', secret, now: new Date(), requestId: 'complete-wrong' }))
      .toMatchObject({ result: 'INVALID_OR_LOCKED' })
    expect(await completeCorrectionWithCode(testDb, { runId: run.id, driverUserId: driver.id, submittedCode: code, secret, now: new Date(), requestId: 'complete-right' }))
      .toMatchObject({ result: 'COMPLETED' })
    expect(await completeCorrectionWithCode(testDb, { runId: run.id, driverUserId: driver.id, submittedCode: code, secret, now: new Date(), requestId: 'complete-right' }))
      .toMatchObject({ result: 'COMPLETED' })
    const [incident] = await testDb.select().from(orderIncidents).where(eq(orderIncidents.id, f.incidentId))
    expect(incident!.outcome).toBe('REDELIVERED')
  })

  it('releases before custody idempotently and invalidates the old Driver assignment', async () => {
    const f = await setupInCorrection()
    const driver = await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER', status: 'ACTIVE' })
    await testDb.insert(drivers).values({ userId: driver.id, isAvailable: true })
    const run = await createCorrectionRun(testDb, {
      orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId,
      pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL',
      manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-release',
    })
    await assignCorrectionRun(testDb, { runId: run.id, driverUserId: driver.id, requestId: 'accept-release' })
    const first = await releaseCorrectionRun(testDb, { runId: run.id, driverUserId: driver.id, requestId: 'release-1' })
    expect(first).toMatchObject({
      status: 'PENDING', assignedDriverId: null, assignmentGeneration: null,
      pickupConfirmationModeSnapshot: null,
    })
    await expect(releaseCorrectionRun(testDb, {
      runId: run.id, driverUserId: driver.id, requestId: 'release-1',
    })).resolves.toMatchObject({ status: 'PENDING', assignedDriverId: null })
    await expect(assignCorrectionRun(testDb, {
      runId: run.id, driverUserId: driver.id, requestId: 'reaccept-release',
    })).rejects.toMatchObject({ code: 'INCIDENT_NOT_ALLOWED' })
  })

  it('uses a one-time run-scoped QR only after Store arrival', async () => {
    const f = await setupInCorrection()
    await testDb.update(stores).set({ pickupConfirmationMode: 'QR' }).where(eq(stores.id, f.store.id))
    const driver = await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER', status: 'ACTIVE' })
    await testDb.insert(drivers).values({ userId: driver.id, isAvailable: true })
    const run = await createCorrectionRun(testDb, {
      orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId,
      pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL',
      manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-qr',
    })
    await assignCorrectionRun(testDb, { runId: run.id, driverUserId: driver.id, requestId: 'accept-qr' })
    const secret = new Uint8Array(32).fill(3)
    await expect(getStoreCorrectionPickupProof(testDb, f.store.id, run.id, secret, new Date()))
      .rejects.toMatchObject({ status: 409 })
    await expect(getStoreCorrectionPickupProof(testDb, crypto.randomUUID(), run.id, secret, new Date()))
      .rejects.toMatchObject({ status: 404 })
    const otherDriver = await createVerifiedTestUser({
      name: 'Outro entregador',
      email: `other-${crypto.randomUUID()}@t.local`,
      role: 'DRIVER',
      status: 'ACTIVE',
    })
    await testDb.insert(drivers).values({ userId: otherDriver.id, isAvailable: true })
    await expect(arriveCorrectionStore(testDb, {
      runId: run.id,
      driverUserId: otherDriver.id,
      location: { lat: -23.5, lng: -46.6, accuracyM: 5, sampleTimestamp: new Date().toISOString() },
      requestId: 'cross-driver-arrival',
      enforced: true,
    })).rejects.toMatchObject({ code: 'INCIDENT_NOT_ALLOWED' })
    await expect(arriveCorrectionStore(testDb, {
      runId: run.id,
      driverUserId: driver.id,
      location: { lat: -22.5, lng: -45.6, accuracyM: 5, sampleTimestamp: new Date().toISOString() },
      requestId: 'out-of-range-arrival',
      enforced: true,
    })).rejects.toMatchObject({ code: 'LOCATION_OUT_OF_RANGE' })
    await arriveCorrectionStore(testDb, {
      runId: run.id, driverUserId: driver.id,
      location: { lat: -23.5, lng: -46.6, accuracyM: 5, sampleTimestamp: new Date().toISOString() },
      requestId: 'arrive-store-qr', enforced: true,
    })
    await expect(getDriverCorrectionPickupProof(testDb, driver.id, run.id, secret))
      .resolves.toMatchObject({ mode: 'QR', requiresQrScan: true })
    const proof = await getStoreCorrectionPickupProof(testDb, f.store.id, run.id, secret, new Date())
    expect(proof.qrToken).toBeTruthy()
    await expect(consumePickupQr(testDb, driver.id, proof.qrToken!, secret, new Date()))
      .resolves.toEqual({ resource: 'CORRECTION_RUN', collected: 1 })
    await expect(consumePickupQr(testDb, driver.id, proof.qrToken!, secret, new Date()))
      .rejects.toMatchObject({ status: 409 })
  })

  it('isolates code-attempt lockouts between corrective runs of the same order', async () => {
    const f = await setupInCorrection()
    const driver = await createVerifiedTestUser({
      name: 'Entregador',
      email: `d-${crypto.randomUUID()}@t.local`,
      role: 'DRIVER',
      status: 'ACTIVE',
    })
    await testDb.insert(drivers).values({ userId: driver.id, isAvailable: true })
    const secret = new Uint8Array(32).fill(5)
    const code = await deriveCustomerHandoffCode(secret, {
      customerId: f.customer.id,
      orderId: f.order.id,
      mode: 'FIXED',
      version: 1,
    })
    const first = await createCorrectionRun(testDb, {
      orderId: f.order.id,
      incidentId: f.incidentId,
      storeUserId: f.store.ownerUserId,
      pickupMode: 'STORE_PICKUP',
      dispatchTarget: 'GENERAL',
      manifest: [{ orderItemId: f.item.id, quantity: 1 }],
      requestId: 'run-attempt-lock-1',
    })
    await assignCorrectionRun(testDb, {
      runId: first.id,
      driverUserId: driver.id,
      requestId: 'accept-attempt-lock-1',
    })
    await collectCorrectionAtStore({
      runId: first.id,
      driverId: driver.id,
      storeId: f.store.id,
      storeOwnerId: f.store.ownerUserId,
    })
    await arriveCorrectionDestination({ runId: first.id, driverId: driver.id, order: f.order })
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await completeCorrectionWithCode(testDb, {
        runId: first.id,
        driverUserId: driver.id,
        submittedCode: '000000',
        secret,
        now: new Date(),
        requestId: `wrong-run-1-${attempt}`,
      })
    }
    await failCorrectionRun(testDb, { runId: first.id })

    const second = await createCorrectionRun(testDb, {
      orderId: f.order.id,
      incidentId: f.incidentId,
      storeUserId: f.store.ownerUserId,
      pickupMode: 'STORE_PICKUP',
      dispatchTarget: 'GENERAL',
      manifest: [{ orderItemId: f.item.id, quantity: 1 }],
      requestId: 'run-attempt-lock-2',
    })
    await assignCorrectionRun(testDb, {
      runId: second.id,
      driverUserId: driver.id,
      requestId: 'accept-attempt-lock-2',
    })
    await collectCorrectionAtStore({
      runId: second.id,
      driverId: driver.id,
      storeId: f.store.id,
      storeOwnerId: f.store.ownerUserId,
    })
    await arriveCorrectionDestination({ runId: second.id, driverId: driver.id, order: f.order })
    await expect(completeCorrectionWithCode(testDb, {
      runId: second.id,
      driverUserId: driver.id,
      submittedCode: code,
      secret,
      now: new Date(),
      requestId: 'right-run-2',
    })).resolves.toEqual({ result: 'COMPLETED' })
  })

  it('completes a corrective Customer pickup only with the current code', async () => {
    const f = await setupInCorrection()
    const run = await createCorrectionRun(testDb, {
      orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId,
      pickupMode: 'CUSTOMER_PICKUP', dispatchTarget: 'OWN', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-pickup',
    })
    const secret = new Uint8Array(32).fill(8)
    const code = await deriveCustomerHandoffCode(secret, { customerId: f.customer.id, orderId: f.order.id, mode: 'FIXED', version: 1 })

    expect(await completeCorrectionCustomerPickupWithCode(testDb, {
      runId: run.id, storeUserId: f.store.ownerUserId, submittedCode: '000000', secret, now: new Date(), requestId: 'pickup-wrong',
    })).toMatchObject({ result: 'INVALID_OR_LOCKED' })
    expect(await completeCorrectionCustomerPickupWithCode(testDb, {
      runId: run.id, storeUserId: f.store.ownerUserId, submittedCode: code, secret, now: new Date(), requestId: 'pickup-right',
    })).toMatchObject({ result: 'COMPLETED' })
    expect(await completeCorrectionCustomerPickupWithCode(testDb, {
      runId: run.id, storeUserId: f.store.ownerUserId, submittedCode: code, secret, now: new Date(), requestId: 'pickup-right',
    })).toMatchObject({ result: 'COMPLETED' })
  })

  it('closes the incident REDELIVERED with a Store-funded fee on completion', async () => {
    const f = await setupInCorrection()
    const driver = await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER', status: 'ACTIVE' })
    await testDb.insert(drivers).values({ userId: driver.id, isAvailable: true })
    const run = await createCorrectionRun(testDb, { orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-c' })
    await assignCorrectionRun(testDb, { runId: run.id, driverUserId: driver.id, requestId: 'accept-ledger' })
    await collectCorrectionAtStore({
      runId: run.id, driverId: driver.id, storeId: f.store.id, storeOwnerId: f.store.ownerUserId,
    })
    await arriveCorrectionDestination({ runId: run.id, driverId: driver.id, order: f.order })
    const secret = new Uint8Array(32).fill(9)
    const code = await deriveCustomerHandoffCode(secret, { customerId: f.customer.id, orderId: f.order.id, mode: 'FIXED', version: 1 })
    await completeCorrectionWithCode(testDb, { runId: run.id, driverUserId: driver.id, submittedCode: code, secret, now: new Date(), requestId: 'complete-ledger' })
    const [incident] = await testDb.select().from(orderIncidents).where(eq(orderIncidents.id, f.incidentId))
    expect(incident!.state).toBe('RESOLVED')
    expect(incident!.outcome).toBe('REDELIVERED')
    const ledger = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, f.order.id))
    const credit = ledger.find((l) => l.type === 'DRIVER_CORRECTION_DELIVERY_CREDIT')
    const debit = ledger.find((l) => l.type === 'STORE_CORRECTION_DELIVERY_DEBIT')
    expect(credit!.amountCents + debit!.amountCents).toBe(0)
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.activeRecoveryRunId).toBeNull()
  })

  it('keeps the incident open when a corrective leg fails', async () => {
    const f = await setupInCorrection()
    const run = await createCorrectionRun(testDb, { orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-d' })
    await failCorrectionRun(testDb, { runId: run.id })
    const [incident] = await testDb.select().from(orderIncidents).where(eq(orderIncidents.id, f.incidentId))
    expect(incident!.closedAt).toBeNull()
    expect(incident!.state).toBe('IN_CORRECTION')
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.activeRecoveryRunId).toBeNull()
    // Retry is allowed once the previous run cleared the recovery slot.
    const retry = await createCorrectionRun(testDb, { orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-e' })
    expect(retry.status).toBe('PENDING')
  })
})

describe('proactiveCorrection', () => {
  it('opens a Store-originated incident and run for an in-route order', async () => {
    const store = await createActiveStoreTestFixture({
      name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
      city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
      owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
    })
    await testDb.update(stores).set({ deliveryFeeMode: 'DISTANCE', deliveryPerKmCents: 100, deliveryMinFeeCents: 300, deliveryMaxKm: 20 }).where(eq(stores.id, store.id))
    const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
    const originalDriver = await createVerifiedTestUser({ name: 'Original', email: `od-${crypto.randomUUID()}@t.local`, role: 'DRIVER', status: 'ACTIVE' })
    const correctionDriver = await createVerifiedTestUser({ name: 'Correção', email: `cd-${crypto.randomUUID()}@t.local`, role: 'DRIVER', status: 'ACTIVE' })
    await testDb.insert(drivers).values([{ userId: originalDriver.id, isAvailable: false }, { userId: correctionDriver.id, isAvailable: true }])
    const originalGeneration = crypto.randomUUID()
    const [order] = await testDb.insert(orders).values({
      storeId: store.id, customerId: customer.id, driverId: originalDriver.id,
      status: 'OUT_FOR_DELIVERY', fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
      subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
      addressText: 'Rua Cliente', addressLat: -23.52, addressLng: -46.62,
      communicationDriverGeneration: originalGeneration,
    }).returning()
    await testDb.insert(orderConversations).values([
      { orderId: order!.id, kind: 'CUSTOMER_DRIVER', driverUserId: originalDriver.id, driverGeneration: originalGeneration, driverAccess: 'ACTIVE' },
      { orderId: order!.id, kind: 'STORE_DRIVER', driverUserId: originalDriver.id, driverGeneration: originalGeneration, driverAccess: 'ACTIVE' },
    ])
    const [item] = await testDb.insert(orderItems).values({ orderId: order!.id, nameSnapshot: 'Pizza', quantity: 1, unitPriceCents: 2000, totalCents: 2000 }).returning()
    const { incident, run } = await proactiveCorrection(testDb, {
      orderId: order!.id, storeUserId: store.ownerUserId, type: 'ITEM_DAMAGED', pickupMode: 'STORE_PICKUP',
      dispatchTarget: 'GENERAL', manifest: [{ orderItemId: item!.id, quantity: 1 }], requestId: 'proactive-1',
    })
    expect(incident.originRole).toBe('STORE')
    expect(incident.state).toBe('IN_CORRECTION')
    expect(run.kind).toBe('CORRECTIVE')
    await assignCorrectionRun(testDb, { runId: run.id, driverUserId: correctionDriver.id, requestId: 'proactive-accept' })
    const originalChannels = await testDb.select().from(orderConversations)
      .where(eq(orderConversations.orderId, order!.id))
    expect(originalChannels.filter((channel) => channel.driverUserId === originalDriver.id))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'CUSTOMER_DRIVER', driverAccess: 'ACTIVE' }),
        expect.objectContaining({ kind: 'STORE_DRIVER', driverAccess: 'ACTIVE' }),
      ]))
    expect(originalChannels.some((channel) => channel.driverUserId === correctionDriver.id)).toBe(false)
    expect((await testDb.select().from(orders).where(eq(orders.id, order!.id)))[0]!.communicationDriverGeneration)
      .toBe(originalGeneration)
    const replay = await proactiveCorrection(testDb, {
      orderId: order!.id, storeUserId: store.ownerUserId, type: 'ITEM_DAMAGED', pickupMode: 'STORE_PICKUP',
      dispatchTarget: 'GENERAL', manifest: [{ orderItemId: item!.id, quantity: 1 }], requestId: 'proactive-1',
    })
    expect(replay.incident.id).toBe(incident.id)
    expect(replay.run.id).toBe(run.id)
  })
})
