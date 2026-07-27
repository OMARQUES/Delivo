import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'
import {
  custodyHandoffs,
  deliveryAssignmentTasks,
  deliveryAssignments,
  deliveryJobTasks,
  deliveryJobs,
  deliveryLocationProofs,
  fulfillmentIncidents,
  fulfillmentTasks,
  ledgerEntries,
  orders,
  rescueTransferChallenges,
  rescueTransfers,
  returnObligations,
  storeDrivers,
  stores,
} from '../src/db/schema'
import { acceptDeliveryJob } from '../src/services/delivery-job.service'
import { reportDriverCannotContinue } from '../src/services/assignment-interruption.service'
import { cancelTaskGeneration } from '../src/services/fulfillment-generation.service'
import {
  arriveAtRescueSource,
  completeRescueTransfer,
  getRescueTransferProof,
  retargetRescueTransfer,
  rescueSourceUnavailable,
} from '../src/services/rescue.service'
import { confirmReturn } from '../src/services/return-obligation.service'
import { listDriverActiveJobs, listDriverJobOpportunities } from '../src/services/driver-job-view.service'

const SECRET = new Uint8Array(32).fill(19)
const SOURCE = { lat: -23.51, lng: -46.61 }
const DESTINATION = { lat: -23.52, lng: -46.62 }

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let storeOwnerId: string
let customerId: string
let sourceDriver: string
let rescuer: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE',
    phone: '11999999999', city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  storeOwnerId = store.ownerUserId
  await testDb.update(stores).set({
    deliveryFeeMode: 'FIXED',
    deliveryFixedFeeCents: 800,
  }).where(eq(stores.id, storeId))
  customerId = (await createVerifiedTestUser({
    name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER',
  })).id
  sourceDriver = (await createVerifiedTestUser({
    name: 'Fonte', email: `s-${crypto.randomUUID()}@t.local`, role: 'DRIVER',
  })).id
  rescuer = (await createVerifiedTestUser({
    name: 'Resgate', email: `r-${crypto.randomUUID()}@t.local`, role: 'DRIVER',
  })).id
})

async function interruptedJob(taskCount = 1) {
  const taskIds: string[] = []
  let firstOrderId = ''
  for (let index = 0; index < taskCount; index += 1) {
    const [order] = await testDb.insert(orders).values({
      storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
      subtotalCents: 2000, deliveryFeeCents: 800, totalCents: 2800,
      status: 'FULFILLING', idempotencyKey: crypto.randomUUID(),
    }).returning()
    firstOrderId ||= order!.id
    const [task] = await testDb.insert(fulfillmentTasks).values({
      orderId: order!.id,
      storeId,
      customerId,
      fulfillment: 'DELIVERY',
      origin: 'ORIGINAL',
      status: 'ACTIVE',
      destAddressText: `Destino ${index + 1}`,
      destLat: DESTINATION.lat - index * 0.001,
      destLng: DESTINATION.lng - index * 0.001,
    }).returning()
    taskIds.push(task!.id)
  }
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE' }).returning()
  await testDb.insert(deliveryJobTasks).values(taskIds.map((taskId, routeSequence) => ({
    jobId: job!.id,
    taskId,
    routeSequence,
  })))
  const [assignment] = await testDb.insert(deliveryAssignments).values({
    jobId: job!.id,
    driverUserId: sourceDriver,
    status: 'ACTIVE',
    assignmentMode: 'GENERAL_POOL',
  }).returning()
  await testDb.insert(deliveryAssignmentTasks).values(taskIds.map((taskId) => ({
    assignmentId: assignment!.id,
    taskId,
    payCents: 800,
  })))
  return { jobId: job!.id, taskIds, sourceAssignmentId: assignment!.id, firstOrderId }
}

function sample(now: Date) {
  return { ...SOURCE, accuracyM: 10, sampleTimestamp: now.toISOString() }
}

async function requestRescue(taskCount = 1, now = new Date()) {
  const source = await interruptedJob(taskCount)
  const result = await reportDriverCannotContinue(testDb, {
    jobId: source.jobId,
    driverUserId: sourceDriver,
    recoveryMode: 'RESCUE',
    location: sample(now),
    requestKey: crypto.randomUUID(),
    now,
    enforced: false,
  })
  if (!result.rescueTransferId || !result.rescueJobId) throw new Error('rescue not created')
  return {
    ...source,
    incidentId: result.incidentId,
    transferId: result.rescueTransferId,
    rescueJobId: result.rescueJobId,
  }
}

