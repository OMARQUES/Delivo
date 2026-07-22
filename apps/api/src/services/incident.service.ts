import { and, eq, isNull, sql } from 'drizzle-orm'
import type {
  CustomerRemedyPreference,
  IncidentErrorCode,
  IncidentOriginRole,
  IncidentOutcome,
  IncidentResponsibility,
  IncidentState,
  IncidentType,
  StoreClaimDecision,
} from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import { deliveryLocationProofs, incidentEvidence, orderIncidentEvents, orderIncidents, orders } from '../db/schema'
import { enqueueOrderPushEvent } from '../push/enqueue.service'

type Tx = DbTransaction

/**
 * OPS-EXCEPTIONS-01: incident kernel. Every incident mutation locks the commercial order
 * first, is tenant/role checked by the caller, carries a client request key, and is safe to
 * retry. A repeated key returns the same result; the same key with a different intent is a
 * conflict. Errors carry a sanitized stable code mapped to Portuguese UI text by the routes.
 */
export class IncidentError extends Error {
  constructor(
    readonly code: IncidentErrorCode | 'INCIDENT_NOT_FOUND',
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422 = 409,
  ) {
    super(message)
    this.name = 'IncidentError'
  }
}

/** Returns the violated constraint name if this is a Postgres unique violation, else null. */
export function uniqueViolationConstraint(error: unknown): string | null {
  let current: unknown = error
  while (current && typeof current === 'object') {
    if ('code' in current && (current as { code?: unknown }).code === '23505') {
      const name = (current as { constraint_name?: unknown }).constraint_name
      return typeof name === 'string' ? name : ''
    }
    current = 'cause' in current ? (current as { cause?: unknown }).cause : undefined
  }
  return null
}

export type OrderLock = typeof orders.$inferSelect

/** Lock the commercial order row FOR UPDATE; the mandatory first step of any incident write. */
export async function lockOrder(tx: Tx, orderId: string): Promise<OrderLock> {
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update')
  if (!order) throw new IncidentError('INCIDENT_NOT_FOUND', 'Pedido não encontrado', 404)
  return order
}

/** The single active (open) incident for an order, if any. Locks it FOR UPDATE. */
export async function lockActiveIncident(tx: Tx, orderId: string) {
  const [incident] = await tx.select().from(orderIncidents)
    .where(and(eq(orderIncidents.orderId, orderId), isNull(orderIncidents.closedAt)))
    .for('update')
  return incident ?? null
}

export async function getIncidentById(tx: Tx | Db, incidentId: string) {
  const [incident] = await tx.select().from(orderIncidents).where(eq(orderIncidents.id, incidentId)).limit(1)
  return incident ?? null
}

/**
 * Find a prior command event for this commercial order and request key. Commands that can
 * close their incident must use this before checking the current order/incident state so an
 * exact network retry still succeeds after the first transition completed.
 */
export async function findOrderRequestEvent(tx: Tx | Db, orderId: string, requestKey: string) {
  const [event] = await tx.select().from(orderIncidentEvents).where(and(
    eq(orderIncidentEvents.orderId, orderId),
    eq(orderIncidentEvents.requestKey, requestKey),
  )).orderBy(orderIncidentEvents.createdAt).limit(1)
  return event ?? null
}

export function assertReplayIntent(
  event: typeof orderIncidentEvents.$inferSelect,
  input: { actorUserId: string | null; allowedCodes: readonly string[] },
): void {
  if (event.actorUserId !== input.actorUserId || !input.allowedCodes.includes(event.code)) {
    throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição já usada para outra ação')
  }
}

export type OpenIncidentInput = {
  orderId: string
  storeId: string
  customerId: string
  type: IncidentType
  originRole: IncidentOriginRole
  originUserId: string | null
  requestKey: string
  state?: IncidentState
  holdsStoreProceeds?: boolean
  customerPreference?: CustomerRemedyPreference | null
  selectedResolution?: StoreClaimDecision | null
  responsibility?: IncidentResponsibility | null
  publicReasonCode?: string | null
  privateNote?: string | null
  responseWindowMinutes?: number | null
  contactWindowMinutes?: number | null
  currentDeadlineAt?: Date | null
  supportEscalationId?: string | null
  /** Structured code for the immutable opening event (default 'OPENED'). */
  openCode?: string
}

