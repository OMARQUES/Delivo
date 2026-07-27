import { and, eq, inArray, isNull } from 'drizzle-orm'
import { calcDeliveryFee, haversineKm, type AppEnv } from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import {
  customerAddresses,
  deliveryAssignmentTasks,
  deliveryJobTasks,
  fulfillmentAddressChangeRequests,
  fulfillmentAddressChangeTasks,
  fulfillmentTasks,
  orders,
  stores,
} from '../db/schema'
import { deliveryAssignmentsActiveForJob } from './delivery-assignment.service'
import {
  applyTaskDestinationChange,
  lockTaskGeneration,
  openTaskReturn,
  releaseTaskForRedispatch,
  type TaskDestinationSnapshot,
} from './fulfillment-generation.service'
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'
import {
  assertSystemDeadlineLease,
  cancelDeadline,
  scheduleDeadline,
} from './workflow-deadline.service'
import type { FulfillmentCommandActor } from './fulfillment-command.service'

/**
 * OPS-EXCEPTIONS-01 phase 9: delayed address change, scoped per task + assignment generation.
 *
 * Allowed only after lateCancellationEligibleAt, to a serviceable address the customer owns. By
 * default every customer-bound, still-deliverable task is eligible; the caller may select a
 * subset. Each assigned task gets a child proposal its Driver decides independently. Accept
 * freezes the new address and pay (pay never decreases). Refuse/timeout releases + re-dispatches
 * pre-custody or opens the standard paid return post-custody; retry only after Store confirmation.
 * Partial results are allowed.
 */

export class AddressChangeError extends Error {
  constructor(message: string, public status: 400 | 403 | 404 | 409 = 409) {
    super(message)
    this.name = 'AddressChangeError'
  }
}

export type CreateAddressChangeInput = {
  orderId: string
  customerUserId: string
  addressId: string
  /** Optional explicit task subset; default is every eligible customer-bound task. */
  taskIds?: string[]
  now: Date
  appEnv?: AppEnv
}