const jobStatus = async (id: string) =>
  (await testDb.select({ status: deliveryJobs.status }).from(deliveryJobs)
    .where(eq(deliveryJobs.id, id)))[0]!.status
const assignmentStatus = async (id: string) =>
  (await testDb.select({ status: deliveryAssignments.status }).from(deliveryAssignments)
    .where(eq(deliveryAssignments.id, id)))[0]!.status

describe('canonical rescue acquisition', () => {
  it('atomically creates a GENERAL Driver-source successor over the same active tasks', async () => {
    const rescue = await requestRescue(2)
    const [transfer] = await testDb.select().from(rescueTransfers)
      .where(eq(rescueTransfers.id, rescue.transferId))
    expect(transfer).toMatchObject({
      status: 'OPEN',
      interruptedJobId: rescue.jobId,
      successorJobId: rescue.rescueJobId,
      sourceAssignmentId: rescue.sourceAssignmentId,
      sourceDriverUserId: sourceDriver,
    })
    const [job] = await testDb.select().from(deliveryJobs)
      .where(eq(deliveryJobs.id, rescue.rescueJobId))
    expect(job).toMatchObject({
      status: 'OFFERED',
      pickupSource: 'DRIVER',
      target: 'GENERAL',
      predecessorJobId: rescue.jobId,
    })
    expect(await jobStatus(rescue.jobId)).toBe('FAILED')
    expect(await assignmentStatus(rescue.sourceAssignmentId)).toBe('ACTIVE')
    const members = await testDb.select().from(deliveryJobTasks)
      .where(eq(deliveryJobTasks.jobId, rescue.rescueJobId))
    expect(members.map((membership) => membership.taskId).sort()).toEqual([...rescue.taskIds].sort())
  })

  it('rejects the source Driver and freezes full backend route pay for the rescuer', async () => {
    const rescue = await requestRescue()
    await expect(acceptDeliveryJob(testDb, sourceDriver, rescue.rescueJobId)).rejects.toThrow()
    const accepted = await acceptDeliveryJob(testDb, rescuer, rescue.rescueJobId)
    const [pay] = await testDb.select().from(deliveryAssignmentTasks)
      .where(eq(deliveryAssignmentTasks.assignmentId, accepted.assignmentId))
    expect(pay!.payCents).toBe(800)
    const [transfer] = await testDb.select().from(rescueTransfers)
      .where(eq(rescueTransfers.id, rescue.transferId))
    expect(transfer).toMatchObject({ status: 'ASSIGNED', rescuerAssignmentId: accepted.assignmentId })
  })

  it('lets only the owning Store retarget an unaccepted rescue', async () => {
    const rescue = await requestRescue()
    await testDb.insert(storeDrivers).values({
      storeId,
      driverUserId: rescuer,
      status: 'CONFIRMED',
    })
    await retargetRescueTransfer(testDb, {
      transferId: rescue.transferId,
      storeId,
      actorUserId: storeOwnerId,
      target: 'SPECIFIC',
      requestedDriverId: rescuer,
    })
    const [job] = await testDb.select().from(deliveryJobs)
      .where(eq(deliveryJobs.id, rescue.rescueJobId))
    expect(job).toMatchObject({ target: 'SPECIFIC', requestedDriverId: rescuer })
    await expect(retargetRescueTransfer(testDb, {
      transferId: rescue.transferId,
      storeId: crypto.randomUUID(),
      actorUserId: storeOwnerId,
      target: 'GENERAL',
      requestedDriverId: null,
    })).rejects.toThrow(/não encontrado/i)
  })

  it('does not disclose the source point until this Driver accepts the rescue', async () => {
    const rescue = await requestRescue()
    const before = await listDriverJobOpportunities(testDb, rescuer)
    expect(before.find((job) => job.id === rescue.rescueJobId)?.pickupPoint).toBeNull()
    await acceptDeliveryJob(testDb, rescuer, rescue.rescueJobId)
    const after = await listDriverActiveJobs(testDb, rescuer)
    expect(after.find((job) => job.id === rescue.rescueJobId)?.pickupPoint).toEqual(SOURCE)
  })

  it('rejects retargeting after a rescuer accepted', async () => {
    const rescue = await requestRescue()
    await acceptDeliveryJob(testDb, rescuer, rescue.rescueJobId)
    await expect(retargetRescueTransfer(testDb, {
      transferId: rescue.transferId,
      storeId,
      actorUserId: storeOwnerId,
      target: 'OWN',
      requestedDriverId: null,
    })).rejects.toThrow(/antes do aceite/i)
  })
})

