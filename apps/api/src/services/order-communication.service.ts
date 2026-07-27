import { and, desc, eq, inArray, isNull, lt, notExists, or, sql } from 'drizzle-orm'
import { isTerminal, type OrderStatus } from '@delivery/shared/constants'
import {
  normalizeMessageText,
  type CloseSupportEscalationInput,
  type OpenSupportEscalationInput,
  type OrderConversationKind,
  type SupportEscalationStatus,
} from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import {
  deliveryAssignments,
  deliveryAssignmentTasks,
  fulfillmentTasks,
  incidentFulfillmentRuns,
  orderConversationReads,
  orderConversations,
  orderIncidentEvents,
  orderIncidents,
  orderMessages,
  orderSupportEscalations,
  orders,
} from '../db/schema'
import {
  enqueueConversationMessagePush,
  enqueueEscalationClosedPush,
  enqueueEscalationOpenedPush,
  enqueueOrderPushEvent,
} from '../push/enqueue.service'

// FLOW-COMMS-01: authorization, messaging, reads, and unread counts. Authorization is
// resolved purely from database state and rechecked under row locks inside every write.
// Unknown, revoked, cross-tenant, wrong-generation, and guessed combinations all fail with
// the same NotFound so the API never reveals that another channel exists. This service never
// calls order/payment/dispatch services and never mutates order or financial rows.

const DAY_MS = 24 * 60 * 60 * 1000
export const COMMS_RETENTION_DAYS = 90
export const COMMS_ESCALATION_WINDOW_DAYS = 30
const MESSAGE_MAX_CODE_POINTS = 1_000
const SUPPORT_DESCRIPTION_MIN_CODE_POINTS = 10

/** A customer message during the delivery contact window is an explicit response.
 * It stops the automatic silence timeout; a later Driver return is escalated to ADMIN. */
async function recordCustomerContactResponse(tx: DbTransaction, orderId: string, customerId: string, messageId: string, now: Date) {
  const [incident] = await tx.select({ id: orderIncidents.id, state: orderIncidents.state })
    .from(orderIncidents)
    .where(and(
      eq(orderIncidents.orderId, orderId),
      eq(orderIncidents.customerId, customerId),
      eq(orderIncidents.state, 'CONTACT_WINDOW'),
      isNull(orderIncidents.closedAt),
    ))
    .for('update')
  if (!incident) return
  await tx.update(orderIncidents).set({ state: 'OPEN', currentDeadlineAt: null }).where(eq(orderIncidents.id, incident.id))
  await tx.insert(orderIncidentEvents).values({
    incidentId: incident.id, orderId, actorRole: 'CUSTOMER', actorUserId: customerId,
    code: 'CUSTOMER_RESPONDED', requestKey: `customer-response:${messageId}`,
    createdAt: now,
  }).onConflictDoNothing()
  await enqueueOrderPushEvent(tx, {
    kind: 'INCIDENT_UPDATED', occurrenceId: `${incident.id}:customer-response:${messageId}`,
    orderId, audiences: ['DRIVER', 'STORE'], actorUserId: customerId, reasonCode: 'CUSTOMER_RESPONDED',
  })
}

export type CommActor = {
  userId: string
  role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'
  storeId: string | null
}

export class OrderCommunicationError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 = 404,
  ) {
    super(message)
    this.name = 'OrderCommunicationError'
  }
}

function notFound(): never {
  // Uniform response for every unauthorized / non-existent / hidden combination.
  throw new OrderCommunicationError('Conversa não encontrada', 404)
}

function postgresUniqueConstraint(error: unknown): string | null {
  let current: unknown = error
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    if ('code' in current && current.code === '23505') {
      return 'constraint' in current && typeof current.constraint === 'string' ? current.constraint : ''
    }
    current = 'cause' in current ? current.cause : null
  }
  return null
}

export type ChannelSummary = {
  id: string
  kind: OrderConversationKind
  taskId: string | null
  assignmentId: string | null
  generationLabel: 'PEDIDO_ORIGINAL' | 'CORRECAO' | null
  writable: boolean
  unreadCount: number
  lastMessageAt: string | null
  escalationOpen: boolean
}

export type HistoryMessage = {
  id: string
  senderRole: string
  own: boolean
  text: string | null
  purged: boolean
  createdAt: string
}

type Exec = Db | DbTransaction

type OrderRow = {
  id: string
  storeId: string
  customerId: string
  status: OrderStatus
  returnPendingAt: Date | null
  returnConfirmedBy: string | null
  activeRecoveryRunId: string | null
}

type ConversationRow = typeof orderConversations.$inferSelect

type ResolvedChannel = {
  order: OrderRow
  conversation: ConversationRow
  writable: boolean
  escalationOpen: boolean
}

const CUSTOMER_KINDS: OrderConversationKind[] = ['CUSTOMER_STORE', 'CUSTOMER_DRIVER']
const STORE_KINDS: OrderConversationKind[] = ['CUSTOMER_STORE', 'STORE_DRIVER']
const DRIVER_KINDS: OrderConversationKind[] = ['CUSTOMER_DRIVER', 'STORE_DRIVER']

function allowedKinds(role: CommActor['role']): OrderConversationKind[] {
  if (role === 'CUSTOMER') return CUSTOMER_KINDS
  if (role === 'STORE') return STORE_KINDS
  if (role === 'DRIVER') return DRIVER_KINDS
  return ['CUSTOMER_STORE', 'CUSTOMER_DRIVER', 'STORE_DRIVER'] // ADMIN gated by open escalation
}

