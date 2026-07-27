import { and, eq, isNull, sql } from 'drizzle-orm'
import type {
  IncidentFamily,
  IncidentOriginRole,
  IncidentOutcome,
  IncidentState,
  IncidentType,
  IncidentVisibility,
} from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import { fulfillmentIncidentEvents, fulfillmentIncidents, incidentEvidence, orders } from '../db/schema'
import { enqueueOrderPushEvent } from '../push/enqueue.service'
import { IncidentError, uniqueViolationConstraint } from './incident.service'
import type { FulfillmentCommandActor } from './fulfillment-command.service'
import {
  assertSystemDeadlineLease,
  cancelDeadline,
  scheduleDeadline,
} from './workflow-deadline.service'

/**
 * OPS-EXCEPTIONS-01 phase 6: the typed-incident kernel.
 *
 * A single operational envelope per order. Family tables keep their typed payload while the
 * envelope owns the shared state, deadline, hold, and terminal outcome. The kernel provides:
 * lock-ordered open (idempotent, conflict-atomic), immutable idempotent events, mutable-field
 * transition, close/outcome, and tenant/visibility checks. Deadlines are scheduled through the
 * workflow-deadline kernel; evidence/location integration reuses the existing minimized stores.
 */

export type OpenFulfillmentIncidentInput = {
  orderId: string
  storeId: string
  customerId: string
  family: IncidentFamily
  type: IncidentType
  conflictKey: string
  originRole: IncidentOriginRole
  originUserId: string | null
  requestKey: string
  visibility?: IncidentVisibility
  affectedTaskId?: string | null
  affectedAssignmentId?: string | null
  holdsStoreProceeds?: boolean
  currentDeadlineAt?: Date | null
  publicReasonCode?: string | null
  privateNote?: string | null
  openCode?: string
}

export type OpenFulfillmentIncidentResult = {
  incident: typeof fulfillmentIncidents.$inferSelect
  replayed: boolean
}

function incidentPushAudiences(
  visibility: IncidentVisibility,
): readonly ('CUSTOMER' | 'STORE')[] {
  return visibility === 'CUSTOMER' ? ['CUSTOMER', 'STORE'] : ['STORE']
}

/**
 * Open an incident. The caller must already hold the order lock. Idempotent: an exact retry
 * (same conflict key, requestKey, actor, openCode) returns the existing incident; a genuine
 * second operational incident on the order fails atomically with INCIDENT_ALREADY_ACTIVE.
 */
export async function openFulfillmentIncident(
  tx: DbTransaction,
  input: OpenFulfillmentIncidentInput,
): Promise<OpenFulfillmentIncidentResult> {
  const openCode = input.openCode ?? 'OPENED'
  try {
    const incident = await tx.transaction(async (sp) => {
      const [created] = await sp.insert(fulfillmentIncidents).values({
        orderId: input.orderId,
        storeId: input.storeId,
        customerId: input.customerId,
        family: input.family,
        type: input.type,
        conflictKey: input.conflictKey,
        originRole: input.originRole,
        originUserId: input.originUserId,
        visibility: input.visibility ?? 'INTERNAL',
        affectedTaskId: input.affectedTaskId ?? null,
        affectedAssignmentId: input.affectedAssignmentId ?? null,
        holdsStoreProceeds: input.holdsStoreProceeds ?? false,
        currentDeadlineAt: input.currentDeadlineAt ?? null,
        publicReasonCode: input.publicReasonCode ?? null,
        privateNote: input.privateNote ?? null,
      }).returning()
      if (!created) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Não foi possível abrir o incidente')
      await sp.insert(fulfillmentIncidentEvents).values({
        incidentId: created.id,
        orderId: input.orderId,
        actorRole: input.originRole,
        actorUserId: input.originUserId,
        code: openCode,
        requestKey: input.requestKey,
      })
      await enqueueOrderPushEvent(sp, {
        kind: 'INCIDENT_UPDATED', occurrenceId: created.id, orderId: input.orderId,
        audiences: incidentPushAudiences(created.visibility),
        actorUserId: input.originUserId,
        reasonCode: openCode,
      })
      return created
    })
    return { incident, replayed: false }
  } catch (error) {
    if (uniqueViolationConstraint(error) === null) throw error
    const [existing] = await tx.select().from(fulfillmentIncidents)
      .where(and(eq(fulfillmentIncidents.conflictKey, input.conflictKey), isNull(fulfillmentIncidents.closedAt)))
      .for('update')
      .limit(1)
    if (existing) {
      const [priorOpen] = await tx.select().from(fulfillmentIncidentEvents)
        .where(and(eq(fulfillmentIncidentEvents.incidentId, existing.id), eq(fulfillmentIncidentEvents.requestKey, input.requestKey)))
        .limit(1)
      if (priorOpen && priorOpen.actorUserId === input.originUserId && priorOpen.code === openCode) {
        return { incident: existing, replayed: true }
      }
    }
    throw new IncidentError('INCIDENT_ALREADY_ACTIVE', 'Já existe um incidente ativo para este recurso')
  }
}

