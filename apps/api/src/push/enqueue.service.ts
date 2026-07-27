import {
  PUSH_EVENT_CATALOG,
  type PushClient,
  type PushEventKind,
  type PushReferenceKind,
} from '@delivery/shared'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import {
  deliveryAssignments,
  deliveryJobTasks,
  driverShifts,
  drivers,
  fulfillmentTasks,
  orders,
  pushDevices,
  pushOutbox,
  storeDrivers,
  stores,
  users,
} from '../db/schema'

export type PushRecipient = { userId: string; client: PushClient }

export type EnqueuePushEventInput = {
  kind: PushEventKind
  occurrenceId: string
  recipients: readonly PushRecipient[]
  referenceKind: PushReferenceKind
  referenceId: string
  orderId?: string | null
  reasonCode?: string
  requiresReturn?: boolean
  nextAttemptAt?: Date
}

export type OrderPushAudience = 'CUSTOMER' | 'STORE' | 'DRIVER'
export type EnqueueOrderPushEventInput = Omit<EnqueuePushEventInput, 'recipients' | 'referenceKind' | 'referenceId'> & {
  orderId: string
  audiences: readonly OrderPushAudience[]
  actorUserId?: string | null
  referenceKind?: PushReferenceKind
  referenceId?: string
}

export type DriverOfferPushInput = {
  storeId: string
  target: 'GENERAL' | 'OWN' | 'SPECIFIC'
  driverUserId?: string
  orderId?: string
  batchId?: string
  occurrenceId?: string
}

export type DriverVacancyPushInput = {
  offerId: string
  occurrenceId?: string
}

export type CancellationPushInput = {
  orderId: string
  storeOwnerId: string
  driverId: string | null
  reasonCode: string
  requiresReturn: boolean
  occurrenceId?: string
}

export type StorePushEventInput = Omit<EnqueuePushEventInput, 'recipients'> & { storeId: string }
export type DriverPushEventInput = Omit<EnqueuePushEventInput, 'recipients'> & { driverUserId: string }

const NON_TERMINAL = ['PENDING', 'PROCESSING'] as const
const REASON = /^[A-Z][A-Z0-9_]{0,63}$/

function uniqueRecipients(recipients: readonly PushRecipient[]): PushRecipient[] {
  const unique = new Map<string, PushRecipient>()
  for (const recipient of recipients) unique.set(`${recipient.client}:${recipient.userId}`, recipient)
  return [...unique.values()]
}

function validateInput(input: EnqueuePushEventInput, recipients: readonly PushRecipient[]) {
  if (!input.occurrenceId.trim()) throw new Error('Push occurrence is required')
  if (!input.referenceId.trim()) throw new Error('Push reference is required')
  const reasonCode = input.reasonCode ?? input.kind
  if (!REASON.test(reasonCode)) throw new Error('Push reason is invalid')
  const definition = PUSH_EVENT_CATALOG[input.kind]
  for (const recipient of recipients) {
    if (!definition.policies[recipient.client]) throw new Error(`Push policy missing for ${input.kind}/${recipient.client}`)
  }
}

