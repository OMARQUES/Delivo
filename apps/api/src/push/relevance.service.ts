import { PUSH_EVENT_CATALOG, PUSH_EVENT_KINDS, saoPauloDate, type PushEventKind } from '@delivery/shared'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import { COMMS_RETENTION_DAYS } from '../services/order-communication.service'
import {
  deliveryAssignments,
  deliveryJobTasks,
  deliveryJobs,
  driverShifts,
  driverOffers,
  fulfillmentTasks,
  offerAcceptances,
  orderAmendments,
  orderConversations,
  orderSupportEscalations,
  orders,
  paymentOperations,
  payments,
  pushOutbox,
  shiftStartAuthorizations,
  shiftTermProposals,
  storeDrivers,
  stores,
  users,
} from '../db/schema'
import { eligibleDeliveryJobOfferRecipients } from '../services/delivery-job-eligibility.service'

export type PushOutboxRow = typeof pushOutbox.$inferSelect

function knownKind(kind: string): kind is PushEventKind {
  return PUSH_EVENT_KINDS.includes(kind as PushEventKind)
}

async function orderRow(tx: Db | DbTransaction, id: string) {
  const [row] = await tx.select({
    customerId: orders.customerId,
    storeOwnerId: stores.ownerUserId,
    storeId: orders.storeId,
    status: orders.status,
    deadline: orders.storeAcceptanceDeadlineAt,
    cancelRequestedAt: orders.cancelRequestedAt,
  }).from(orders).innerJoin(stores, eq(stores.id, orders.storeId)).where(eq(orders.id, id)).limit(1)
  return row ?? null
}

async function hasActiveOrderDriver(
  tx: Db | DbTransaction,
  orderId: string,
  driverUserId?: string,
): Promise<boolean> {
  const conditions = [
    eq(fulfillmentTasks.orderId, orderId),
    eq(deliveryAssignments.status, 'ACTIVE'),
  ]
  if (driverUserId) conditions.push(eq(deliveryAssignments.driverUserId, driverUserId))
  const [assignment] = await tx
    .select({ id: deliveryAssignments.id })
    .from(deliveryAssignments)
    .innerJoin(deliveryJobTasks, and(
      eq(deliveryJobTasks.jobId, deliveryAssignments.jobId),
      isNull(deliveryJobTasks.endedAt),
    ))
    .innerJoin(fulfillmentTasks, eq(fulfillmentTasks.id, deliveryJobTasks.taskId))
    .where(and(...conditions))
    .limit(1)
  return Boolean(assignment)
}