describe('proof-backed transfer', () => {
  it('requires source arrival, consumes the code once and transfers every task intact', async () => {
    const openedAt = new Date('2026-07-26T12:00:00.000Z')
    const rescue = await requestRescue(2, openedAt)
    await acceptDeliveryJob(testDb, rescuer, rescue.rescueJobId)
    await arriveAtRescueSource(testDb, {
      transferId: rescue.transferId,
      rescuerUserId: rescuer,
      location: sample(openedAt),
      requestKey: crypto.randomUUID(),
      now: openedAt,
      appEnv: 'local',
      enforced: false,
    })
    const proof = await getRescueTransferProof(testDb, {
      transferId: rescue.transferId,
      sourceDriverUserId: sourceDriver,
      secret: SECRET,
      requestKey: crypto.randomUUID(),
      now: openedAt,
    })
    const result = await completeRescueTransfer(testDb, {
      transferId: rescue.transferId,
      rescuerUserId: rescuer,
      location: sample(openedAt),
      requestKey: crypto.randomUUID(),
      now: openedAt,
      enforced: false,
      secret: SECRET,
      proof: { kind: 'CODE', code: proof.code },
    })
    expect(result.transferred).toBe(2)
    expect(await assignmentStatus(rescue.sourceAssignmentId)).toBe('TRANSFERRED')
    expect(await jobStatus(rescue.rescueJobId)).toBe('IN_ROUTE')
    const handoffs = await testDb.select().from(custodyHandoffs)
      .where(eq(custodyHandoffs.jobId, rescue.rescueJobId))
    expect(handoffs).toHaveLength(2)
    expect(handoffs.every((row) =>
      row.policy === 'DRIVER_TO_DRIVER'
      && row.fromUserId === sourceDriver
      && row.toUserId === rescuer)).toBe(true)
    const [incident] = await testDb.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, rescue.incidentId))
    expect(incident).toMatchObject({ outcome: 'RESCUED', state: 'RESOLVED' })
    const proofs = await testDb.select().from(deliveryLocationProofs)
      .where(eq(deliveryLocationProofs.targetRef, `RESCUE_TRANSFER:${rescue.transferId}:ASSIGNMENT:${handoffs[0]!.assignmentId}`))
    expect(proofs).toHaveLength(2)
    expect(proofs.every((proof) => proof.closedAt?.getTime() === openedAt.getTime())).toBe(true)
    expect(proofs.every((proof) => proof.purgeAfterAt !== null)).toBe(true)
    await expect(completeRescueTransfer(testDb, {
      transferId: rescue.transferId,
      rescuerUserId: rescuer,
      location: sample(openedAt),
      requestKey: crypto.randomUUID(),
      now: openedAt,
      enforced: false,
      secret: SECRET,
      proof: { kind: 'CODE', code: proof.code },
    })).rejects.toThrow()
    expect(await testDb.select().from(custodyHandoffs)
      .where(eq(custodyHandoffs.jobId, rescue.rescueJobId))).toHaveLength(2)
  })

  it('requires a live challenge and locks it after five invalid code attempts', async () => {
    const now = new Date('2026-07-26T12:00:00.000Z')
    const rescue = await requestRescue(1, now)
    await acceptDeliveryJob(testDb, rescuer, rescue.rescueJobId)
    await arriveAtRescueSource(testDb, {
      transferId: rescue.transferId,
      rescuerUserId: rescuer,
      location: sample(now),
      requestKey: crypto.randomUUID(),
      now,
      appEnv: 'local',
      enforced: false,
    })
    await expect(completeRescueTransfer(testDb, {
      transferId: rescue.transferId,
      rescuerUserId: rescuer,
      location: sample(now),
      requestKey: crypto.randomUUID(),
      now,
      enforced: false,
      secret: SECRET,
      proof: { kind: 'CODE', code: '000000' },
    })).rejects.toThrow(/inválido/i)
    const proof = await getRescueTransferProof(testDb, {
      transferId: rescue.transferId,
      sourceDriverUserId: sourceDriver,
      secret: SECRET,
      requestKey: crypto.randomUUID(),
      now,
    })
    const wrong = proof.code === '000000' ? '000001' : '000000'
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(completeRescueTransfer(testDb, {
        transferId: rescue.transferId,
        rescuerUserId: rescuer,
        location: sample(now),
        requestKey: crypto.randomUUID(),
        now,
        enforced: false,
        secret: SECRET,
        proof: { kind: 'CODE', code: wrong },
      })).rejects.toThrow(/inválido/i)
    }
    const [challenge] = await testDb.select().from(rescueTransferChallenges)
      .where(eq(rescueTransferChallenges.transferId, rescue.transferId))
    expect(challenge).toMatchObject({ attemptCount: 5 })
    expect(challenge!.consumedAt).not.toBeNull()
    await expect(completeRescueTransfer(testDb, {
      transferId: rescue.transferId,
      rescuerUserId: rescuer,
      location: sample(now),
      requestKey: crypto.randomUUID(),
      now,
      enforced: false,
      secret: SECRET,
      proof: { kind: 'CODE', code: proof.code },
    })).rejects.toThrow(/inválido/i)
  })
})