export async function enqueuePushEvent(
  tx: Db | DbTransaction,
  input: EnqueuePushEventInput,
): Promise<string[]> {
  const recipients = uniqueRecipients(input.recipients)
  validateInput(input, recipients)
  if (recipients.length === 0) return []

  const definition = PUSH_EVENT_CATALOG[input.kind]
  const recipientIds = [...new Set(recipients.map((recipient) => recipient.userId))]
  const clients = [...new Set(recipients.map((recipient) => recipient.client))]
  const devices = await tx.select({
    id: pushDevices.id,
    userId: pushDevices.userId,
    client: pushDevices.client,
  }).from(pushDevices).where(and(
    inArray(pushDevices.userId, recipientIds),
    inArray(pushDevices.client, clients),
    eq(pushDevices.enabled, true),
  ))
  const allowed = new Set(recipients.map((recipient) => `${recipient.client}:${recipient.userId}`))
  const matchingDevices = devices.filter((device) => allowed.has(`${device.client}:${device.userId}`))

  if (definition.supersedes.length > 0) {
    for (const recipient of recipients) {
      await tx.update(pushOutbox).set({
        status: 'DISABLED',
        leasedUntil: null,
        failureClass: `SUPERSEDED_BY_${input.kind}`,
        updatedAt: new Date(),
      }).where(and(
        eq(pushOutbox.recipientUserId, recipient.userId),
        eq(pushOutbox.referenceKind, input.referenceKind),
        eq(pushOutbox.referenceId, input.referenceId),
        inArray(pushOutbox.kind, [...definition.supersedes]),
        inArray(pushOutbox.status, [...NON_TERMINAL]),
      ))
    }
  }

  if (matchingDevices.length === 0) return []
  const reasonCode = input.reasonCode ?? input.kind
  const inserted = await tx.insert(pushOutbox).values(matchingDevices.map((device) => ({
    eventKey: `${input.kind}:${input.occurrenceId}:${device.client}:${device.userId}`,
    recipientUserId: device.userId,
    deviceId: device.id,
    kind: input.kind,
    referenceId: input.referenceId,
    referenceKind: input.referenceKind,
    orderId: input.orderId ?? null,
    reasonCode,
    requiresReturn: input.requiresReturn ?? false,
    nextAttemptAt: input.nextAttemptAt,
  }))).onConflictDoNothing({
    target: [pushOutbox.eventKey, pushOutbox.deviceId],
  }).returning({ id: pushOutbox.id })
  return inserted.map((row) => row.id)
}

export async function enqueueStorePushEvent(
  tx: Db | DbTransaction,
  input: StorePushEventInput,
): Promise<string[]> {
  const [store] = await tx.select({ ownerUserId: stores.ownerUserId }).from(stores)
    .where(eq(stores.id, input.storeId)).limit(1)
  if (!store) throw new Error('Push store unavailable')
  return enqueuePushEvent(tx, {
    ...input,
    recipients: [{ userId: store.ownerUserId, client: 'STORE_WEB' }],
  })
}

export function enqueueDriverPushEvent(
  tx: Db | DbTransaction,
  input: DriverPushEventInput,
): Promise<string[]> {
  return enqueuePushEvent(tx, {
    ...input,
    recipients: [{ userId: input.driverUserId, client: 'DRIVER_WEB' }],
  })
}

export async function enqueueDriverOfferInvalidation(
  tx: Db | DbTransaction,
  input: Omit<EnqueuePushEventInput, 'kind' | 'recipients'>,
): Promise<string[]> {
  const prior = await tx.select({
    deviceId: pushOutbox.deviceId,
    userId: pushOutbox.recipientUserId,
    client: pushDevices.client,
  }).from(pushOutbox)
    .innerJoin(pushDevices, eq(pushDevices.id, pushOutbox.deviceId))
    .where(and(
      eq(pushOutbox.kind, 'DRIVER_OFFER'),
      eq(pushOutbox.referenceKind, input.referenceKind),
      eq(pushOutbox.referenceId, input.referenceId),
      eq(pushDevices.enabled, true),
      eq(pushDevices.client, 'DRIVER_WEB'),
    ))
  const devices = new Map(prior.map((row) => [row.deviceId, row]))
  const recipients = [...devices.values()].map((row) => ({ userId: row.userId, client: row.client }))
  validateInput({ ...input, kind: 'DRIVER_OFFER_INVALIDATED', recipients }, recipients)
  if (devices.size === 0) return []
  await tx.update(pushOutbox).set({
    status: 'DISABLED', leasedUntil: null,
    failureClass: 'SUPERSEDED_BY_DRIVER_OFFER_INVALIDATED', updatedAt: new Date(),
  }).where(and(
    eq(pushOutbox.kind, 'DRIVER_OFFER'),
    eq(pushOutbox.referenceKind, input.referenceKind),
    eq(pushOutbox.referenceId, input.referenceId),
    inArray(pushOutbox.status, [...NON_TERMINAL]),
  ))
  const inserted = await tx.insert(pushOutbox).values([...devices.values()].map((device) => ({
    eventKey: `DRIVER_OFFER_INVALIDATED:${input.occurrenceId}:DRIVER_WEB:${device.userId}`,
    recipientUserId: device.userId,
    deviceId: device.deviceId,
    kind: 'DRIVER_OFFER_INVALIDATED',
    referenceId: input.referenceId,
    referenceKind: input.referenceKind,
    orderId: input.orderId ?? null,
    reasonCode: input.reasonCode ?? 'DRIVER_OFFER_INVALIDATED',
    requiresReturn: input.requiresReturn ?? false,
    nextAttemptAt: input.nextAttemptAt,
  }))).onConflictDoNothing({ target: [pushOutbox.eventKey, pushOutbox.deviceId] }).returning({ id: pushOutbox.id })
  return inserted.map((row) => row.id)
}

