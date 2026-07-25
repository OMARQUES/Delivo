import { and, eq, isNull, notInArray } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import {
  customerAddresses,
  deliveryAssignmentTasks,
  deliveryJobTasks,
  deliveryJobs,
  fulfillmentAddressChangeRequests,
  fulfillmentAddressChangeTasks,
  fulfillmentTasks,
  orders,
} from '../db/schema'
import { closeAssignment, deliveryAssignmentsActiveForJob } from './delivery-assignment.service'
import { createTaskReturnObligation } from './return-obligation.service'

/**
 * OPS-EXCEPTIONS-01 phase 9: delayed address change, scoped per task + assignment generation.
 *
 * Allowed only after lateCancellationEligibleAt, to a serviceable address the customer owns. By
 * default every customer-bound, still-deliverable task is eligible; the caller may select a
 * subset. Each assigned task gets a child proposal its Driver decides independently. Accept
 * freezes the new address and pay (pay never decreases). Refuse/timeout releases + re-dispatches
 * pre-custody or forces a zero-pay return post-custody; retry only after Store confirmation.
 * Partial results are allowed.
 */

export class AddressChangeError extends Error {
  constructor(message: string, public status: 400 | 403 | 404 | 409 = 409) {
    super(message)
    this.name = 'AddressChangeError'
  }
}

const TERMINAL = ['DELIVERED', 'FAILED', 'CANCELLED'] as const

export type CreateAddressChangeInput = {
  orderId: string
  customerUserId: string
  addressId: string
  /** Optional explicit task subset; default is every eligible customer-bound task. */
  taskIds?: string[]
  /** New per-task pay estimate (from the route quote); pay never decreases below the current. */
  newPayCents?: number
  now: Date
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

    let tasks = await tx.select().from(fulfillmentTasks).where(and(
      eq(fulfillmentTasks.orderId, input.orderId),
      eq(fulfillmentTasks.fulfillment, 'DELIVERY'),
      notInArray(fulfillmentTasks.status, [...TERMINAL]),
    ))
    if (input.taskIds && input.taskIds.length > 0) {
      const wanted = new Set(input.taskIds)
      tasks = tasks.filter((t) => wanted.has(t.id))
    }
    if (tasks.length === 0) throw new AddressChangeError('Nenhuma task elegível', 409)

    const [group] = await tx.insert(fulfillmentAddressChangeRequests).values({
      orderId: input.orderId, customerId: input.customerUserId, proposedAddressId: input.addressId,
      addressText: address.addressText, addressReference: address.reference, lat: address.lat, lng: address.lng,
    }).returning({ id: fulfillmentAddressChangeRequests.id })

    const proposalIds: string[] = []
    let directUpdates = 0
    for (const task of tasks) {
      const [membership] = await tx.select({ jobId: deliveryJobTasks.jobId }).from(deliveryJobTasks)
        .where(and(eq(deliveryJobTasks.taskId, task.id), isNull(deliveryJobTasks.endedAt))).limit(1)
      const [assignment] = membership ? await deliveryAssignmentsActiveForJob(tx, membership.jobId) : []
      if (!assignment) {
        // No committed Driver — just move the destination now.
        await tx.update(fulfillmentTasks).set({
          destAddressId: input.addressId, destAddressText: address.addressText, destAddressReference: address.reference,
          destLat: address.lat, destLng: address.lng,
        }).where(eq(fulfillmentTasks.id, task.id))
        directUpdates += 1
        continue
      }
      const [pay] = await tx.select({ payCents: deliveryAssignmentTasks.payCents }).from(deliveryAssignmentTasks)
        .where(and(eq(deliveryAssignmentTasks.assignmentId, assignment.id), eq(deliveryAssignmentTasks.taskId, task.id))).limit(1)
      const proposedPay = Math.max(pay?.payCents ?? 0, input.newPayCents ?? 0)
      // A new pending proposal replaces any prior pending one for the task.
      await tx.update(fulfillmentAddressChangeTasks).set({ status: 'REPLACED' })
        .where(and(eq(fulfillmentAddressChangeTasks.taskId, task.id), eq(fulfillmentAddressChangeTasks.status, 'PENDING')))
      const [proposal] = await tx.insert(fulfillmentAddressChangeTasks).values({
        requestId: group!.id, taskId: task.id, assignmentId: assignment.id, status: 'PENDING', proposedDriverPayCents: proposedPay,
      }).returning({ id: fulfillmentAddressChangeTasks.id })
      proposalIds.push(proposal!.id)
    }
    return { requestId: group!.id, proposalIds, directUpdates }
  })
}