describe('source unavailable', () => {
  it('requires arrival plus the frozen wait and pays GENERAL exactly half with a conserved pair', async () => {
    const openedAt = new Date('2026-07-26T12:00:00.000Z')
    const rescue = await requestRescue(1, openedAt)
    const accepted = await acceptDeliveryJob(testDb, rescuer, rescue.rescueJobId)
    await expect(rescueSourceUnavailable(testDb, {
      transferId: rescue.transferId,
      rescuerUserId: rescuer,
      now: openedAt,
    })).rejects.toThrow()
    const arrival = await arriveAtRescueSource(testDb, {
      transferId: rescue.transferId,
      rescuerUserId: rescuer,
      location: sample(openedAt),
      requestKey: crypto.randomUUID(),
      now: openedAt,
      appEnv: 'local',
      enforced: false,
    })
    await expect(rescueSourceUnavailable(testDb, {
      transferId: rescue.transferId,
      rescuerUserId: rescuer,
      now: new Date(arrival.sourceUnavailableAfter.getTime() - 1),
    })).rejects.toThrow(/janela/i)
    await rescueSourceUnavailable(testDb, {
      transferId: rescue.transferId,
      rescuerUserId: rescuer,
      now: arrival.sourceUnavailableAfter,
    })
    expect(await jobStatus(rescue.rescueJobId)).toBe('FAILED')
    expect(await assignmentStatus(accepted.assignmentId)).toBe('FAILED')
    expect(await assignmentStatus(rescue.sourceAssignmentId)).toBe('FAILED')
    expect(await testDb.select().from(custodyHandoffs)
      .where(eq(custodyHandoffs.jobId, rescue.rescueJobId))).toHaveLength(0)
    const ledger = await testDb.select().from(ledgerEntries).where(and(
      eq(ledgerEntries.deliveryAssignmentId, accepted.assignmentId),
      eq(ledgerEntries.orderId, rescue.firstOrderId),
    ))
    expect(ledger).toHaveLength(2)
    expect(ledger.find((entry) => entry.party === 'DRIVER')?.amountCents).toBe(400)
    expect(ledger.find((entry) => entry.party === 'STORE')?.amountCents).toBe(-400)
    const [obligation] = await testDb.select().from(returnObligations)
      .where(eq(returnObligations.assignmentId, rescue.sourceAssignmentId))
    expect(obligation).toMatchObject({
      driverUserId: sourceDriver,
      status: 'OPEN',
      reason: 'DRIVER_INTERRUPTED',
      totalPayCents: 0,
    })
    expect((await testDb.select().from(fulfillmentTasks)
      .where(eq(fulfillmentTasks.id, rescue.taskIds[0]!)))[0]!.status).toBe('AWAITING_RETURN')
    await confirmReturn(testDb, storeId, obligation!.id, storeOwnerId, arrival.sourceUnavailableAfter)
    const [incident] = await testDb.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, rescue.incidentId))
    expect(incident).toMatchObject({ state: 'RESOLVED', outcome: 'RETURNED' })
  })
})