export async function createAddressChangeGroup(db: Db, input: CreateAddressChangeInput): Promise<{ requestId: string; proposalIds: string[]; directUpdates: number }> {
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, input.orderId)).for('update')
    if (!order || order.customerId !== input.customerUserId) throw new AddressChangeError('Pedido não encontrado', 404)
    if (!order.lateCancellationEligibleAt || input.now.getTime() < order.lateCancellationEligibleAt.getTime()) {
      throw new AddressChangeError('Alteração de endereço ainda não disponível', 409)
    }
    const [address] = await tx.select().from(customerAddresses).where(eq(customerAddresses.id, input.addressId)).limit(1)
    if (!address || address.userId !== input.customerUserId) throw new AddressChangeError('Endereço não encontrado', 404)
    const [store] = await tx.select().from(stores).where(eq(stores.id, order.storeId)).limit(1)
    if (!store) throw new AddressChangeError('Loja não encontrada', 404)
    const distanceKm = haversineKm(
      { lat: store.lat, lng: store.lng },
      { lat: address.lat, lng: address.lng },
    )
    const quotedDriverPayCents = calcDeliveryFee(store, distanceKm)
    if (quotedDriverPayCents == null) {
      throw new AddressChangeError('Endereço fora do raio de atendimento da loja', 409)
    }
    const destination: TaskDestinationSnapshot = {
      addressId: input.addressId,
      addressText: address.addressText,
      addressReference: address.reference,
      lat: address.lat,
      lng: address.lng,
      distanceKm,
    }

    let tasks = await tx.select().from(fulfillmentTasks).where(and(
      eq(fulfillmentTasks.orderId, input.orderId),
      eq(fulfillmentTasks.fulfillment, 'DELIVERY'),
      inArray(fulfillmentTasks.status, ['READY', 'ACTIVE']),
    ))
    if (input.taskIds && input.taskIds.length > 0) {
      const wanted = new Set(input.taskIds)
      tasks = tasks.filter((t) => wanted.has(t.id))
      if (tasks.length !== wanted.size) throw new AddressChangeError('Uma ou mais tasks não são elegíveis', 409)
    }
    if (tasks.length === 0) throw new AddressChangeError('Nenhuma task elegível', 409)

    const [group] = await tx.insert(fulfillmentAddressChangeRequests).values({
      orderId: input.orderId, customerId: input.customerUserId, proposedAddressId: input.addressId,
      addressText: address.addressText, addressReference: address.reference, lat: address.lat, lng: address.lng,
      distanceKm,
    }).returning({ id: fulfillmentAddressChangeRequests.id })

    const responseMinutes = resolveIncidentSettings(
      await getPlatformSettings(tx),
      input.appEnv ?? 'local',
    ).routeChangeResponseMinutes
    const proposalIds: string[] = []
    let directUpdates = 0
    for (const task of tasks) {
      const [membership] = await tx.select({ jobId: deliveryJobTasks.jobId }).from(deliveryJobTasks)
        .where(and(eq(deliveryJobTasks.taskId, task.id), isNull(deliveryJobTasks.endedAt))).limit(1)
      const [assignment] = membership ? await deliveryAssignmentsActiveForJob(tx, membership.jobId) : []
      if (!assignment) {
        await applyTaskDestinationChange(tx, {
          taskId: task.id,
          actor: { kind: 'USER', role: 'CUSTOMER', userId: input.customerUserId },
          expectedAssignmentId: null,
          destination,
        })
        directUpdates += 1
        continue
      }
      if (!assignment.assignmentMode) {
        throw new AddressChangeError('Modo da atribuição não foi congelado', 409)
      }
      const [pay] = await tx.select({ payCents: deliveryAssignmentTasks.payCents }).from(deliveryAssignmentTasks)
        .where(and(eq(deliveryAssignmentTasks.assignmentId, assignment.id), eq(deliveryAssignmentTasks.taskId, task.id))).limit(1)
      if (!pay) throw new AddressChangeError('Remuneração da task não foi congelada', 409)
      const proposedPay = assignment.assignmentMode === 'GENERAL_POOL'
        ? Math.max(pay.payCents, quotedDriverPayCents)
        : pay.payCents
      // A new pending proposal replaces any prior pending one for the task.
      const replaced = await tx.update(fulfillmentAddressChangeTasks).set({ status: 'REPLACED', decidedAt: input.now })
        .where(and(eq(fulfillmentAddressChangeTasks.taskId, task.id), eq(fulfillmentAddressChangeTasks.status, 'PENDING')))
        .returning({ deadlineId: fulfillmentAddressChangeTasks.deadlineId })
      for (const previous of replaced) {
        if (previous.deadlineId) await cancelDeadline(tx, previous.deadlineId, input.now)
      }
      const [proposal] = await tx.insert(fulfillmentAddressChangeTasks).values({
        requestId: group!.id, taskId: task.id, assignmentId: assignment.id, status: 'PENDING', proposedDriverPayCents: proposedPay,
      }).returning({ id: fulfillmentAddressChangeTasks.id })
      const deadlineId = await scheduleDeadline(tx, {
        handlerKind: 'ADDRESS_CHANGE_RESPONSE',
        dueAt: new Date(input.now.getTime() + responseMinutes * 60_000),
        businessKey: `address-change:${proposal!.id}`,
        orderId: input.orderId,
        taskId: task.id,
        assignmentId: assignment.id,
      })
      await tx.update(fulfillmentAddressChangeTasks).set({ deadlineId })
        .where(eq(fulfillmentAddressChangeTasks.id, proposal!.id))
      proposalIds.push(proposal!.id)
    }
    return { requestId: group!.id, proposalIds, directUpdates }
  })
}

type AddressDecisionActor =
  | (Extract<FulfillmentCommandActor, { kind: 'USER' }> & { role: 'DRIVER' })
  | Extract<FulfillmentCommandActor, { kind: 'SYSTEM_DEADLINE' }>