export async function enqueueDriverVacancyPush(
  tx: Db | DbTransaction,
  input: DriverVacancyPushInput,
): Promise<string[]> {
  const recipients = await tx.select({ userId: users.id }).from(users)
    .where(and(eq(users.role, 'DRIVER'), eq(users.status, 'ACTIVE')))
  return enqueuePushEvent(tx, {
    kind: 'DRIVER_SLOT_OFFER',
    occurrenceId: input.occurrenceId ?? `${input.offerId}:published`,
    recipients: recipients.map((row) => ({ userId: row.userId, client: 'DRIVER_WEB' as const })),
    referenceKind: 'OFFER',
    referenceId: input.offerId,
    reasonCode: 'VACANCY_PUBLISHED',
  })
}

export async function enqueueDriverVacancyInvalidation(
  tx: Db | DbTransaction,
  input: Omit<EnqueuePushEventInput, 'kind' | 'recipients' | 'referenceKind'> & {
    recipientUserId?: string
  },
): Promise<string[]> {
  const conditions = [
    eq(pushOutbox.kind, 'DRIVER_SLOT_OFFER'),
    eq(pushOutbox.referenceKind, 'OFFER'),
    eq(pushOutbox.referenceId, input.referenceId),
    eq(pushDevices.enabled, true),
    eq(pushDevices.client, 'DRIVER_WEB'),
  ]
  if (input.recipientUserId) conditions.push(eq(pushOutbox.recipientUserId, input.recipientUserId))
  const prior = await tx.select({
    deviceId: pushOutbox.deviceId,
    userId: pushOutbox.recipientUserId,
    client: pushDevices.client,
  }).from(pushOutbox).innerJoin(pushDevices, eq(pushDevices.id, pushOutbox.deviceId)).where(and(...conditions))
  const devices = new Map(prior.map((row) => [row.deviceId, row]))
  const recipients = [...devices.values()].map((row) => ({ userId: row.userId, client: row.client }))
  validateInput({ ...input, kind: 'DRIVER_SLOT_OFFER_INVALIDATED', referenceKind: 'OFFER', recipients }, recipients)
  if (devices.size === 0) return []
  await tx.update(pushOutbox).set({
    status: 'DISABLED', leasedUntil: null,
    failureClass: 'SUPERSEDED_BY_DRIVER_SLOT_OFFER_INVALIDATED', updatedAt: new Date(),
  }).where(and(
    eq(pushOutbox.kind, 'DRIVER_SLOT_OFFER'),
    eq(pushOutbox.referenceKind, 'OFFER'),
    eq(pushOutbox.referenceId, input.referenceId),
    ...(input.recipientUserId ? [eq(pushOutbox.recipientUserId, input.recipientUserId)] : []),
    inArray(pushOutbox.status, [...NON_TERMINAL]),
  ))
  const inserted = await tx.insert(pushOutbox).values([...devices.values()].map((device) => ({
    eventKey: `DRIVER_SLOT_OFFER_INVALIDATED:${input.occurrenceId}:DRIVER_WEB:${device.userId}`,
    recipientUserId: device.userId,
    deviceId: device.deviceId,
    kind: 'DRIVER_SLOT_OFFER_INVALIDATED' as const,
    referenceId: input.referenceId,
    referenceKind: 'OFFER' as const,
    orderId: null,
    reasonCode: input.reasonCode ?? 'DRIVER_SLOT_OFFER_INVALIDATED',
    requiresReturn: false,
    nextAttemptAt: input.nextAttemptAt,
  }))).onConflictDoNothing({ target: [pushOutbox.eventKey, pushOutbox.deviceId] }).returning({ id: pushOutbox.id })
  return inserted.map((row) => row.id)
}