async function referenceRelationship(tx: Db | DbTransaction, row: PushOutboxRow): Promise<boolean> {
  if (!row.referenceId || !row.referenceKind) return false
  if (row.referenceKind === 'ORDER') {
    const order = await orderRow(tx, row.referenceId)
    if (!order) return false
    if ([order.customerId, order.storeOwnerId].includes(row.recipientUserId)) return true
    if (await hasActiveOrderDriver(tx, row.referenceId, row.recipientUserId)) return true
    return false
  }
  if (row.referenceKind === 'AMENDMENT') {
    const [amendment] = await tx.select({ customerId: orders.customerId, ownerId: stores.ownerUserId })
      .from(orderAmendments).innerJoin(orders, eq(orders.id, orderAmendments.orderId))
      .innerJoin(stores, eq(stores.id, orders.storeId)).where(eq(orderAmendments.id, row.referenceId)).limit(1)
    return !!amendment && [amendment.customerId, amendment.ownerId].includes(row.recipientUserId)
  }
  if (row.referenceKind === 'PAYMENT_OPERATION') {
    const [operation] = await tx.select({ customerId: orders.customerId, ownerId: stores.ownerUserId })
      .from(paymentOperations).innerJoin(payments, eq(payments.id, paymentOperations.paymentId))
      .innerJoin(orders, eq(orders.id, payments.orderId)).innerJoin(stores, eq(stores.id, orders.storeId))
      .where(eq(paymentOperations.id, row.referenceId)).limit(1)
    return !!operation && [operation.customerId, operation.ownerId].includes(row.recipientUserId)
  }
  if (row.referenceKind === 'LINK') {
    const [link] = await tx.select({ driverId: storeDrivers.driverUserId, ownerId: stores.ownerUserId })
      .from(storeDrivers).innerJoin(stores, eq(stores.id, storeDrivers.storeId))
      .where(eq(storeDrivers.id, row.referenceId)).limit(1)
    return !!link && [link.driverId, link.ownerId].includes(row.recipientUserId)
  }
  if (row.referenceKind === 'SHIFT') {
    const [shift] = await tx.select({ driverId: driverShifts.driverUserId, ownerId: stores.ownerUserId })
      .from(driverShifts).innerJoin(stores, eq(stores.id, driverShifts.storeId))
      .where(eq(driverShifts.id, row.referenceId)).limit(1)
    return !!shift && [shift.driverId, shift.ownerId].includes(row.recipientUserId)
  }
  if (row.referenceKind === 'SHIFT_AUTH') {
    const [auth] = await tx.select({ driverId: storeDrivers.driverUserId, ownerId: stores.ownerUserId })
      .from(shiftStartAuthorizations).innerJoin(storeDrivers, eq(storeDrivers.id, shiftStartAuthorizations.storeDriverId))
      .innerJoin(stores, eq(stores.id, storeDrivers.storeId)).where(eq(shiftStartAuthorizations.id, row.referenceId)).limit(1)
    return !!auth && [auth.driverId, auth.ownerId].includes(row.recipientUserId)
  }
  if (row.referenceKind === 'OFFER') {
    const [offer] = await tx.select({ id: driverOffers.id }).from(driverOffers)
      .where(eq(driverOffers.id, row.referenceId)).limit(1)
    const [driver] = await tx.select({ id: users.id }).from(users)
      .where(and(eq(users.id, row.recipientUserId), eq(users.role, 'DRIVER'), eq(users.status, 'ACTIVE'))).limit(1)
    return !!offer && !!driver
  }
  if (row.referenceKind === 'JOB') {
    const [job] = await tx.select({
      id: deliveryJobs.id,
      storeId: deliveryJobs.storeId,
      target: deliveryJobs.target,
      requestedDriverId: deliveryJobs.requestedDriverId,
    }).from(deliveryJobs).where(eq(deliveryJobs.id, row.referenceId)).limit(1)
    return !!job
      && (await eligibleDeliveryJobOfferRecipients(tx, job, row.recipientUserId)).length === 1
  }
  const [terms] = await tx.select({ driverId: driverShifts.driverUserId, ownerId: stores.ownerUserId })
    .from(shiftTermProposals).innerJoin(driverShifts, eq(driverShifts.id, shiftTermProposals.shiftId))
    .innerJoin(stores, eq(stores.id, driverShifts.storeId)).where(eq(shiftTermProposals.id, row.referenceId)).limit(1)
  return !!terms && [terms.driverId, terms.ownerId].includes(row.recipientUserId)
}