export type OpenIncidentResult = {
  incident: typeof orderIncidents.$inferSelect
  replayed: boolean
}

/**
 * Open the single active incident for an order. The caller must already hold the order lock.
 * Idempotent: retrying with the same (actor, requestKey) returns the existing incident; a
 * genuine second concurrent open loses the unique race and gets INCIDENT_ALREADY_ACTIVE.
 */
export async function openIncident(tx: Tx, input: OpenIncidentInput): Promise<OpenIncidentResult> {
  const openCode = input.openCode ?? 'OPENED'
  try {
    // Savepoint: a lost one-active race aborts only this nested block, leaving the outer
    // transaction usable so we can inspect the existing incident for an idempotent replay.
    const incident = await tx.transaction(async (sp) => {
      const [created] = await sp.insert(orderIncidents).values({
        orderId: input.orderId,
        storeId: input.storeId,
        customerId: input.customerId,
        type: input.type,
        state: input.state ?? 'OPEN',
        originRole: input.originRole,
        originUserId: input.originUserId,
        holdsStoreProceeds: input.holdsStoreProceeds ?? false,
        customerPreference: input.customerPreference ?? null,
        selectedResolution: input.selectedResolution ?? null,
        responsibility: input.responsibility ?? null,
        publicReasonCode: input.publicReasonCode ?? null,
        privateNote: input.privateNote ?? null,
        responseWindowMinutes: input.responseWindowMinutes ?? null,
        contactWindowMinutes: input.contactWindowMinutes ?? null,
        currentDeadlineAt: input.currentDeadlineAt ?? null,
        supportEscalationId: input.supportEscalationId ?? null,
      }).returning()
      if (!created) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Não foi possível abrir o incidente')
      await sp.insert(orderIncidentEvents).values({
        incidentId: created.id,
        orderId: input.orderId,
        actorRole: input.originRole,
        actorUserId: input.originUserId,
        code: openCode,
        requestKey: input.requestKey,
      })
      await enqueueOrderPushEvent(sp, {
        kind: 'INCIDENT_UPDATED', occurrenceId: created.id, orderId: input.orderId,
        audiences: ['CUSTOMER', 'STORE', 'DRIVER'], actorUserId: input.originUserId,
        reasonCode: openCode,
      })
      return created
    })
    return { incident, replayed: false }
  } catch (error) {
    const constraint = uniqueViolationConstraint(error)
    if (constraint === null) throw error
    // Another active incident already exists. If it is the same idempotent open, replay it.
    const existing = await lockActiveIncident(tx, input.orderId)
    if (existing) {
      const [priorOpen] = await tx.select().from(orderIncidentEvents)
        .where(and(
          eq(orderIncidentEvents.incidentId, existing.id),
          eq(orderIncidentEvents.requestKey, input.requestKey),
        ))
        .limit(1)
      if (priorOpen && priorOpen.actorUserId === input.originUserId && priorOpen.code === openCode) {
        return { incident: existing, replayed: true }
      }
    }
    throw new IncidentError('INCIDENT_ALREADY_ACTIVE', 'Já existe um incidente ativo para este pedido')
  }
}

export type RecordEventInput = {
  incidentId: string
  orderId: string
  actorRole: IncidentOriginRole
  actorUserId: string | null
  code: string
  requestKey: string
}

export type RecordEventResult = {
  event: typeof orderIncidentEvents.$inferSelect
  replayed: boolean
}

/**
 * Append an immutable incident event. Idempotent per (incident, requestKey): a replay with the
 * same actor/code returns the stored event; the same key with a different intent is a
 * REQUEST_KEY_CONFLICT. Callers use this as the idempotency guard at the start of a command.
 */