async function loadOrder(exec: Exec, orderId: string, lock: boolean): Promise<OrderRow | null> {
  const base = exec
    .select({
      id: orders.id,
      storeId: orders.storeId,
      customerId: orders.customerId,
      status: orders.status,
      returnPendingAt: orders.returnPendingAt,
      returnConfirmedBy: orders.returnConfirmedBy,
      activeRecoveryRunId: orders.activeRecoveryRunId,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1)
  const [row] = await (lock ? base.for('update') : base)
  return (row as OrderRow) ?? null
}

async function escalationOpenFor(exec: Exec, conversationId: string): Promise<boolean> {
  const [row] = await exec
    .select({ one: sql`1` })
    .from(orderSupportEscalations)
    .where(and(eq(orderSupportEscalations.conversationId, conversationId), eq(orderSupportEscalations.status, 'OPEN')))
    .limit(1)
  return Boolean(row)
}

function conversationWritable(
  order: OrderRow,
  conversation: ConversationRow,
  escalationOpen: boolean,
  correctionActive: boolean,
): boolean {
  if (conversation.driverAccess === 'REVOKED') return false
  const reopenedForCorrection = correctionActive
    && (conversation.kind === 'CUSTOMER_STORE' || conversation.driverAccess === 'ACTIVE')
  const terminal = !reopenedForCorrection && (conversation.terminalAt != null || isTerminal(order.status))
  if (escalationOpen) return true
  if (!terminal) return true
  return conversation.kind === 'STORE_DRIVER'
    && order.returnPendingAt != null
    && order.returnConfirmedBy == null
}

/** Resolve one channel for an actor from DB state, or fail with a uniform NotFound. */
async function authorizeChannel(
  exec: Exec,
  actor: CommActor,
  orderId: string,
  conversationId: string,
  now: Date,
  opts: { lock?: boolean; adminEscalationId?: string } = {},
): Promise<ResolvedChannel> {
  const order = await loadOrder(exec, orderId, opts.lock ?? false)
  if (!order) notFound()

  // Tenant gate for participants (ADMIN is gated by an open escalation instead).
  if (actor.role === 'CUSTOMER' && actor.userId !== order.customerId) notFound()
  if (actor.role === 'STORE' && (!actor.storeId || actor.storeId !== order.storeId)) notFound()

  const lockConv = opts.lock ?? false
  let conversation: ConversationRow | undefined

  if (actor.role === 'ADMIN') {
    // ADMIN never enters by guessed order/kind. Exact open escalation id is mandatory.
    if (!opts.adminEscalationId) notFound()
    const q = exec
      .select()
      .from(orderConversations)
      .innerJoin(orderSupportEscalations, eq(orderSupportEscalations.conversationId, orderConversations.id))
      .where(and(
        eq(orderConversations.orderId, orderId),
        eq(orderConversations.id, conversationId),
        eq(orderSupportEscalations.id, opts.adminEscalationId),
        eq(orderSupportEscalations.status, 'OPEN'),
      ))
      .limit(1)
    const [row] = await (lockConv ? q.for('update') : q)
    conversation = row?.order_conversations
    if (!conversation) notFound()
    return {
      order,
      conversation,
      writable: conversation.driverAccess !== 'REVOKED',
      escalationOpen: true,
    }
  }

  const q = exec.select().from(orderConversations)
    .where(and(
      eq(orderConversations.id, conversationId),
      eq(orderConversations.orderId, orderId),
    ))
    .limit(1)
  const [row] = await (lockConv ? q.for('update') : q)
  conversation = row
  if (!conversation) notFound()
  if (!allowedKinds(actor.role).includes(conversation.kind)) notFound()

  // Driver identity binds to the exact immutable assignment generation. Revocation is an
  // immediate authorization loss, including read access; Customer/Store keep the auditable
  // history for their own order.
  if (
    actor.role === 'DRIVER'
    && (
      conversation.driverUserId !== actor.userId
      || !['ACTIVE', 'TERMINAL_RETAINED'].includes(conversation.driverAccess ?? '')
    )
  ) notFound()

  // A retained Driver channel is readable only within the 90-day retention window.
  if (conversation.driverAccess === 'TERMINAL_RETAINED') {
    if (!conversation.terminalAt
      || now.getTime() >= conversation.terminalAt.getTime() + COMMS_RETENTION_DAYS * DAY_MS) {
      notFound()
    }
  }

  const escalationOpen = await escalationOpenFor(exec, conversation.id)
  let correctionActive = false
  if (order.activeRecoveryRunId) {
    const [run] = await exec.select({ kind: incidentFulfillmentRuns.kind, status: incidentFulfillmentRuns.status })
      .from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, order.activeRecoveryRunId)).limit(1)
    correctionActive = run?.kind === 'CORRECTIVE' && ['PENDING', 'OFFERED', 'ASSIGNED', 'PICKED_UP'].includes(run.status)
  }
  return {
    order,
    conversation,
    writable: conversationWritable(order, conversation, escalationOpen, correctionActive),
    escalationOpen,
  }
}

async function unreadForConversations(exec: Exec, actorUserId: string, conversationIds: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>()
  if (conversationIds.length === 0) return map
  const rows = await exec.execute<{ conversation_id: string; unread: number }>(sql`
    select c.id as conversation_id, count(m.id)::int as unread
    from order_conversations c
    left join order_conversation_reads r on r.conversation_id = c.id and r.user_id = ${actorUserId}
    join order_messages m on m.conversation_id = c.id
      and m.sequence > coalesce(r.last_read_sequence, 0)
      and m.sender_user_id <> ${actorUserId}
      and m.content_purged_at is null
    where c.id in (${sql.join(conversationIds.map((id) => sql`${id}`), sql`, `)})
    group by c.id
  `)
  for (const row of rows) map.set(row.conversation_id, Number(row.unread))
  return map
}

async function lastMessageAtFor(exec: Exec, conversationIds: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  if (conversationIds.length === 0) return map
  const rows = await exec.execute<{ conversation_id: string; last_at: string | Date }>(sql`
    select conversation_id, max(created_at) as last_at
    from order_messages
    where conversation_id in (${sql.join(conversationIds.map((id) => sql`${id}`), sql`, `)})
    group by conversation_id
  `)
  for (const row of rows) map.set(row.conversation_id, new Date(row.last_at).toISOString())
  return map
}

/**
 * Cheap read-only access check used by routes to authorize a channel BEFORE consuming a
 * channel-scoped rate-limit subject, so an unauthorized probe never burns a bucket or
 * reveals that a channel exists.
 */