async function currentStateRelevant(tx: Db | DbTransaction, row: PushOutboxRow, kind: PushEventKind, now: Date): Promise<boolean> {
  if (!row.referenceId) return false
  if (kind === 'STORE_ORDER_AVAILABLE' || kind === 'STORE_ORDER_ACCEPTANCE_EXPIRING') {
    const order = await orderRow(tx, row.referenceId)
    return !!order && order.storeOwnerId === row.recipientUserId && order.status === 'PENDING'
      && !!order.deadline && order.deadline > now
  }
  if (kind === 'CUSTOMER_CANCEL_REQUESTED') {
    const order = await orderRow(tx, row.referenceId)
    return !!order && order.storeOwnerId === row.recipientUserId && !!order.cancelRequestedAt
      && ['PREPARING', 'READY', 'FULFILLING'].includes(order.status)
  }
  if (kind === 'HANDOFF_SELF_CONFIRM_AVAILABLE') {
    const [task] = await tx.select({ customerId: fulfillmentTasks.customerId })
      .from(fulfillmentTasks)
      .where(and(
        eq(fulfillmentTasks.orderId, row.referenceId),
        eq(fulfillmentTasks.customerId, row.recipientUserId),
        sql`${fulfillmentTasks.customerConfirmAvailableAt} is not null`,
        inArray(fulfillmentTasks.status, ['READY', 'ACTIVE']),
      )).limit(1)
    return Boolean(task)
  }
  if (kind === 'ORDER_AMENDMENT_PROPOSED') {
    const [amendment] = await tx.select({ status: orderAmendments.status, customerId: orders.customerId })
      .from(orderAmendments).innerJoin(orders, eq(orders.id, orderAmendments.orderId))
      .where(eq(orderAmendments.id, row.referenceId)).limit(1)
    return amendment?.status === 'PROPOSED' && amendment.customerId === row.recipientUserId
  }
  if (kind === 'DRIVER_OFFER') {
    const [job] = await tx.select({
      id: deliveryJobs.id,
      storeId: deliveryJobs.storeId,
      target: deliveryJobs.target,
      requestedDriverId: deliveryJobs.requestedDriverId,
      status: deliveryJobs.status,
    }).from(deliveryJobs).where(eq(deliveryJobs.id, row.referenceId)).limit(1)
    return !!job
      && job.status === 'OFFERED'
      && (await eligibleDeliveryJobOfferRecipients(tx, job, row.recipientUserId)).length === 1
  }
  if (kind === 'DRIVER_SLOT_OFFER') {
    const [offer] = await tx.select({
      status: driverOffers.status,
      slots: driverOffers.slots,
      acceptedCount: driverOffers.acceptedCount,
      recurrence: driverOffers.recurrence,
    }).from(driverOffers).where(eq(driverOffers.id, row.referenceId)).limit(1)
    if (!offer || offer.status !== 'OPEN' || offer.acceptedCount >= offer.slots) return false
    const today = saoPauloDate()
    if (offer.recurrence.kind === 'DATES' && !offer.recurrence.dates.some((date) => date >= today)) return false
    const [driver] = await tx.select({ id: users.id }).from(users)
      .where(and(eq(users.id, row.recipientUserId), eq(users.role, 'DRIVER'), eq(users.status, 'ACTIVE'))).limit(1)
    if (!driver) return false
    const [answered] = await tx.select({ id: offerAcceptances.id }).from(offerAcceptances)
      .where(and(eq(offerAcceptances.offerId, row.referenceId), eq(offerAcceptances.driverUserId, row.recipientUserId))).limit(1)
    return !answered
  }
  if (kind === 'RETURN_REPORTED_BY_DRIVER') {
    return false
  }
  if (kind === 'STORE_INVITATION_RECEIVED' || kind === 'LINK_TERMS_PROPOSED') {
    const [link] = await tx.select().from(storeDrivers).where(eq(storeDrivers.id, row.referenceId)).limit(1)
    return !!link && link.driverUserId === row.recipientUserId && (kind === 'STORE_INVITATION_RECEIVED'
      ? link.status === 'INVITED'
      : !!link.pendingProposedAt)
  }
  if (kind === 'SHIFT_START_AUTH_REQUESTED') {
    const [auth] = await tx.select({
      status: shiftStartAuthorizations.status,
      driverId: storeDrivers.driverUserId,
      authorizedUntil: shiftStartAuthorizations.authorizedUntil,
      scheduledEndAt: shiftStartAuthorizations.scheduledEndAt,
    })
      .from(shiftStartAuthorizations).innerJoin(storeDrivers, eq(storeDrivers.id, shiftStartAuthorizations.storeDriverId))
      .where(eq(shiftStartAuthorizations.id, row.referenceId)).limit(1)
    return auth?.status === 'PENDING' && auth.driverId === row.recipientUserId
      && auth.authorizedUntil > now && auth.scheduledEndAt > now
  }
  if (kind === 'ACTIVE_SHIFT_TERMS_PROPOSED') {
    const [proposal] = await tx.select({ status: shiftTermProposals.status, driverId: driverShifts.driverUserId })
      .from(shiftTermProposals).innerJoin(driverShifts, eq(driverShifts.id, shiftTermProposals.shiftId))
      .where(eq(shiftTermProposals.id, row.referenceId)).limit(1)
    return proposal?.status === 'PENDING' && proposal.driverId === row.recipientUserId
  }
  if (kind === 'SHIFT_ENDED_AWAITING_DECISION') {
    const [shift] = await tx.select({ status: driverShifts.status, dailyDecision: driverShifts.dailyDecision, ownerId: stores.ownerUserId })
      .from(driverShifts).innerJoin(stores, eq(stores.id, driverShifts.storeId)).where(eq(driverShifts.id, row.referenceId)).limit(1)
    return shift?.ownerId === row.recipientUserId && shift.status === 'PENDING_DAILY' && shift.dailyDecision === 'PENDING'
  }
  if (kind === 'SHIFT_REACTIVATION_AVAILABLE') {
    const [shift] = await tx.select({
      status: driverShifts.status,
      driverId: driverShifts.driverUserId,
      reopenUntil: driverShifts.reopenUntil,
    })
      .from(driverShifts).where(eq(driverShifts.id, row.referenceId)).limit(1)
    return shift?.driverId === row.recipientUserId && shift.status === 'REOPEN_ALLOWED'
      && !!shift.reopenUntil && shift.reopenUntil > now
  }
  return referenceRelationship(tx, row)
}

async function isActiveAdmin(tx: Db | DbTransaction, userId: string): Promise<boolean> {
  const [row] = await tx.select({ id: users.id }).from(users)
    .where(and(eq(users.id, userId), eq(users.role, 'ADMIN'), eq(users.status, 'ACTIVE'))).limit(1)
  return Boolean(row)
}