export async function enqueueOrderPushEvent(
  tx: Db | DbTransaction,
  input: EnqueueOrderPushEventInput,
): Promise<string[]> {
  const [order] = await tx.select({
    customerId: orders.customerId,
    storeOwnerId: stores.ownerUserId,
  }).from(orders)
    .innerJoin(stores, eq(stores.id, orders.storeId))
    .where(eq(orders.id, input.orderId))
    .limit(1)
  if (!order) throw new Error('Push order unavailable')
  const audiences = new Set(input.audiences)
  const activeDrivers = audiences.has('DRIVER')
    ? await tx
      .selectDistinct({ userId: deliveryAssignments.driverUserId })
      .from(deliveryAssignments)
      .innerJoin(deliveryJobTasks, and(
        eq(deliveryJobTasks.jobId, deliveryAssignments.jobId),
        isNull(deliveryJobTasks.endedAt),
      ))
      .innerJoin(fulfillmentTasks, eq(fulfillmentTasks.id, deliveryJobTasks.taskId))
      .where(and(
        eq(fulfillmentTasks.orderId, input.orderId),
        eq(deliveryAssignments.status, 'ACTIVE'),
      ))
    : []
  const candidates: PushRecipient[] = [
    ...(audiences.has('CUSTOMER') ? [{ userId: order.customerId, client: 'CUSTOMER_WEB' as const }] : []),
    ...(audiences.has('STORE') ? [{ userId: order.storeOwnerId, client: 'STORE_WEB' as const }] : []),
    ...activeDrivers.map(({ userId }) => ({ userId, client: 'DRIVER_WEB' as const })),
  ]
  return enqueuePushEvent(tx, {
    ...input,
    referenceKind: input.referenceKind ?? 'ORDER',
    referenceId: input.referenceId ?? input.orderId,
    recipients: candidates.filter((recipient) => recipient.userId !== input.actorUserId),
  })
}

async function driverOfferRecipients(tx: Db | DbTransaction, input: DriverOfferPushInput): Promise<PushRecipient[]> {
  if (input.target === 'GENERAL') {
    const rows = await tx.select({ userId: drivers.userId }).from(drivers)
      .leftJoin(driverShifts, and(eq(driverShifts.driverUserId, drivers.userId), eq(driverShifts.status, 'ACTIVE')))
      .where(and(eq(drivers.isAvailable, true), isNull(driverShifts.id)))
    return rows.map((row) => ({ userId: row.userId, client: 'DRIVER_WEB' }))
  }
  const conditions = [
    eq(driverShifts.storeId, input.storeId),
    eq(driverShifts.status, 'ACTIVE'),
    eq(storeDrivers.status, 'CONFIRMED'),
  ]
  if (input.target === 'SPECIFIC') {
    if (!input.driverUserId) return []
    conditions.push(eq(driverShifts.driverUserId, input.driverUserId))
  }
  const rows = await tx.select({ userId: driverShifts.driverUserId }).from(driverShifts)
    .innerJoin(storeDrivers, eq(storeDrivers.id, driverShifts.storeDriverId))
    .where(and(...conditions))
  return rows.map((row) => ({ userId: row.userId, client: 'DRIVER_WEB' }))
}