export async function recordIncidentEvent(tx: Tx, input: RecordEventInput): Promise<RecordEventResult> {
  try {
    // Savepoint so a duplicate-key insert does not abort the caller's transaction.
    const event = await tx.transaction(async (sp) => {
      const [row] = await sp.insert(orderIncidentEvents).values({
        incidentId: input.incidentId,
        orderId: input.orderId,
        actorRole: input.actorRole,
        actorUserId: input.actorUserId,
        code: input.code,
        requestKey: input.requestKey,
      }).returning()
      if (!row) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Falha ao registrar evento')
      return row
    })
    return { event, replayed: false }
  } catch (error) {
    if (uniqueViolationConstraint(error) === null) throw error
    const [existing] = await tx.select().from(orderIncidentEvents)
      .where(and(
        eq(orderIncidentEvents.incidentId, input.incidentId),
        eq(orderIncidentEvents.requestKey, input.requestKey),
      ))
      .limit(1)
    if (!existing) throw error
    const sameActor = existing.actorUserId === input.actorUserId
    if (!sameActor || existing.code !== input.code) {
      throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição já usada para outra ação')
    }
    return { event: existing, replayed: true }
  }
}

export type IncidentPatch = Partial<{
  state: IncidentState
  customerPreference: CustomerRemedyPreference | null
  correctionAddressId: string | null
  selectedResolution: StoreClaimDecision | null
  responsibility: IncidentResponsibility | null
  holdsStoreProceeds: boolean
  currentDeadlineAt: Date | null
  responseWindowMinutes: number | null
  contactWindowMinutes: number | null
  publicReasonCode: string | null
  privateNote: string | null
  supportEscalationId: string | null
}>

/** Update mutable incident fields. Never touches closed history (guarded by caller state). */
export async function transitionIncident(tx: Tx, incidentId: string, patch: IncidentPatch) {
  const [row] = await tx.update(orderIncidents)
    .set({ ...patch })
    .where(and(eq(orderIncidents.id, incidentId), isNull(orderIncidents.closedAt)))
    .returning()
  if (!row) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não está mais ativo')
  await enqueueOrderPushEvent(tx, {
    kind: 'INCIDENT_UPDATED', occurrenceId: `${incidentId}:${row.updatedAt.toISOString()}`, orderId: row.orderId,
    audiences: ['CUSTOMER', 'STORE', 'DRIVER'], reasonCode: `STATE_${row.state}`,
  })
  return row
}

export type CloseIncidentInput = {
  outcome: IncidentOutcome
  responsibility?: IncidentResponsibility | null
  publicReasonCode?: string | null
}

/** Atomically resolve the incident: set terminal outcome + closedAt in the RESOLVED state. */
export async function closeIncident(tx: Tx, incidentId: string, input: CloseIncidentInput) {
  const closedAt = new Date()
  const purgeAfter = new Date(closedAt.getTime() + 90 * 86_400_000)
  const [row] = await tx.update(orderIncidents)
    .set({
      state: 'RESOLVED',
      outcome: input.outcome,
      responsibility: input.responsibility ?? sql`${orderIncidents.responsibility}`,
      publicReasonCode: input.publicReasonCode ?? sql`${orderIncidents.publicReasonCode}`,
      closedAt,
      currentDeadlineAt: null,
      holdsStoreProceeds: false,
    })
    .where(and(eq(orderIncidents.id, incidentId), isNull(orderIncidents.closedAt)))
    .returning()
  if (!row) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não está mais ativo')
  await enqueueOrderPushEvent(tx, {
    kind: 'INCIDENT_UPDATED', occurrenceId: `${incidentId}:${closedAt.toISOString()}`, orderId: row.orderId,
    audiences: ['CUSTOMER', 'STORE', 'DRIVER'], reasonCode: `OUTCOME_${row.outcome}`,
  })
  await tx.update(incidentEvidence).set({ expiresAt: purgeAfter }).where(and(
    eq(incidentEvidence.incidentId, incidentId), isNull(incidentEvidence.deletedAt),
  ))
  await tx.update(deliveryLocationProofs).set({ closedAt, purgeAfterAt: purgeAfter }).where(and(
    eq(deliveryLocationProofs.incidentId, incidentId), isNull(deliveryLocationProofs.purgedAt),
  ))
  return row
}

/** Immutable event history for an incident (oldest first). */
export async function listIncidentEvents(tx: Tx | Db, incidentId: string) {
  return tx.select().from(orderIncidentEvents)
    .where(eq(orderIncidentEvents.incidentId, incidentId))
    .orderBy(orderIncidentEvents.createdAt)
}