async function loadPendingProposal(tx: DbTransaction, proposalId: string) {
  const [proposal] = await tx.select().from(fulfillmentAddressChangeTasks).where(eq(fulfillmentAddressChangeTasks.id, proposalId)).for('update')
  if (!proposal) throw new AddressChangeError('Proposta não encontrada', 404)
  if (proposal.status !== 'PENDING') throw new AddressChangeError('Proposta não está mais pendente', 409)
  const [group] = await tx.select().from(fulfillmentAddressChangeRequests).where(eq(fulfillmentAddressChangeRequests.id, proposal.requestId)).limit(1)
  if (!group) throw new AddressChangeError('Grupo não encontrado', 404)
  return { proposal, group }
}

/** The targeted Driver decides. A stale generation (reassignment) can no longer accept. */
export async function driverDecideAddressChange(
  db: Db,
  input: { proposalId: string; driverUserId: string; accept: boolean; now: Date },
): Promise<void> {
  return db.transaction(async (tx) => {
    const { proposal, group } = await loadPendingProposal(tx, input.proposalId)
    const [task] = await tx.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, proposal.taskId)).for('update')
    if (!task) throw new AddressChangeError('Task não encontrada', 404)
    // The proposal must still target the task's current active generation and its Driver.
    const [membership] = await tx.select({ jobId: deliveryJobTasks.jobId }).from(deliveryJobTasks)
      .where(and(eq(deliveryJobTasks.taskId, proposal.taskId), isNull(deliveryJobTasks.endedAt))).limit(1)
    const [assignment] = membership ? await deliveryAssignmentsActiveForJob(tx, membership.jobId) : []
    if (!assignment || assignment.id !== proposal.assignmentId || assignment.driverUserId !== input.driverUserId) {
      throw new AddressChangeError('Atribuição mudou — proposta expirada', 409)
    }

    if (input.accept) {
      await tx.update(fulfillmentTasks).set({
        destAddressId: group.proposedAddressId, destAddressText: group.addressText, destAddressReference: group.addressReference,
        destLat: group.lat, destLng: group.lng,
      }).where(eq(fulfillmentTasks.id, proposal.taskId))
      // Pay never decreases.
      const [pay] = await tx.select({ payCents: deliveryAssignmentTasks.payCents }).from(deliveryAssignmentTasks)
        .where(and(eq(deliveryAssignmentTasks.assignmentId, assignment.id), eq(deliveryAssignmentTasks.taskId, proposal.taskId))).limit(1)
      const frozen = Math.max(pay?.payCents ?? 0, proposal.proposedDriverPayCents)
      await tx.update(deliveryAssignmentTasks).set({ payCents: frozen })
        .where(and(eq(deliveryAssignmentTasks.assignmentId, assignment.id), eq(deliveryAssignmentTasks.taskId, proposal.taskId)))
      await tx.update(fulfillmentAddressChangeTasks).set({ status: 'ACCEPTED', decidedByDriverId: input.driverUserId, decidedAt: input.now })
        .where(eq(fulfillmentAddressChangeTasks.id, proposal.id))
      return
    }

    // Refuse: pre-custody release + re-dispatch to the new address; post-custody zero-pay return.
    await tx.update(fulfillmentAddressChangeTasks).set({ status: 'REFUSED', decidedByDriverId: input.driverUserId, decidedAt: input.now })
      .where(eq(fulfillmentAddressChangeTasks.id, proposal.id))
    if (task.status === 'ACTIVE') {
      await tx.update(fulfillmentTasks).set({ status: 'AWAITING_RETURN' }).where(and(eq(fulfillmentTasks.id, proposal.taskId), eq(fulfillmentTasks.status, 'ACTIVE')))
      await createTaskReturnObligation(tx, { taskId: proposal.taskId, assignmentId: assignment.id, reason: 'DELIVERY_FAILED', now: input.now, zeroPay: true })
      await closeAssignment(tx, assignment.id, 'FAILED', 'ADDRESS_CHANGE_REFUSED')
      await tx.update(deliveryJobs).set({ status: 'FAILED', closedAt: input.now }).where(and(eq(deliveryJobs.id, membership!.jobId), eq(deliveryJobs.status, 'IN_ROUTE')))
    } else {
      // Pre-custody: the destination becomes the new address and the job returns to dispatch.
      await tx.update(fulfillmentTasks).set({
        destAddressId: group.proposedAddressId, destAddressText: group.addressText, destAddressReference: group.addressReference,
        destLat: group.lat, destLng: group.lng,
      }).where(eq(fulfillmentTasks.id, proposal.taskId))
      await closeAssignment(tx, assignment.id, 'RELEASED', 'ADDRESS_CHANGE_REFUSED')
      await tx.update(deliveryJobTasks).set({ endedAt: input.now }).where(and(eq(deliveryJobTasks.jobId, membership!.jobId), eq(deliveryJobTasks.taskId, proposal.taskId), isNull(deliveryJobTasks.endedAt)))
    }
  })
}