export async function assertChannelAccessible(db: Db, actor: CommActor, orderId: string, conversationId: string, now: Date): Promise<void> {
  await authorizeChannel(db, actor, orderId, conversationId, now)
}

export async function listAccessibleChannels(db: Db, actor: CommActor, orderId: string, now: Date): Promise<ChannelSummary[]> {
  if (actor.role === 'ADMIN') return []
  const order = await loadOrder(db, orderId, false)
  if (!order) return []
  if (actor.role === 'CUSTOMER' && actor.userId !== order.customerId) return []
  if (actor.role === 'STORE' && (!actor.storeId || actor.storeId !== order.storeId)) return []

  const rows = await db
    .select({
      conversation: orderConversations,
      taskOrigin: fulfillmentTasks.origin,
    })
    .from(orderConversations)
    .leftJoin(fulfillmentTasks, eq(orderConversations.taskId, fulfillmentTasks.id))
    .where(and(
      eq(orderConversations.orderId, orderId),
      inArray(orderConversations.kind, allowedKinds(actor.role)),
    ))
  const candidateRows = rows.filter(({ conversation }) =>
    actor.role !== 'DRIVER'
    || (
      conversation.driverUserId === actor.userId
      && ['ACTIVE', 'TERMINAL_RETAINED'].includes(conversation.driverAccess ?? '')
    ))
  const visibleRows = candidateRows.filter(({ conversation }) =>
    conversation.driverAccess !== 'TERMINAL_RETAINED'
    || (
      conversation.terminalAt != null
      && now.getTime() < conversation.terminalAt.getTime() + COMMS_RETENTION_DAYS * DAY_MS
    ))
  const candidateIds = visibleRows.map(({ conversation }) => conversation.id)
  const openEscalations = candidateIds.length === 0
    ? []
    : await db
      .select({ conversationId: orderSupportEscalations.conversationId })
      .from(orderSupportEscalations)
      .where(and(
        inArray(orderSupportEscalations.conversationId, candidateIds),
        eq(orderSupportEscalations.status, 'OPEN'),
      ))
  const escalated = new Set(openEscalations.map((row) => row.conversationId))
  let correctionActive = false
  if (order.activeRecoveryRunId) {
    const [run] = await db
      .select({ kind: incidentFulfillmentRuns.kind, status: incidentFulfillmentRuns.status })
      .from(incidentFulfillmentRuns)
      .where(eq(incidentFulfillmentRuns.id, order.activeRecoveryRunId))
      .limit(1)
    correctionActive = run?.kind === 'CORRECTIVE'
      && ['PENDING', 'OFFERED', 'ASSIGNED', 'PICKED_UP'].includes(run.status)
  }
  const resolved = visibleRows.map(({ conversation, taskOrigin }) => ({
    order,
    conversation,
    writable: conversationWritable(
      order,
      conversation,
      escalated.has(conversation.id),
      correctionActive,
    ),
    escalationOpen: escalated.has(conversation.id),
    taskOrigin,
  }))
  if (resolved.length === 0) return []
  const ids = resolved.map((r) => r.conversation.id)
  const readableIds = resolved
    .filter((item) => item.conversation.purgeAfter == null || item.conversation.purgeAfter > now)
    .map((item) => item.conversation.id)
  const [unread, lastAt] = await Promise.all([
    unreadForConversations(db, actor.userId, readableIds),
    lastMessageAtFor(db, ids),
  ])
  return resolved.map((r) => ({
    id: r.conversation.id,
    kind: r.conversation.kind,
    taskId: r.conversation.taskId,
    assignmentId: r.conversation.assignmentId,
    generationLabel: r.taskOrigin === 'ORIGINAL'
      ? 'PEDIDO_ORIGINAL'
      : r.taskOrigin === 'REMEDY' ? 'CORRECAO' : null,
    writable: r.writable,
    unreadCount: unread.get(r.conversation.id) ?? 0,
    lastMessageAt: lastAt.get(r.conversation.id) ?? null,
    escalationOpen: r.escalationOpen,
  }))
}

// --- Opaque keyset cursor over the monotonic sequence ---

function encodeCursor(sequence: number): string {
  return btoa(`s:${sequence}`).replace(/=+$/, '')
}
function decodeCursor(cursor: string): number {
  try {
    const raw = atob(cursor)
    const match = /^s:(\d+)$/.exec(raw)
    if (!match) throw new Error('bad cursor')
    const sequence = Number(match[1])
    if (!Number.isSafeInteger(sequence) || sequence <= 0) throw new Error('bad cursor')
    return sequence
  } catch {
    throw new OrderCommunicationError('Cursor inválido', 400)
  }
}

function toHistoryMessage(
  row: typeof orderMessages.$inferSelect,
  actorUserId: string,
  logicallyPurged = false,
): HistoryMessage {
  return {
    id: row.id,
    senderRole: row.senderRole,
    own: row.senderUserId === actorUserId,
    text: logicallyPurged ? null : row.content,
    purged: logicallyPurged || row.contentPurgedAt != null,
    createdAt: row.createdAt.toISOString(),
  }
}

export async function getChannelHistory(
  db: Db,
  actor: CommActor,
  orderId: string,
  conversationId: string,
  query: { limit: number; cursor?: string },
  now: Date,
  adminEscalationId?: string,
): Promise<{ messages: HistoryMessage[]; nextCursor: string | null }> {
  const { conversation } = await authorizeChannel(db, actor, orderId, conversationId, now, { adminEscalationId })
  const conditions = [eq(orderMessages.conversationId, conversation.id)]
  if (query.cursor) conditions.push(lt(orderMessages.sequence, decodeCursor(query.cursor)))
  const rows = await db
    .select()
    .from(orderMessages)
    .where(and(...conditions))
    .orderBy(desc(orderMessages.sequence))
    .limit(query.limit + 1)
  const hasMore = rows.length > query.limit
  const page = rows.slice(0, query.limit)
  const nextCursor = hasMore ? encodeCursor(page[page.length - 1]!.sequence) : null
  // The cron performs bounded physical deletion, but scheduler delay must never extend
  // the period in which message bodies remain visible.
  const logicallyPurged = conversation.purgeAfter != null && conversation.purgeAfter <= now
  const messages = page.reverse().map((row) => toHistoryMessage(row, actor.userId, logicallyPurged))
  return { messages, nextCursor }
}