describe('rescue scope changes', () => {
  it('removes one cancelled task, opens its source return and transfers the remaining cargo', async () => {
    const now = new Date('2026-07-26T12:00:00.000Z')
    const rescue = await requestRescue(2, now)
    const accepted = await acceptDeliveryJob(testDb, rescuer, rescue.rescueJobId)
    const result = await testDb.transaction((tx) => cancelTaskGeneration(tx, {
      taskId: rescue.taskIds[0]!,
      now,
    }))
    expect(result).toMatchObject({
      returnRequired: true,
      driverUserId: sourceDriver,
      jobCancelled: false,
    })
    const members = await testDb.select().from(deliveryJobTasks).where(and(
      eq(deliveryJobTasks.jobId, rescue.rescueJobId),
      eq(deliveryJobTasks.taskId, rescue.taskIds[1]!),
    ))
    expect(members[0]!.endedAt).toBeNull()
    const pays = await testDb.select().from(deliveryAssignmentTasks)
      .where(eq(deliveryAssignmentTasks.assignmentId, accepted.assignmentId))
    expect(pays.find((pay) => pay.taskId === rescue.taskIds[0])?.payCents).toBe(0)
    expect(pays.find((pay) => pay.taskId === rescue.taskIds[1])?.payCents).toBe(800)
    const [cancelReturn] = await testDb.select().from(returnObligations)
      .where(eq(returnObligations.taskId, rescue.taskIds[0]!))
    expect(cancelReturn).toMatchObject({
      driverUserId: sourceDriver,
      reason: 'ORDER_CANCELLED',
      compensationPolicy: 'STANDARD',
    })

    await arriveAtRescueSource(testDb, {
      transferId: rescue.transferId,
      rescuerUserId: rescuer,
      location: sample(now),
      requestKey: crypto.randomUUID(),
      now,
      appEnv: 'local',
      enforced: false,
    })
    const proof = await getRescueTransferProof(testDb, {
      transferId: rescue.transferId,
      sourceDriverUserId: sourceDriver,
      secret: SECRET,
      requestKey: crypto.randomUUID(),
      now,
    })
    expect(await completeRescueTransfer(testDb, {
      transferId: rescue.transferId,
      rescuerUserId: rescuer,
      location: sample(now),
      requestKey: crypto.randomUUID(),
      now,
      enforced: false,
      secret: SECRET,
      proof: { kind: 'CODE', code: proof.code },
    })).toEqual({ transferred: 1 })
  })

  it('cancels an arrived empty rescue but preserves source custody as a return', async () => {
    const now = new Date('2026-07-26T12:00:00.000Z')
    const rescue = await requestRescue(1, now)
    const accepted = await acceptDeliveryJob(testDb, rescuer, rescue.rescueJobId)
    await arriveAtRescueSource(testDb, {
      transferId: rescue.transferId,
      rescuerUserId: rescuer,
      location: sample(now),
      requestKey: crypto.randomUUID(),
      now,
      appEnv: 'local',
      enforced: false,
    })
    const result = await testDb.transaction((tx) => cancelTaskGeneration(tx, {
      taskId: rescue.taskIds[0]!,
      now,
    }))
    expect(result).toMatchObject({ returnRequired: true, jobCancelled: true })
    expect(await jobStatus(rescue.rescueJobId)).toBe('CANCELLED')
    expect(await assignmentStatus(accepted.assignmentId)).toBe('CANCELLED')
    expect(await assignmentStatus(rescue.sourceAssignmentId)).toBe('FAILED')
    const [transfer] = await testDb.select().from(rescueTransfers)
      .where(eq(rescueTransfers.id, rescue.transferId))
    expect(transfer).toMatchObject({ status: 'CANCELLED' })
    const [obligation] = await testDb.select().from(returnObligations)
      .where(eq(returnObligations.taskId, rescue.taskIds[0]!))
    expect(obligation).toMatchObject({
      status: 'OPEN',
      driverUserId: sourceDriver,
      postReturnTaskStatus: 'CANCELLED',
    })
  })
})