export async function enqueueDriverOfferPush(
  tx: Db | DbTransaction,
  input: DriverOfferPushInput,
): Promise<string[]> {
  const referenceId = input.orderId ?? input.batchId
  if (!referenceId) throw new Error('Driver offer reference is required')
  return enqueuePushEvent(tx, {
    kind: 'DRIVER_OFFER',
    occurrenceId: input.occurrenceId ?? referenceId,
    recipients: await driverOfferRecipients(tx, input),
    referenceKind: input.orderId ? 'ORDER' : 'BATCH',
    referenceId,
    orderId: input.orderId ?? null,
    reasonCode: input.target,
  })
}

export function enqueueOrderCancellationPush(
  tx: Db | DbTransaction,
  input: CancellationPushInput,
): Promise<string[]> {
  return enqueuePushEvent(tx, {
    kind: 'ORDER_CANCELLED',
    occurrenceId: input.occurrenceId ?? input.orderId,
    recipients: [
      { userId: input.storeOwnerId, client: 'STORE_WEB' },
      ...(input.driverId ? [{ userId: input.driverId, client: 'DRIVER_WEB' as const }] : []),
    ],
    referenceKind: 'ORDER',
    referenceId: input.orderId,
    orderId: input.orderId,
    reasonCode: input.reasonCode,
    requiresReturn: input.requiresReturn,
  })
}

export function acceptanceWarningAt(visibleAt: Date, deadlineAt: Date): Date {
  const duration = Math.max(0, deadlineAt.getTime() - visibleAt.getTime())
  const lead = Math.min(2 * 60_000, Math.floor(duration / 2))
  return new Date(deadlineAt.getTime() - lead)
}

export async function enqueueStoreOrderAvailable(
  tx: Db | DbTransaction,
  input: { orderId: string; occurrenceId: string; visibleAt: Date; deadlineAt: Date },
): Promise<string[]> {
  const available = await enqueueOrderPushEvent(tx, {
    kind: 'STORE_ORDER_AVAILABLE', occurrenceId: input.occurrenceId,
    orderId: input.orderId, audiences: ['STORE'],
  })
  const warning = await enqueueOrderPushEvent(tx, {
    kind: 'STORE_ORDER_ACCEPTANCE_EXPIRING',
    occurrenceId: `${input.occurrenceId}:acceptance-warning`,
    orderId: input.orderId, audiences: ['STORE'],
    nextAttemptAt: acceptanceWarningAt(input.visibleAt, input.deadlineAt),
  })
  return [...available, ...warning]
}

// --- FLOW-COMMS-01: generic communication push -------------------------------
// Recipients are computed from channel participants (excluding the actor) plus active
// ADMIN users while an escalation is open. No message content ever reaches the payload;
// enqueuePushEvent stores only kind + closed-catalog ids.

const CLIENT_BY_ROLE = { CUSTOMER: 'CUSTOMER_WEB', STORE: 'STORE_WEB', DRIVER: 'DRIVER_WEB' } as const

async function activeAdminRecipients(tx: Db | DbTransaction, excludeUserId: string): Promise<PushRecipient[]> {
  const admins = await tx.select({ id: users.id }).from(users)
    .where(and(eq(users.role, 'ADMIN'), eq(users.status, 'ACTIVE')))
  return admins.filter((a) => a.id !== excludeUserId).map((a) => ({ userId: a.id, client: 'ADMIN_WEB' as const }))
}

async function orderParties(tx: Db | DbTransaction, orderId: string): Promise<{ customerId: string; storeOwnerId: string } | null> {
  const [row] = await tx.select({ customerId: orders.customerId, storeOwnerId: stores.ownerUserId })
    .from(orders).innerJoin(stores, eq(stores.id, orders.storeId)).where(eq(orders.id, orderId)).limit(1)
  return row ?? null
}