export async function sendChannelMessage(
  db: Db,
  actor: CommActor,
  orderId: string,
  conversationId: string,
  input: { clientMessageId: string; text: string },
  now: Date,
  adminEscalationId?: string,
): Promise<{ message: HistoryMessage; created: boolean }> {
  const normalized = normalizeMessageText(input.text)
  if (!normalized.ok || normalized.codePoints < 1 || normalized.codePoints > MESSAGE_MAX_CODE_POINTS) {
    throw new OrderCommunicationError('Mensagem inválida', 400)
  }
  const text = normalized.text

  return db.transaction(async (tx) => {
    // Re-authorize under the order + conversation row locks.
    const { conversation, writable, escalationOpen } = await authorizeChannel(tx, actor, orderId, conversationId, now, {
      lock: true,
      adminEscalationId,
    })
    if (!writable) throw new OrderCommunicationError('Canal somente leitura', 409)

    // ON CONFLICT DO NOTHING keeps the transaction valid on a duplicate key (a raised
    // unique violation would poison the surrounding transaction). A concurrent duplicate
    // blocks on the conflicting key until the winner commits, then converges here.
    const inserted = await tx.insert(orderMessages).values({
      conversationId: conversation.id,
      senderUserId: actor.userId,
      senderRole: actor.role,
      content: text,
      clientMessageId: input.clientMessageId,
    }).onConflictDoNothing({
      target: [orderMessages.conversationId, orderMessages.senderUserId, orderMessages.clientMessageId],
    }).returning()
    if (inserted.length > 0) {
      if (actor.role === 'CUSTOMER') {
        await recordCustomerContactResponse(tx, orderId, actor.userId, inserted[0]!.id, now)
      }
      // Same-transaction Push outbox enqueue (FCM I/O happens later at dispatch, never here).
      await enqueueConversationMessagePush(tx, {
        conversationId: conversation.id, kind: conversation.kind, orderId,
        driverUserId: conversation.driverUserId, senderUserId: actor.userId,
        messageId: inserted[0]!.id, escalationOpen,
      })
      return { message: toHistoryMessage(inserted[0]!, actor.userId), created: true }
    }

    // Idempotent replay: same key. Exact same normalized text (or already purged) converges;
    // a different body is a conflict.
    const [existing] = await tx.select().from(orderMessages).where(and(
      eq(orderMessages.conversationId, conversation.id),
      eq(orderMessages.senderUserId, actor.userId),
      eq(orderMessages.clientMessageId, input.clientMessageId),
    )).limit(1)
    if (!existing) throw new OrderCommunicationError('Falha ao registrar mensagem', 409)
    if (existing.content == null || existing.content !== text) {
      throw new OrderCommunicationError('clientMessageId já usado com outro conteúdo', 409)
    }
    return { message: toHistoryMessage(existing, actor.userId), created: false }
  })
}

export async function markChannelRead(
  db: Db,
  actor: CommActor,
  orderId: string,
  conversationId: string,
  messageId: string,
  now: Date,
  adminEscalationId?: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const { conversation } = await authorizeChannel(tx, actor, orderId, conversationId, now, {
      lock: true,
      adminEscalationId,
    })
    const [message] = await tx
      .select({ id: orderMessages.id, sequence: orderMessages.sequence, conversationId: orderMessages.conversationId })
      .from(orderMessages)
      .where(eq(orderMessages.id, messageId))
      .limit(1)
    // The message must belong to the resolved channel; otherwise nothing is revealed.
    if (!message || message.conversationId !== conversation.id) notFound()

    await tx
      .insert(orderConversationReads)
      .values({ conversationId: conversation.id, userId: actor.userId, lastReadSequence: message.sequence, updatedAt: now })
      .onConflictDoUpdate({
        target: [orderConversationReads.conversationId, orderConversationReads.userId],
        set: {
          lastReadSequence: sql`greatest(${orderConversationReads.lastReadSequence}, excluded.last_read_sequence)`,
          updatedAt: now,
        },
      })
  })
}

/**
 * Set-based unread counts per order for the actor's accessible, non-revoked channels.
 * One grouped query — never a correlated query per order. ADMIN unread is served by the
 * support-queue path, not here.
 */
export async function unreadCountsByOrder(
  db: Db,
  actor: CommActor,
  orderIds: string[],
  now: Date,
): Promise<Record<string, number>> {
  if (orderIds.length === 0 || actor.role === 'ADMIN') return {}

  let visibility
  if (actor.role === 'CUSTOMER') {
    visibility = sql`o.customer_id = ${actor.userId} and c.kind in ('CUSTOMER_STORE','CUSTOMER_DRIVER') and (c.driver_access is null or c.driver_access <> 'REVOKED')`
  } else if (actor.role === 'STORE') {
    if (!actor.storeId) return {}
    visibility = sql`o.store_id = ${actor.storeId} and c.kind in ('CUSTOMER_STORE','STORE_DRIVER') and (c.driver_access is null or c.driver_access <> 'REVOKED')`
  } else {
    const retainedAfter = new Date(now.getTime() - COMMS_RETENTION_DAYS * DAY_MS).toISOString()
    visibility = sql`c.driver_user_id = ${actor.userId}
      and c.kind in ('CUSTOMER_DRIVER','STORE_DRIVER')
      and (
        c.driver_access = 'ACTIVE'
        or (c.driver_access = 'TERMINAL_RETAINED' and c.terminal_at > ${retainedAfter}::timestamptz)
      )`
  }

  const rows = await db.execute<{ order_id: string; unread: number }>(sql`
    select o.id as order_id, count(m.id)::int as unread
    from orders o
    join order_conversations c on c.order_id = o.id
    left join order_conversation_reads r on r.conversation_id = c.id and r.user_id = ${actor.userId}
    join order_messages m on m.conversation_id = c.id
      and m.sequence > coalesce(r.last_read_sequence, 0)
      and m.sender_user_id <> ${actor.userId}
      and m.content_purged_at is null
    where o.id in (${sql.join(orderIds.map((id) => sql`${id}`), sql`, `)})
      and ${visibility}
      and (c.purge_after is null or c.purge_after > ${now.toISOString()}::timestamptz)
    group by o.id
  `)

  const result: Record<string, number> = {}
  for (const row of rows) result[row.order_id] = Number(row.unread)
  return result
}