export type RecordFulfillmentEventInput = {
  incidentId: string
  orderId: string
  actorRole: IncidentOriginRole
  actorUserId: string | null
  code: string
  requestKey: string
}

/** Append an immutable event, idempotent per (incident, requestKey); a differing intent conflicts. */
export async function recordFulfillmentIncidentEvent(
  tx: DbTransaction,
  input: RecordFulfillmentEventInput,
): Promise<{ event: typeof fulfillmentIncidentEvents.$inferSelect; replayed: boolean }> {
  try {
    const event = await tx.transaction(async (sp) => {
      const [row] = await sp.insert(fulfillmentIncidentEvents).values({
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
    const [existing] = await tx.select().from(fulfillmentIncidentEvents)
      .where(and(eq(fulfillmentIncidentEvents.incidentId, input.incidentId), eq(fulfillmentIncidentEvents.requestKey, input.requestKey)))
      .limit(1)
    if (!existing) throw error
    if (existing.actorUserId !== input.actorUserId || existing.code !== input.code) {
      throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição já usada para outra ação')
    }
    return { event: existing, replayed: true }
  }
}

export type FulfillmentIncidentPatch = Partial<{
  state: Exclude<IncidentState, 'RESOLVED'>
  visibility: IncidentVisibility
  holdsStoreProceeds: boolean
  currentDeadlineAt: Date | null
  currentDeadlineId: string | null
  publicReasonCode: string | null
  privateNote: string | null
}>

/** Update mutable envelope fields on an open incident. */
export async function transitionFulfillmentIncident(tx: DbTransaction, incidentId: string, patch: FulfillmentIncidentPatch) {
  const [row] = await tx.update(fulfillmentIncidents)
    .set({ ...patch })
    .where(and(eq(fulfillmentIncidents.id, incidentId), isNull(fulfillmentIncidents.closedAt)))
    .returning()
  if (!row) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não está mais ativo')
  return row
}

/** Resolve an incident with a terminal outcome; frees the conflict key for a future incident. */
export async function closeFulfillmentIncident(
  tx: DbTransaction,
  incidentId: string,
  input: { outcome: IncidentOutcome; publicReasonCode?: string | null; now?: Date },
) {
  const closedAt = input.now ?? new Date()
  const [row] = await tx.update(fulfillmentIncidents)
    .set({
      state: 'RESOLVED',
      outcome: input.outcome,
      publicReasonCode: input.publicReasonCode ?? sql`${fulfillmentIncidents.publicReasonCode}`,
      closedAt,
      currentDeadlineAt: null,
      currentDeadlineId: null,
      holdsStoreProceeds: false,
    })
    .where(and(eq(fulfillmentIncidents.id, incidentId), isNull(fulfillmentIncidents.closedAt)))
    .returning()
  if (!row) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não está mais ativo')
  await tx.update(incidentEvidence).set({
    expiresAt: new Date(closedAt.getTime() + 90 * 86_400_000),
  }).where(and(
    eq(incidentEvidence.incidentId, incidentId),
    isNull(incidentEvidence.deletedAt),
  ))
  await enqueueOrderPushEvent(tx, {
    kind: 'INCIDENT_UPDATED', occurrenceId: `${incidentId}:${closedAt.toISOString()}`, orderId: row.orderId,
    audiences: incidentPushAudiences(row.visibility),
    reasonCode: `OUTCOME_${row.outcome}`,
  })
  return row
}

export async function scheduleIncidentStoreResponse(
  tx: DbTransaction,
  input: { incidentId: string; dueAt: Date },
): Promise<string> {
  const [incident] = await tx.select().from(fulfillmentIncidents)
    .where(eq(fulfillmentIncidents.id, input.incidentId)).for('update')
  if (!incident || incident.closedAt) {
    throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não está mais ativo', 409)
  }
  if (incident.currentDeadlineId) return incident.currentDeadlineId
  const deadlineId = await scheduleDeadline(tx, {
    handlerKind: 'INCIDENT_STORE_RESPONSE',
    dueAt: input.dueAt,
    businessKey: `incident-store-response:${incident.id}`,
    orderId: incident.orderId,
    taskId: incident.affectedTaskId,
    assignmentId: incident.affectedAssignmentId,
    maxAttempts: 8,
  })
  await transitionFulfillmentIncident(tx, incident.id, {
    state: 'AWAITING_STORE',
    currentDeadlineId: deadlineId,
    currentDeadlineAt: input.dueAt,
    holdsStoreProceeds: true,
  })
  return deadlineId
}

export async function cancelIncidentCurrentDeadline(
  tx: DbTransaction,
  incidentId: string,
  now: Date,
): Promise<void> {
  const [incident] = await tx.select({
    deadlineId: fulfillmentIncidents.currentDeadlineId,
    closedAt: fulfillmentIncidents.closedAt,
  }).from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId)).for('update')
  if (!incident || incident.closedAt) return
  if (incident.deadlineId) await cancelDeadline(tx, incident.deadlineId, now)
  await tx.update(fulfillmentIncidents).set({
    currentDeadlineId: null,
    currentDeadlineAt: null,
  }).where(eq(fulfillmentIncidents.id, incidentId))
}

export async function timeoutIncidentStoreResponse(
  db: Db | DbTransaction,
  input: {
    incidentId: string
    actor: Extract<FulfillmentCommandActor, { kind: 'SYSTEM_DEADLINE' }>
    now: Date
  },
): Promise<void> {
  return db.transaction(async (tx) => {
    const [candidate] = await tx.select({
      orderId: fulfillmentIncidents.orderId,
    }).from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, input.incidentId))
      .limit(1)
    if (!candidate) return
    await tx.select({ id: orders.id }).from(orders)
      .where(eq(orders.id, candidate.orderId)).for('update')
    const [incident] = await tx.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, input.incidentId)).for('update')
    if (!incident || incident.closedAt) return
    if (incident.currentDeadlineId !== input.actor.deadlineId) {
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Prazo não pertence ao incidente', 409)
    }
    await assertSystemDeadlineLease(tx, input.actor, input.now)
    await tx.update(fulfillmentIncidents).set({
      state: 'AWAITING_ADMIN',
      currentDeadlineId: null,
      currentDeadlineAt: null,
      holdsStoreProceeds: true,
    }).where(and(
      eq(fulfillmentIncidents.id, incident.id),
      eq(fulfillmentIncidents.currentDeadlineId, input.actor.deadlineId),
    ))
    await recordFulfillmentIncidentEvent(tx, {
      incidentId: incident.id,
      orderId: incident.orderId,
      actorRole: 'SYSTEM',
      actorUserId: null,
      code: 'STORE_RESPONSE_TIMED_OUT',
      requestKey: `store-timeout:${input.actor.deadlineId}`,
    })
  })
}

export type IncidentActorContext =
  | { role: 'ADMIN' }
  | { role: 'STORE'; storeId: string }
  | { role: 'CUSTOMER'; customerId: string }
  | { role: 'DRIVER'; driverUserId: string }

/**
 * Backend-owned tenant/visibility check. The route supplies its authenticated context; the
 * kernel confirms the incident belongs to that tenant and (for customers) is customer-visible.
 * Driver capability is family-specific (via the affected assignment) and enforced in phases 8+.
 */
export function assertIncidentTenant(
  incident: Pick<typeof fulfillmentIncidents.$inferSelect, 'storeId' | 'customerId' | 'visibility' | 'originUserId'>,
  actor: IncidentActorContext,
): void {
  switch (actor.role) {
    case 'ADMIN':
      return
    case 'STORE':
      if (incident.storeId !== actor.storeId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Incidente de outra loja', 404)
      return
    case 'CUSTOMER':
      if (incident.customerId !== actor.customerId || incident.visibility !== 'CUSTOMER') {
        throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Incidente não encontrado', 404)
      }
      return
    case 'DRIVER':
      if (incident.originUserId !== actor.driverUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Incidente não encontrado', 404)
  }
}
