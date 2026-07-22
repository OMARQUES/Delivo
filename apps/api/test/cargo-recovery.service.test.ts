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
  deliveryBatches,
  drivers,
  incidentEvidence,
  incidentEvidenceAudit,
  incidentFulfillmentOrders,
  incidentFulfillmentRuns,
  ledgerEntries,
  orderIncidents,
  orders,
} from '../src/db/schema'
import {
  cannotContinue,
  openDamageIncident,
  storeRespondDamage,
  storeWaiveDamageReturn,
} from '../src/services/cargo-recovery.service'
import {
  acceptRescueRun,
  arriveRescue,
  getRescueTransferProof,
  listDriverRescueRuns,
  readRescueSourcePoint,
  refuseRescueRun,
  transferRescue,
} from '../src/services/rescue-transfer.service'
import { verifyAndCompleteCustomerHandoff } from '../src/services/handoff-completion.service'
import { deriveCustomerHandoffCode } from '../src/security/handoff-crypto'
import { confirmOrderReturn } from '../src/services/return.service'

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
    const replay = await cannotContinue(testDb, { orderId: f.order.id, driverUserId: f.driver.id, requestId: 'cc1', appEnv: 'local' })
    expect(replay.incident.id).toBe(result.incident.id)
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

    await confirmOrderReturn(testDb, ret.store.id, ret.order.id, ret.store.ownerUserId, 90)
    const [redispatchable] = await testDb.select().from(orders).where(eq(orders.id, ret.order.id))
    expect(redispatchable).toMatchObject({
      status: 'READY', driverId: null, returnPendingAt: null, returnedAt: null,
      returnTotalPayCents: null,
    })
    const [closed] = await testDb.select().from(orderIncidents).where(eq(orderIncidents.id, result.incident.id))
    expect(closed).toMatchObject({ state: 'RESOLVED', outcome: 'RETURNED' })
  })

  it('opens a rescue run on the rescue path and marks the recovery slot', async () => {
    const f = await makeOrder('OUT_FOR_DELIVERY')
    const result = await cannotContinue(testDb, { orderId: f.order.id, driverUserId: f.driver.id, recoveryMode: 'RESCUE', requestId: 'cc4', appEnv: 'local', location: { lat: -23.51, lng: -46.61, accuracyM: 10, sampleTimestamp: new Date().toISOString() } })
    expect(result.path).toBe('RESCUE')
    const runs = await testDb.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.incidentId, result.incident.id))
    expect(runs).toHaveLength(1)
    expect(runs[0]!.kind).toBe('RESCUE')
    expect(runs[0]!.status).toBe('PENDING')
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.activeRecoveryRunId).toBe(runs[0]!.id)
  })

  it('persists rescue refusal, hides the offer, and blocks later acceptance', async () => {
    const f = await makeOrder('OUT_FOR_DELIVERY')
    const sourceLocation = { lat: -23.51, lng: -46.61, accuracyM: 10, sampleTimestamp: new Date().toISOString() }
    const opened = await cannotContinue(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, recoveryMode: 'RESCUE',
      requestId: 'cc-refuse-rescue', appEnv: 'local', location: sourceLocation,
    })
    const rescuer = await createVerifiedTestUser({ name: 'Resgatador', email: `rr-${crypto.randomUUID()}@t.local`, role: 'DRIVER', status: 'ACTIVE' })
    await testDb.insert(drivers).values({ userId: rescuer.id, isAvailable: true })
    expect(await listDriverRescueRuns(testDb, rescuer.id)).toEqual([
      expect.objectContaining({ runId: opened.runId, assignedToMe: false }),
    ])

    await expect(refuseRescueRun(testDb, { runId: opened.runId!, driverUserId: rescuer.id, requestId: 'refuse-rescue' }))
      .resolves.toEqual({ runId: opened.runId, status: 'REFUSED' })
    await expect(refuseRescueRun(testDb, { runId: opened.runId!, driverUserId: rescuer.id, requestId: 'refuse-rescue' }))
      .resolves.toEqual({ runId: opened.runId, status: 'REFUSED' })
    expect(await listDriverRescueRuns(testDb, rescuer.id)).toEqual([])
    await expect(acceptRescueRun(testDb, {
      runId: opened.runId!, driverUserId: rescuer.id, appEnv: 'local', requestId: 'accept-after-refusal',
    })).rejects.toMatchObject({ code: 'INCIDENT_NOT_ALLOWED' })
  })

  it('transfers custody once with proximity + code, then pays rescuer and Store debit', async () => {
    const f = await makeOrder('OUT_FOR_DELIVERY')
    const sourceLocation = { lat: -23.51, lng: -46.61, accuracyM: 10, sampleTimestamp: new Date().toISOString() }
    const opened = await cannotContinue(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, recoveryMode: 'RESCUE', requestId: 'cc-rescue', appEnv: 'local', location: sourceLocation,
    })
    const [run] = await testDb.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.incidentId, opened.incident.id))
    expect(run).toBeTruthy()
    const rescuer = await createVerifiedTestUser({ name: 'Resgatador', email: `r-${crypto.randomUUID()}@t.local`, role: 'DRIVER', status: 'ACTIVE' })
    await testDb.insert(drivers).values({ userId: rescuer.id, isAvailable: true })
    const assigned = await acceptRescueRun(testDb, { runId: run!.id, driverUserId: rescuer.id, appEnv: 'local', requestId: 'accept-rescue-1' })
    expect(assigned.status).toBe('ASSIGNED')
    const proof = await getRescueTransferProof(testDb, { runId: run!.id, sourceDriverUserId: f.driver.id, secret: new Uint8Array(32).fill(7), requestId: 'proof-one' })
    await arriveRescue(testDb, { runId: run!.id, driverUserId: rescuer.id, location: sourceLocation, enforced: true, requestId: 'arrive-rescue-1' })
    const transferred = await transferRescue(testDb, { runId: run!.id, driverUserId: rescuer.id, code: proof.code, location: sourceLocation, secret: new Uint8Array(32).fill(7), enforced: true, requestId: 'transfer-1' })
    expect(transferred.status).toBe('PICKED_UP')
    await expect(transferRescue(testDb, { runId: run!.id, driverUserId: rescuer.id, code: proof.code, location: sourceLocation, secret: new Uint8Array(32).fill(7), enforced: true, requestId: 'transfer-2' })).rejects.toMatchObject({ code: 'CUSTODY_GENERATION_STALE' })
    const handoffSecret = new Uint8Array(32).fill(9)
    const handoffCode = await deriveCustomerHandoffCode(handoffSecret, { customerId: f.customer.id, orderId: f.order.id, mode: 'FIXED', version: 1 })
    const delivered = await verifyAndCompleteCustomerHandoff(testDb, {
      orderId: f.order.id, submittedCode: handoffCode, secret: handoffSecret, now: new Date(), purpose: 'DELIVERY', driverUserId: rescuer.id,
    })
    expect(delivered.result).toBe('COMPLETED')
    const ledger = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, f.order.id))
    expect(ledger.filter((entry) => entry.party === 'DRIVER' && entry.driverId === rescuer.id && entry.amountCents > 0)).toHaveLength(1)
    expect(ledger.some((entry) => entry.type === 'DRIVER_RESCUE_DELIVERY_CREDIT' && entry.driverId === rescuer.id)).toBe(true)
    expect(ledger.filter((entry) => entry.party === 'STORE' && entry.storeId === f.store.id && entry.amountCents < 0 && entry.type.includes('RESCUE'))).toHaveLength(1)
  })

  it('reveals the private source only to the assigned rescuer through an audited command', async () => {
    const f = await makeOrder('OUT_FOR_DELIVERY')
    const sourceLocation = { lat: -23.51, lng: -46.61, accuracyM: 10, sampleTimestamp: new Date().toISOString() }
    const opened = await cannotContinue(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, recoveryMode: 'RESCUE',
      requestId: 'private-source-open', appEnv: 'local', location: sourceLocation,
    })
    const rescuer = await createVerifiedTestUser({ name: 'Resgatador privado', email: `rp-${crypto.randomUUID()}@t.local`, role: 'DRIVER', status: 'ACTIVE' })
    const outsider = await createVerifiedTestUser({ name: 'Outro', email: `ro-${crypto.randomUUID()}@t.local`, role: 'DRIVER', status: 'ACTIVE' })
    await testDb.insert(drivers).values([{ userId: rescuer.id, isAvailable: true }, { userId: outsider.id, isAvailable: true }])
    await expect(readRescueSourcePoint(testDb, { runId: opened.runId!, actorUserId: rescuer.id, actorRole: 'DRIVER', requestId: 'source-before' }))
      .rejects.toMatchObject({ code: 'INCIDENT_NOT_ALLOWED' })
    await acceptRescueRun(testDb, { runId: opened.runId!, driverUserId: rescuer.id, appEnv: 'local', requestId: 'source-accept' })
    await expect(readRescueSourcePoint(testDb, { runId: opened.runId!, actorUserId: outsider.id, actorRole: 'DRIVER', requestId: 'source-outsider' }))
      .rejects.toMatchObject({ code: 'INCIDENT_NOT_ALLOWED' })
    await expect(readRescueSourcePoint(testDb, { runId: opened.runId!, actorUserId: rescuer.id, actorRole: 'DRIVER', requestId: 'source-assigned' }))
      .resolves.toEqual({ lat: sourceLocation.lat, lng: sourceLocation.lng })
  })

  it('rescues every intact nonterminal batch member with one transfer and settles each delivery once', async () => {
    const f = await makeOrder('OUT_FOR_DELIVERY')
    const [batch] = await testDb.insert(deliveryBatches).values({
      storeId: f.store.id, driverId: f.driver.id, status: 'COLLECTED', target: 'GENERAL',
    }).returning()
    const [second] = await testDb.insert(orders).values({
      storeId: f.store.id, customerId: f.customer.id, driverId: f.driver.id, batchId: batch!.id,
      status: 'OUT_FOR_DELIVERY', fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
      subtotalCents: 3000, deliveryFeeCents: 700, totalCents: 3700, idempotencyKey: crypto.randomUUID(),
      driverAssignmentMode: 'GENERAL_POOL', driverAssignmentPayCents: 700,
      addressLat: -23.52, addressLng: -46.62,
    }).returning()
    await testDb.update(orders).set({ batchId: batch!.id }).where(eq(orders.id, f.order.id))

    const sourceLocation = { lat: -23.51, lng: -46.61, accuracyM: 10, sampleTimestamp: new Date().toISOString() }
    const opened = await cannotContinue(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, recoveryMode: 'RESCUE',
      requestId: 'batch-rescue', appEnv: 'local', location: sourceLocation,
    })
    expect(opened.memberCount).toBe(2)
    const [run] = await testDb.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, opened.runId!))
    expect(run!.payCents).toBe(1200)
    expect(await testDb.select().from(incidentFulfillmentOrders).where(eq(incidentFulfillmentOrders.runId, run!.id))).toHaveLength(2)

    const rescuer = await createVerifiedTestUser({ name: 'Resgatador lote', email: `rb-${crypto.randomUUID()}@t.local`, role: 'DRIVER', status: 'ACTIVE' })
    await testDb.insert(drivers).values({ userId: rescuer.id, isAvailable: true })
    await acceptRescueRun(testDb, { runId: run!.id, driverUserId: rescuer.id, appEnv: 'local', requestId: 'accept-rescue-2' })
    const proof = await getRescueTransferProof(testDb, { runId: run!.id, sourceDriverUserId: f.driver.id, secret: new Uint8Array(32).fill(7), requestId: 'proof-batch' })
    await arriveRescue(testDb, { runId: run!.id, driverUserId: rescuer.id, location: sourceLocation, enforced: true, requestId: 'arrive-rescue-2' })
    const transferred = await transferRescue(testDb, {
      runId: run!.id, driverUserId: rescuer.id, code: proof.code, location: sourceLocation,
      secret: new Uint8Array(32).fill(7), enforced: true, requestId: 'batch-transfer',
    })
    expect(transferred.memberCount).toBe(2)
    const transferredOrders = await testDb.select().from(orders).where(eq(orders.batchId, batch!.id))
    expect(transferredOrders.every((order) => order.driverId === rescuer.id && order.activeRecoveryRunId === run!.id)).toBe(true)

    const handoffSecret = new Uint8Array(32).fill(9)
    for (const orderId of [f.order.id, second!.id]) {
      const code = await deriveCustomerHandoffCode(handoffSecret, { customerId: f.customer.id, orderId, mode: 'FIXED', version: 1 })
      await verifyAndCompleteCustomerHandoff(testDb, {
        orderId, submittedCode: code, secret: handoffSecret, now: new Date(), purpose: 'DELIVERY', driverUserId: rescuer.id,
      })
    }
    const [finished] = await testDb.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, run!.id))
    expect(finished!.status).toBe('COMPLETED')
    const memberships = await testDb.select().from(incidentFulfillmentOrders).where(eq(incidentFulfillmentOrders.runId, run!.id))
    expect(memberships.every((membership) => membership.legStatus === 'DELIVERED')).toBe(true)
    const incidents = await testDb.select().from(orderIncidents)
    expect(incidents).toHaveLength(2)
    expect(incidents.every((incident) => incident.outcome === 'RESCUED')).toBe(true)
    const rescueCredits = (await testDb.select().from(ledgerEntries))
      .filter((entry) => entry.type === 'DRIVER_RESCUE_DELIVERY_CREDIT')
    expect(rescueCredits.map((entry) => entry.amountCents).sort((a, b) => a - b)).toEqual([500, 700])
  })

  it('keeps a damaged batch member outside the shared rescue run', async () => {
    const f = await makeOrder('OUT_FOR_DELIVERY')
    const [batch] = await testDb.insert(deliveryBatches).values({
      storeId: f.store.id, driverId: f.driver.id, status: 'COLLECTED', target: 'GENERAL',
    }).returning()
    const [damaged] = await testDb.insert(orders).values({
      storeId: f.store.id, customerId: f.customer.id, driverId: f.driver.id, batchId: batch!.id,
      status: 'OUT_FOR_DELIVERY', fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
      subtotalCents: 1000, deliveryFeeCents: 400, totalCents: 1400, idempotencyKey: crypto.randomUUID(),
      driverAssignmentMode: 'GENERAL_POOL', driverAssignmentPayCents: 400,
      addressLat: -23.52, addressLng: -46.62,
    }).returning()
    await testDb.update(orders).set({ batchId: batch!.id }).where(eq(orders.id, f.order.id))
    await openDamageIncident(testDb, {
      orderId: damaged!.id, driverUserId: f.driver.id, category: 'CRUSHED',
      evidenceObjectKey: `incident-evidence/v1/${crypto.randomUUID()}.webp`, evidenceSizeBytes: 10,
      evidenceContentType: 'image/webp', requestId: 'batch-damage', appEnv: 'local',
    })
    const opened = await cannotContinue(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, recoveryMode: 'RESCUE', requestId: 'batch-split',
      appEnv: 'local', location: { lat: -23.51, lng: -46.61, accuracyM: 10, sampleTimestamp: new Date().toISOString() },
    })
    expect(opened.memberCount).toBe(1)
    const members = await testDb.select().from(incidentFulfillmentOrders).where(eq(incidentFulfillmentOrders.runId, opened.runId!))
    expect(members.map((member) => member.orderId)).toEqual([f.order.id])
    const [damagedOrder] = await testDb.select().from(orders).where(eq(orders.id, damaged!.id))
    expect(damagedOrder!.activeRecoveryRunId).toBeNull()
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

  it('replays the same damage report without attaching a second evidence row', async () => {
    const f = await makeOrder('OUT_FOR_DELIVERY')
    const first = await openDamageIncident(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, category: 'CRUSHED', note: 'embalagem rompeu',
      evidenceObjectKey: `incident-evidence/v1/${crypto.randomUUID()}.webp`, evidenceSizeBytes: 2000,
      evidenceContentType: 'image/webp', requestId: 'dmg-replay', appEnv: 'local',
    })
    const replay = await openDamageIncident(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, category: 'CRUSHED', note: 'embalagem rompeu',
      evidenceObjectKey: `incident-evidence/v1/${crypto.randomUUID()}.webp`, evidenceSizeBytes: 3000,
      evidenceContentType: 'image/webp', requestId: 'dmg-replay', appEnv: 'local',
    })
    expect(replay).toMatchObject({ replayed: true, incident: { id: first.incident.id } })
    expect(await testDb.select().from(incidentEvidence).where(eq(incidentEvidence.incidentId, first.incident.id))).toHaveLength(1)
  })

  it('requires an audited Store evidence read before waiving damaged remnants', async () => {
    const f = await makeOrder('OUT_FOR_DELIVERY')
    const opened = await openDamageIncident(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, category: 'CRUSHED',
      evidenceObjectKey: `incident-evidence/v1/${crypto.randomUUID()}.webp`, evidenceSizeBytes: 2000,
      evidenceContentType: 'image/webp', requestId: 'dmg-waive', appEnv: 'local',
    })
    await storeRespondDamage(testDb, { orderId: f.order.id, incidentId: opened.incident.id, storeUserId: f.store.ownerUserId, accept: true, requestId: 'dmg-waive-accept' })
    await expect(storeWaiveDamageReturn(testDb, { orderId: f.order.id, incidentId: opened.incident.id, storeUserId: f.store.ownerUserId, requestId: 'dmg-waive-before' }))
      .rejects.toMatchObject({ code: 'EVIDENCE_REQUIRED' })
    const [evidence] = await testDb.select().from(incidentEvidence).where(eq(incidentEvidence.incidentId, opened.incident.id))
    await testDb.insert(incidentEvidenceAudit).values({
      evidenceId: evidence!.id, incidentId: opened.incident.id, actorUserId: f.store.ownerUserId,
      actorRole: 'STORE', action: 'READ', result: 'SERVED', requestId: 'read-evidence-first',
    })
    await expect(storeWaiveDamageReturn(testDb, { orderId: f.order.id, incidentId: opened.incident.id, storeUserId: f.store.ownerUserId, requestId: 'dmg-waive-after' }))
      .resolves.toMatchObject({ replayed: false })
  })
})