// --- Lifecycle hooks: called inside the order lifecycle transactions ---------
// These create, revoke, and retire channels atomically with the order/assignment
// mutation that causes them. They never perform Push or external I/O.

/** Idempotently open the CUSTOMER_STORE channel when the order first becomes Store-visible. */
export async function ensureCustomerStoreConversation(tx: DbTransaction, orderId: string): Promise<void> {
  await tx.insert(orderConversations).values({ orderId, kind: 'CUSTOMER_STORE' }).onConflictDoNothing()
}

/** Reopen the persistent Customer↔Store channel while a post-delivery correction is active. */
export async function reopenCustomerStoreConversation(tx: DbTransaction, orderId: string): Promise<void> {
  await ensureCustomerStoreConversation(tx, orderId)
  await tx.update(orderConversations).set({ terminalAt: null, purgeAfter: null })
    .where(and(eq(orderConversations.orderId, orderId), eq(orderConversations.kind, 'CUSTOMER_STORE')))
}

/** Open the two Driver channels for one exact immutable assignment-task generation. */
export async function openAssignmentTaskConversations(
  tx: DbTransaction,
  input: {
    orderId: string
    taskId: string
    assignmentId: string
    driverUserId: string
    now: Date
  },
): Promise<void> {
  void input.now
  const [scope] = await tx
    .select({
      orderId: fulfillmentTasks.orderId,
      driverUserId: deliveryAssignments.driverUserId,
    })
    .from(deliveryAssignmentTasks)
    .innerJoin(
      deliveryAssignments,
      eq(deliveryAssignmentTasks.assignmentId, deliveryAssignments.id),
    )
    .innerJoin(
      fulfillmentTasks,
      eq(deliveryAssignmentTasks.taskId, fulfillmentTasks.id),
    )
    .where(and(
      eq(deliveryAssignmentTasks.assignmentId, input.assignmentId),
      eq(deliveryAssignmentTasks.taskId, input.taskId),
      eq(deliveryAssignments.status, 'ACTIVE'),
    ))
    .limit(1)
  if (
    !scope
    || scope.orderId !== input.orderId
    || scope.driverUserId !== input.driverUserId
  ) {
    throw new OrderCommunicationError('Atribuição de comunicação mudou', 409)
  }

  await tx.insert(orderConversations).values([
    {
      orderId: input.orderId,
      kind: 'CUSTOMER_DRIVER',
      taskId: input.taskId,
      assignmentId: input.assignmentId,
      driverUserId: input.driverUserId,
      driverAccess: 'ACTIVE',
    },
    {
      orderId: input.orderId,
      kind: 'STORE_DRIVER',
      taskId: input.taskId,
      assignmentId: input.assignmentId,
      driverUserId: input.driverUserId,
      driverAccess: 'ACTIVE',
    },
  ]).onConflictDoNothing()

  const channels = await tx
    .select({ kind: orderConversations.kind, driverUserId: orderConversations.driverUserId })
    .from(orderConversations)
    .where(and(
      eq(orderConversations.taskId, input.taskId),
      eq(orderConversations.assignmentId, input.assignmentId),
    ))
  if (
    channels.length !== 2
    || channels.some((channel) => channel.driverUserId !== input.driverUserId)
  ) {
    throw new OrderCommunicationError('Atribuição de comunicação incoerente', 409)
  }
}

/** Revoke only the released generation; old Driver access disappears immediately. */
export async function revokeAssignmentConversations(
  tx: DbTransaction,
  assignmentId: string,
  reason: string,
  now: Date,
): Promise<void> {
  await tx
    .update(orderConversations)
    .set({ driverAccess: 'REVOKED', accessEndedAt: now, accessEndedReason: reason })
    .where(and(
      eq(orderConversations.assignmentId, assignmentId),
      eq(orderConversations.driverAccess, 'ACTIVE'),
    ))
}

/** Revoke one task that leaves a shared assignment while the other tasks keep their channels. */
export async function revokeTaskAssignmentConversations(
  tx: DbTransaction,
  taskId: string,
  assignmentId: string,
  reason: string,
  now: Date,
): Promise<void> {
  await tx
    .update(orderConversations)
    .set({ driverAccess: 'REVOKED', accessEndedAt: now, accessEndedReason: reason })
    .where(and(
      eq(orderConversations.taskId, taskId),
      eq(orderConversations.assignmentId, assignmentId),
      eq(orderConversations.driverAccess, 'ACTIVE'),
    ))
}

/** Retain a delivered task's exact channels read-only for the configured retention period. */
export async function retainTaskAssignmentConversations(
  tx: DbTransaction,
  taskId: string,
  assignmentId: string,
  now: Date,
): Promise<void> {
  const purgeAfter = new Date(now.getTime() + COMMS_RETENTION_DAYS * DAY_MS)
  await tx
    .update(orderConversations)
    .set({ driverAccess: 'TERMINAL_RETAINED', terminalAt: now, purgeAfter })
    .where(and(
      eq(orderConversations.taskId, taskId),
      eq(orderConversations.assignmentId, assignmentId),
      eq(orderConversations.driverAccess, 'ACTIVE'),
    ))
}

/**
 * Terminal transition: retain the final assigned Driver's channels read-only, mark every
 * channel terminal, and set the 90-day purge anchor — except channels with an OPEN escalation,
 * whose expiry stays paused until the escalation closes and recomputes it.
 */