export type ConversationMessagePushInput = {
  conversationId: string
  kind: 'CUSTOMER_STORE' | 'CUSTOMER_DRIVER' | 'STORE_DRIVER'
  orderId: string
  driverUserId: string | null
  senderUserId: string
  messageId: string
  escalationOpen: boolean
}

/** New message → the other channel participant(s), plus active ADMINs while escalated. */
export async function enqueueConversationMessagePush(
  tx: Db | DbTransaction,
  input: ConversationMessagePushInput,
): Promise<void> {
  const parties = await orderParties(tx, input.orderId)
  if (!parties) return
  const participants: PushRecipient[] = []
  if (input.kind !== 'STORE_DRIVER') participants.push({ userId: parties.customerId, client: CLIENT_BY_ROLE.CUSTOMER })
  if (input.kind !== 'CUSTOMER_DRIVER') participants.push({ userId: parties.storeOwnerId, client: CLIENT_BY_ROLE.STORE })
  if (input.kind !== 'CUSTOMER_STORE' && input.driverUserId) participants.push({ userId: input.driverUserId, client: CLIENT_BY_ROLE.DRIVER })

  const recipients = participants.filter((r) => r.userId !== input.senderUserId)
  if (input.escalationOpen) recipients.push(...await activeAdminRecipients(tx, input.senderUserId))
  if (recipients.length === 0) return

  await enqueuePushEvent(tx, {
    kind: input.escalationOpen ? 'SUPPORT_MESSAGE_RECEIVED' : 'ORDER_MESSAGE_RECEIVED',
    occurrenceId: input.messageId,
    recipients,
    referenceKind: 'CONVERSATION',
    referenceId: input.conversationId,
    orderId: input.orderId,
  })
}

/** Escalation opened → active ADMIN queue alert (distinct from the opening message push). */
export async function enqueueEscalationOpenedPush(
  tx: Db | DbTransaction,
  input: { escalationId: string; orderId: string; openerUserId: string },
): Promise<void> {
  const recipients = await activeAdminRecipients(tx, input.openerUserId)
  if (recipients.length === 0) return
  await enqueuePushEvent(tx, {
    kind: 'SUPPORT_ESCALATION_OPENED',
    occurrenceId: input.escalationId,
    recipients,
    referenceKind: 'SUPPORT_ESCALATION',
    referenceId: input.escalationId,
    orderId: input.orderId,
  })
}

/** Escalation closed → silent refresh for channel participants + active ADMINs. */
export async function enqueueEscalationClosedPush(
  tx: Db | DbTransaction,
  input: { escalationId: string; conversationKind: 'CUSTOMER_STORE' | 'CUSTOMER_DRIVER' | 'STORE_DRIVER'; orderId: string; driverUserId: string | null; closerUserId: string },
): Promise<void> {
  const parties = await orderParties(tx, input.orderId)
  if (!parties) return
  const participants: PushRecipient[] = []
  if (input.conversationKind !== 'STORE_DRIVER') participants.push({ userId: parties.customerId, client: CLIENT_BY_ROLE.CUSTOMER })
  if (input.conversationKind !== 'CUSTOMER_DRIVER') participants.push({ userId: parties.storeOwnerId, client: CLIENT_BY_ROLE.STORE })
  if (input.conversationKind !== 'CUSTOMER_STORE' && input.driverUserId) participants.push({ userId: input.driverUserId, client: CLIENT_BY_ROLE.DRIVER })
  const recipients = [...participants, ...await activeAdminRecipients(tx, input.closerUserId)]
    .filter((r) => r.userId !== input.closerUserId)
  if (recipients.length === 0) return
  await enqueuePushEvent(tx, {
    kind: 'SUPPORT_ESCALATION_CLOSED',
    occurrenceId: input.escalationId,
    recipients,
    referenceKind: 'SUPPORT_ESCALATION',
    referenceId: input.escalationId,
    orderId: input.orderId,
  })
}