// FLOW-COMMS-01: a Push enqueued before a reassignment / closure / purge must fail relevance
// at dispatch time. Resolves the current conversation state and confirms the recipient is
// still an authorized participant (or an active ADMIN with an open escalation).
async function communicationRelevant(tx: Db | DbTransaction, row: PushOutboxRow, now: Date): Promise<boolean> {
  if (!row.referenceId) return false
  let conversationId = row.referenceId
  let escalationStatus: string | null = null
  if (row.referenceKind === 'SUPPORT_ESCALATION') {
    const [esc] = await tx.select({ conversationId: orderSupportEscalations.conversationId, status: orderSupportEscalations.status })
      .from(orderSupportEscalations).where(eq(orderSupportEscalations.id, row.referenceId)).limit(1)
    if (!esc) return false
    conversationId = esc.conversationId
    escalationStatus = esc.status
  }
  const [conv] = await tx.select().from(orderConversations).where(eq(orderConversations.id, conversationId)).limit(1)
  if (!conv) return false
  const [parties] = await tx.select({ customerId: orders.customerId, storeOwnerId: stores.ownerUserId })
    .from(orders).innerJoin(stores, eq(stores.id, orders.storeId)).where(eq(orders.id, conv.orderId)).limit(1)
  if (!parties) return false

  const generationAccessible = conv.kind === 'CUSTOMER_STORE'
    || conv.driverAccess === 'ACTIVE'
    || conv.driverAccess === 'TERMINAL_RETAINED'
  const isCustomer = generationAccessible && conv.kind !== 'STORE_DRIVER' && row.recipientUserId === parties.customerId
  const isStore = generationAccessible && conv.kind !== 'CUSTOMER_DRIVER' && row.recipientUserId === parties.storeOwnerId
  const retainedDriverVisible = conv.driverAccess !== 'TERMINAL_RETAINED'
    || (conv.terminalAt != null
      && now.getTime() < conv.terminalAt.getTime() + COMMS_RETENTION_DAYS * 24 * 60 * 60 * 1000)
  const isDriver = conv.kind !== 'CUSTOMER_STORE' && row.recipientUserId === conv.driverUserId
    && (conv.driverAccess === 'ACTIVE' || conv.driverAccess === 'TERMINAL_RETAINED')
    && retainedDriverVisible
  const participant = isCustomer || isStore || isDriver

  const escalationOpen = escalationStatus === 'OPEN'
    || (escalationStatus === null && (await tx.select({ x: sql`1` }).from(orderSupportEscalations)
      .where(and(eq(orderSupportEscalations.conversationId, conversationId), eq(orderSupportEscalations.status, 'OPEN'))).limit(1)).length > 0)
  // Content purged after enqueue but before dispatch → stale message alert.
  const purged = conv.purgeAfter != null && conv.purgeAfter <= now

  switch (row.kind) {
    case 'ORDER_MESSAGE_RECEIVED': return participant && !purged
    case 'SUPPORT_MESSAGE_RECEIVED': return (participant || (escalationOpen && await isActiveAdmin(tx, row.recipientUserId))) && !purged
    case 'SUPPORT_ESCALATION_OPENED': return escalationOpen && await isActiveAdmin(tx, row.recipientUserId)
    case 'SUPPORT_ESCALATION_CLOSED': return participant || await isActiveAdmin(tx, row.recipientUserId)
    default: return false
  }
}

export async function isPushStillRelevant(
  tx: Db | DbTransaction,
  row: PushOutboxRow,
  now = new Date(),
): Promise<boolean> {
  if (!knownKind(row.kind) || !row.referenceId || !row.referenceKind) return false
  if (row.referenceKind === 'CONVERSATION' || row.referenceKind === 'SUPPORT_ESCALATION') {
    return communicationRelevant(tx, row, now)
  }
  if (row.kind === 'DRIVER_OFFER_INVALIDATED') {
    if (row.referenceKind === 'ORDER') {
      const [order] = await tx.select({ id: orders.id }).from(orders)
        .where(eq(orders.id, row.referenceId)).limit(1)
      return Boolean(order)
    }
    return false
  }
  if (row.kind === 'DRIVER_SLOT_OFFER_INVALIDATED' && row.referenceKind === 'OFFER') {
    const [offer] = await tx.select({ id: driverOffers.id }).from(driverOffers)
      .where(eq(driverOffers.id, row.referenceId)).limit(1)
    return Boolean(offer)
  }
  if (row.kind === 'ASSIGNMENT_RELEASED' && row.referenceKind === 'ORDER') {
    const [order] = await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, row.referenceId)).limit(1)
    return Boolean(order)
  }
  return PUSH_EVENT_CATALOG[row.kind].relevance === 'CURRENT'
    ? currentStateRelevant(tx, row, row.kind, now)
    : referenceRelationship(tx, row)
}