export async function markOrderConversationsTerminal(tx: DbTransaction, orderId: string, now: Date): Promise<void> {
  await tx
    .update(orderConversations)
    .set({ driverAccess: 'TERMINAL_RETAINED' })
    .where(and(eq(orderConversations.orderId, orderId), eq(orderConversations.driverAccess, 'ACTIVE')))
  await tx
    .update(orderConversations)
    .set({ terminalAt: now })
    .where(and(eq(orderConversations.orderId, orderId), isNull(orderConversations.terminalAt)))
  const purgeAfter = new Date(now.getTime() + COMMS_RETENTION_DAYS * DAY_MS)
  await tx
    .update(orderConversations)
    .set({ purgeAfter })
    .where(and(
      eq(orderConversations.orderId, orderId),
      isNull(orderConversations.purgeAfter),
      notExists(
        tx
          .select({ one: sql`1` })
          .from(orderSupportEscalations)
          .where(and(
            eq(orderSupportEscalations.conversationId, orderConversations.id),
            eq(orderSupportEscalations.status, 'OPEN'),
          )),
      ),
    ))
}

// --- Support escalation + ADMIN queue -----------------------------------------

export type SupportEscalationRow = typeof orderSupportEscalations.$inferSelect

/**
 * A participant escalates one of their accessible channels. The description becomes the
 * opening message (stored once, referenced by the escalation). The conversation row lock
 * serializes concurrent opens so at most one escalation and one opening message exist.
 */
export async function openSupportEscalation(
  db: Db,
  actor: CommActor,
  orderId: string,
  conversationId: string,
  input: OpenSupportEscalationInput,
  now: Date,
): Promise<{ escalation: SupportEscalationRow; openingMessage: HistoryMessage; created: boolean }> {
  const normalized = normalizeMessageText(input.description)
  if (!normalized.ok
    || normalized.codePoints < SUPPORT_DESCRIPTION_MIN_CODE_POINTS
    || normalized.codePoints > MESSAGE_MAX_CODE_POINTS) {
    throw new OrderCommunicationError('Descrição inválida', 400)
  }
  const description = normalized.text

  return db.transaction(async (tx) => {
    const { conversation } = await authorizeChannel(tx, actor, orderId, conversationId, now, { lock: true })
    // Escalation allowed while active or within 30 days after terminal state.
    if (conversation.terminalAt
      && now.getTime() >= conversation.terminalAt.getTime() + COMMS_ESCALATION_WINDOW_DAYS * DAY_MS) {
      throw new OrderCommunicationError('Prazo para abrir atendimento encerrado', 409)
    }

    // Idempotent replay by request key (regardless of current status).
    const [byKey] = await tx.select().from(orderSupportEscalations).where(and(
      eq(orderSupportEscalations.conversationId, conversation.id),
      eq(orderSupportEscalations.openingRequestKey, input.clientRequestId),
    )).limit(1)
    if (byKey) {
      const [msg] = await tx.select().from(orderMessages).where(eq(orderMessages.id, byKey.openingMessageId)).limit(1)
      if (!msg || msg.content == null || msg.content !== description || byKey.reason !== input.reason) {
        throw new OrderCommunicationError('clientRequestId já usado com outro conteúdo', 409)
      }
      return { escalation: byKey, openingMessage: toHistoryMessage(msg!, actor.userId), created: false }
    }
    // Another open escalation with a different key → conflict (only one open per channel).
    const [alreadyOpen] = await tx.select().from(orderSupportEscalations).where(and(
      eq(orderSupportEscalations.conversationId, conversation.id),
      eq(orderSupportEscalations.status, 'OPEN'),
    )).limit(1)
    if (alreadyOpen) throw new OrderCommunicationError('Já existe um atendimento aberto neste canal', 409)

    // The description is the opening message; the client request key is its idempotency key.
    const insertedMsg = await tx.insert(orderMessages).values({
      conversationId: conversation.id, senderUserId: actor.userId, senderRole: actor.role,
      content: description, clientMessageId: input.clientRequestId,
    }).onConflictDoNothing({
      target: [orderMessages.conversationId, orderMessages.senderUserId, orderMessages.clientMessageId],
    }).returning()
    // The conversation lock serializes escalation opens and ordinary sends. If this
    // key already belongs to an ordinary message, it must never be promoted into an
    // escalation even when its text happens to match.
    const openingMessage = insertedMsg[0]
    if (!openingMessage) {
      throw new OrderCommunicationError('clientRequestId já usado com outro conteúdo', 409)
    }

    const insertedEsc = await tx.insert(orderSupportEscalations).values({
      conversationId: conversation.id, orderId, openerUserId: actor.userId, openerRole: actor.role,
      reason: input.reason, openingMessageId: openingMessage!.id, openingRequestKey: input.clientRequestId,
    }).onConflictDoNothing().returning()
    if (insertedEsc.length === 0) {
      const [again] = await tx.select().from(orderSupportEscalations).where(and(
        eq(orderSupportEscalations.conversationId, conversation.id),
        eq(orderSupportEscalations.openingRequestKey, input.clientRequestId),
      )).limit(1)
      if (again) return { escalation: again, openingMessage: toHistoryMessage(openingMessage!, actor.userId), created: false }
      throw new OrderCommunicationError('Já existe um atendimento aberto neste canal', 409)
    }
    // Opening an escalation pauses content expiry for the channel.
    await tx.update(orderConversations).set({ purgeAfter: null }).where(eq(orderConversations.id, conversation.id))
    // Opening description → support message to the other participants + ADMINs; plus a queue alert.
    await enqueueConversationMessagePush(tx, {
      conversationId: conversation.id, kind: conversation.kind, orderId,
      driverUserId: conversation.driverUserId, senderUserId: actor.userId,
      messageId: openingMessage!.id, escalationOpen: true,
    })
    await enqueueEscalationOpenedPush(tx, { escalationId: insertedEsc[0]!.id, orderId, openerUserId: actor.userId })
    return { escalation: insertedEsc[0]!, openingMessage: toHistoryMessage(openingMessage!, actor.userId), created: true }
  })
}