async function settleAddressChangeDecision(
  tx: DbTransaction,
  input: {
    proposalId: string
    actor: AddressDecisionActor
    decision: 'ACCEPT' | 'REFUSE' | 'TIMEOUT'
    now: Date
  },
): Promise<void> {
  const [candidate] = await tx.select().from(fulfillmentAddressChangeTasks)
    .where(eq(fulfillmentAddressChangeTasks.id, input.proposalId)).limit(1)
  if (!candidate) throw new AddressChangeError('Proposta não encontrada', 404)
  const generation = await lockTaskGeneration(tx, candidate.taskId)
  const [proposal] = await tx.select().from(fulfillmentAddressChangeTasks)
    .where(eq(fulfillmentAddressChangeTasks.id, candidate.id)).for('update')
  if (!proposal || proposal.status !== 'PENDING') {
    throw new AddressChangeError('Proposta não está mais pendente', 409)
  }
  const [group] = await tx.select().from(fulfillmentAddressChangeRequests)
    .where(eq(fulfillmentAddressChangeRequests.id, proposal.requestId)).limit(1)
  if (!group || group.distanceKm == null) throw new AddressChangeError('Grupo incompleto', 409)
  if (
    !generation.assignment
    || generation.assignment.id !== proposal.assignmentId
    || (input.actor.kind === 'USER' && generation.assignment.driverUserId !== input.actor.userId)
  ) {
    throw new AddressChangeError('Atribuição mudou — proposta expirada', 409)
  }
  if (input.actor.kind === 'SYSTEM_DEADLINE' && proposal.deadlineId !== input.actor.deadlineId) {
    throw new AddressChangeError('Prazo não pertence à proposta', 409)
  }
  if (input.actor.kind === 'SYSTEM_DEADLINE') {
    await assertSystemDeadlineLease(tx, input.actor, input.now)
  }
  if (input.decision === 'ACCEPT' && input.actor.kind !== 'USER') {
    throw new AddressChangeError('Prazo nunca aceita uma proposta por silêncio', 409)
  }
  const destination: TaskDestinationSnapshot = {
    addressId: group.proposedAddressId,
    addressText: group.addressText,
    addressReference: group.addressReference,
    lat: group.lat,
    lng: group.lng,
    distanceKm: group.distanceKm,
  }
  if (proposal.deadlineId && proposal.deadlineId !== (input.actor.kind === 'SYSTEM_DEADLINE' ? input.actor.deadlineId : null)) {
    await cancelDeadline(tx, proposal.deadlineId, input.now)
  }

  if (input.decision === 'ACCEPT') {
    if (input.actor.kind !== 'USER') {
      throw new AddressChangeError('Prazo nunca aceita uma proposta por silêncio', 409)
    }
    await applyTaskDestinationChange(tx, {
      taskId: proposal.taskId,
      actor: { kind: 'USER', role: 'DRIVER', userId: input.actor.userId },
      expectedAssignmentId: generation.assignment.id,
      destination,
      proposedDriverPayCents: proposal.proposedDriverPayCents,
    })
  } else if (generation.task.status === 'ACTIVE') {
    await openTaskReturn(tx, {
      taskId: proposal.taskId,
      assignmentId: generation.assignment.id,
      reason: 'ADDRESS_CHANGE_REFUSED',
      now: input.now,
    })
  } else {
    await releaseTaskForRedispatch(tx, {
      taskId: proposal.taskId,
      assignmentId: generation.assignment.id,
      actor: input.actor,
      reason: input.decision === 'TIMEOUT' ? 'ADDRESS_CHANGE_TIMEOUT' : 'ADDRESS_CHANGE_REFUSED',
      destination,
      now: input.now,
    })
  }
  const changed = await tx.update(fulfillmentAddressChangeTasks).set({
    status: input.decision === 'ACCEPT' ? 'ACCEPTED' : input.decision === 'TIMEOUT' ? 'TIMED_OUT' : 'REFUSED',
    decidedByDriverId: input.actor.kind === 'USER' ? input.actor.userId : null,
    decidedAt: input.now,
  }).where(and(
    eq(fulfillmentAddressChangeTasks.id, proposal.id),
    eq(fulfillmentAddressChangeTasks.status, 'PENDING'),
  )).returning({ id: fulfillmentAddressChangeTasks.id })
  if (changed.length !== 1) throw new AddressChangeError('Proposta mudou durante a decisão', 409)
}

/** The targeted Driver decides. A stale generation (reassignment) can no longer accept. */
export async function driverDecideAddressChange(
  db: Db,
  input: { proposalId: string; driverUserId: string; accept: boolean; now: Date },
): Promise<void> {
  return db.transaction((tx) => settleAddressChangeDecision(tx, {
    proposalId: input.proposalId,
    actor: { kind: 'USER', role: 'DRIVER', userId: input.driverUserId },
    decision: input.accept ? 'ACCEPT' : 'REFUSE',
    now: input.now,
  }))
}

export async function timeoutAddressChangeProposal(
  db: Db | DbTransaction,
  input: {
    proposalId: string
    actor: Extract<FulfillmentCommandActor, { kind: 'SYSTEM_DEADLINE' }>
    now: Date
  },
): Promise<void> {
  return db.transaction((tx) => settleAddressChangeDecision(tx, {
    proposalId: input.proposalId,
    actor: input.actor,
    decision: 'TIMEOUT',
    now: input.now,
  }))
}