async function loadEscalationChannel(exec: Exec, escalationId: string) {
  const [row] = await exec
    .select({
      id: orderSupportEscalations.id,
      status: orderSupportEscalations.status,
      closeRequestKey: orderSupportEscalations.closeRequestKey,
      conversationId: orderSupportEscalations.conversationId,
      orderId: orderConversations.orderId,
      kind: orderConversations.kind,
    })
    .from(orderSupportEscalations)
    .innerJoin(orderConversations, eq(orderConversations.id, orderSupportEscalations.conversationId))
    .where(eq(orderSupportEscalations.id, escalationId))
    .limit(1)
  if (!row) notFound()
  return row
}

export async function assertSupportEscalationAccessible(
  db: Db,
  adminActor: CommActor,
  escalationId: string,
  now: Date,
): Promise<void> {
  if (adminActor.role !== 'ADMIN') notFound()
  const channel = await loadEscalationChannel(db, escalationId)
  await authorizeChannel(db, adminActor, channel.orderId, channel.conversationId, now, { adminEscalationId: escalationId })
}

/** ADMIN closes an escalation with a resolution code and a private internal note. */
export async function closeSupportEscalation(
  db: Db,
  adminActor: CommActor,
  escalationId: string,
  input: CloseSupportEscalationInput,
  now: Date,
): Promise<{ escalation: SupportEscalationRow; created: boolean }> {
  if (adminActor.role !== 'ADMIN') notFound()
  const normalized = normalizeMessageText(input.internalNote)
  if (!normalized.ok
    || normalized.codePoints < SUPPORT_DESCRIPTION_MIN_CODE_POINTS
    || normalized.codePoints > MESSAGE_MAX_CODE_POINTS) {
    throw new OrderCommunicationError('Nota interna inválida', 400)
  }
  const internalNote = normalized.text
  // Read identifiers without locks, then revalidate the relationship under the canonical
  // orders → conversations → escalations lock order inside the transaction.
  const metadata = await loadEscalationChannel(db, escalationId)
  try {
    return await db.transaction(async (tx) => {
      const order = await loadOrder(tx, metadata.orderId, true)
      if (!order) notFound()
      const [conversation] = await tx.select().from(orderConversations).where(and(
        eq(orderConversations.id, metadata.conversationId),
        eq(orderConversations.orderId, metadata.orderId),
        eq(orderConversations.kind, metadata.kind),
      )).for('update').limit(1)
      if (!conversation) notFound()
      const [esc] = await tx.select().from(orderSupportEscalations).where(and(
        eq(orderSupportEscalations.id, escalationId),
        eq(orderSupportEscalations.conversationId, conversation.id),
      )).for('update').limit(1)
      if (!esc) notFound()
      if (esc.status === 'CLOSED') {
        if (
          esc.closeRequestKey === input.clientRequestId
          && esc.resolutionCode === input.resolutionCode
          && esc.internalNote != null
          && esc.internalNote === internalNote
        ) return { escalation: esc, created: false }
        throw new OrderCommunicationError('Atendimento já encerrado', 409)
      }
      const [keyOwner] = await tx.select({ id: orderSupportEscalations.id })
        .from(orderSupportEscalations)
        .where(eq(orderSupportEscalations.closeRequestKey, input.clientRequestId))
        .limit(1)
      if (keyOwner && keyOwner.id !== escalationId) {
        throw new OrderCommunicationError('clientRequestId já usado em outro atendimento', 409)
      }
      const [closed] = await tx.update(orderSupportEscalations).set({
        status: 'CLOSED', closedAt: now, closerAdminId: adminActor.userId,
        resolutionCode: input.resolutionCode, internalNote, closeRequestKey: input.clientRequestId,
      }).where(and(eq(orderSupportEscalations.id, escalationId), eq(orderSupportEscalations.status, 'OPEN'))).returning()
      if (!closed) notFound()
      // Recompute expiry: later of terminal time or closure, then 90 days. Active channels never purge.
      if (conversation.terminalAt) {
        const anchor = Math.max(conversation.terminalAt.getTime(), now.getTime())
        await tx.update(orderConversations)
          .set({ purgeAfter: new Date(anchor + COMMS_RETENTION_DAYS * DAY_MS) })
          .where(eq(orderConversations.id, esc.conversationId))
      }
      await enqueueEscalationClosedPush(tx, {
        escalationId, conversationKind: conversation.kind, orderId: esc.orderId,
        driverUserId: conversation.driverUserId, closerUserId: adminActor.userId,
      })
      return { escalation: closed, created: true }
    })
  } catch (error) {
    // Two different escalations can race with the same globally unique close key.
    // Translate only the exact constraint; unrelated database failures remain visible.
    if (postgresUniqueConstraint(error) === 'order_support_escalations_close_request_unique') {
      throw new OrderCommunicationError('clientRequestId já usado em outro atendimento', 409)
    }
    throw error
  }
}

export type SupportQueueItem = {
  id: string
  orderId: string
  kind: OrderConversationKind
  reason: string
  status: SupportEscalationStatus
  openedAt: string
  closedAt: string | null
  unreadCount: number
}

type SupportQueueCursor = { openedAt: Date; id: string }

function encodeSupportQueueCursor(row: { openedAt: Date; id: string }): string {
  return btoa(JSON.stringify([row.openedAt.toISOString(), row.id])).replace(/=+$/, '')
}

function decodeSupportQueueCursor(cursor: string): SupportQueueCursor {
  try {
    const parsed = JSON.parse(atob(cursor)) as unknown
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string') {
      throw new Error('bad cursor')
    }
    const openedAt = new Date(parsed[0])
    if (!Number.isFinite(openedAt.getTime()) || !/^[0-9a-f-]{36}$/i.test(parsed[1])) throw new Error('bad cursor')
    return { openedAt, id: parsed[1] }
  } catch {
    throw new OrderCommunicationError('Cursor inválido', 400)
  }
}

/** ADMIN queue: keyset by openedAt, safe metadata only (no message preview). */
export async function listSupportEscalations(
  db: Db,
  adminActor: CommActor,
  query: { status: SupportEscalationStatus; cursor?: string; limit: number },
  now: Date,
): Promise<{ items: SupportQueueItem[]; nextCursor: string | null }> {
  void now
  if (adminActor.role !== 'ADMIN') notFound()
  const conditions = [eq(orderSupportEscalations.status, query.status)]
  if (query.cursor) {
    const cursor = decodeSupportQueueCursor(query.cursor)
    conditions.push(or(
      lt(orderSupportEscalations.openedAt, cursor.openedAt),
      and(eq(orderSupportEscalations.openedAt, cursor.openedAt), lt(orderSupportEscalations.id, cursor.id)),
    )!)
  }
  const rows = await db
    .select({
      id: orderSupportEscalations.id,
      orderId: orderSupportEscalations.orderId,
      reason: orderSupportEscalations.reason,
      status: orderSupportEscalations.status,
      openedAt: orderSupportEscalations.openedAt,
      closedAt: orderSupportEscalations.closedAt,
      kind: orderConversations.kind,
    })
    .from(orderSupportEscalations)
    .innerJoin(orderConversations, eq(orderConversations.id, orderSupportEscalations.conversationId))
    .where(and(...conditions))
    .orderBy(desc(orderSupportEscalations.openedAt), desc(orderSupportEscalations.id))
    .limit(query.limit + 1)
  const hasMore = rows.length > query.limit
  const page = rows.slice(0, query.limit)
  const unreadRows = page.length === 0 || query.status !== 'OPEN' ? [] : await db.execute<{
    escalation_id: string
    unread: number
  }>(sql`
    select e.id as escalation_id, count(m.id)::int as unread
    from order_support_escalations e
    join order_messages m on m.conversation_id = e.conversation_id
      and m.sender_user_id <> ${adminActor.userId}
      and m.content_purged_at is null
    left join order_conversation_reads r
      on r.conversation_id = e.conversation_id and r.user_id = ${adminActor.userId}
    where e.id in (${sql.join(page.map((row) => sql`${row.id}`), sql`, `)})
      and m.sequence > coalesce(r.last_read_sequence, 0)
    group by e.id
  `)
  const unread = new Map(unreadRows.map((row) => [row.escalation_id, Number(row.unread)]))
  const items: SupportQueueItem[] = page.map((r) => ({
    id: r.id, orderId: r.orderId, kind: r.kind, reason: r.reason, status: r.status,
    openedAt: r.openedAt.toISOString(), closedAt: r.closedAt ? r.closedAt.toISOString() : null,
    unreadCount: unread.get(r.id) ?? 0,
  }))
  const nextCursor = hasMore ? encodeSupportQueueCursor(page[page.length - 1]!) : null
  return { items, nextCursor }
}

/** ADMIN escalation detail: lifecycle metadata only. Never the internal note or message bodies. */
export async function getSupportEscalationDetail(db: Db, adminActor: CommActor, escalationId: string): Promise<{
  id: string; orderId: string; kind: OrderConversationKind; reason: string; status: SupportEscalationStatus
  openerRole: string; openedAt: string; closedAt: string | null; resolutionCode: string | null; unreadCount: number
}> {
  if (adminActor.role !== 'ADMIN') notFound()
  const [row] = await db
    .select({
      id: orderSupportEscalations.id,
      orderId: orderSupportEscalations.orderId,
      reason: orderSupportEscalations.reason,
      status: orderSupportEscalations.status,
      openerRole: orderSupportEscalations.openerRole,
      openedAt: orderSupportEscalations.openedAt,
      closedAt: orderSupportEscalations.closedAt,
      resolutionCode: orderSupportEscalations.resolutionCode,
      kind: orderConversations.kind,
    })
    .from(orderSupportEscalations)
    .innerJoin(orderConversations, eq(orderConversations.id, orderSupportEscalations.conversationId))
    .where(eq(orderSupportEscalations.id, escalationId))
    .limit(1)
  if (!row) notFound()
  const unreadRows = row.status === 'OPEN' ? await db.execute<{ unread: number }>(sql`
    select count(m.id)::int as unread
    from order_messages m
    left join order_conversation_reads r
      on r.conversation_id = m.conversation_id and r.user_id = ${adminActor.userId}
    where m.conversation_id = (select conversation_id from order_support_escalations where id = ${escalationId})
      and m.sender_user_id <> ${adminActor.userId}
      and m.content_purged_at is null
      and m.sequence > coalesce(r.last_read_sequence, 0)
  `) : []
  return {
    id: row.id, orderId: row.orderId, kind: row.kind, reason: row.reason, status: row.status,
    openerRole: row.openerRole, openedAt: row.openedAt.toISOString(),
    closedAt: row.closedAt ? row.closedAt.toISOString() : null, resolutionCode: row.resolutionCode,
    unreadCount: Number(unreadRows[0]?.unread ?? 0),
  }
}

/** ADMIN reads the escalated channel's history — allowed only while the escalation is open. */
export async function getSupportEscalationMessages(
  db: Db,
  adminActor: CommActor,
  escalationId: string,
  query: { limit: number; cursor?: string },
  now: Date,
): Promise<{ messages: HistoryMessage[]; nextCursor: string | null }> {
  const channel = await loadEscalationChannel(db, escalationId)
  return getChannelHistory(db, adminActor, channel.orderId, channel.conversationId, query, now, escalationId)
}

/** ADMIN reply into the escalated channel (same normalization/idempotency/limits as participants). */
export async function sendSupportEscalationMessage(
  db: Db,
  adminActor: CommActor,
  escalationId: string,
  input: { clientMessageId: string; text: string },
  now: Date,
): Promise<{ message: HistoryMessage; created: boolean }> {
  const channel = await loadEscalationChannel(db, escalationId)
  return sendChannelMessage(db, adminActor, channel.orderId, channel.conversationId, input, now, escalationId)
}

export async function markSupportEscalationRead(
  db: Db,
  adminActor: CommActor,
  escalationId: string,
  messageId: string,
  now: Date,
): Promise<void> {
  const channel = await loadEscalationChannel(db, escalationId)
  await markChannelRead(db, adminActor, channel.orderId, channel.conversationId, messageId, now, escalationId)
}
