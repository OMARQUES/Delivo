import { and, eq, isNull } from 'drizzle-orm'
import type { AppEnv } from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import {
  fulfillmentIncidents,
  incidentDeliveryAttempts,
  incidentSafetyReports,
} from '../db/schema'
import { IncidentError } from './incident.service'
import {
  closeFulfillmentIncident,
  openFulfillmentIncident,
  recordFulfillmentIncidentEvent,
} from './fulfillment-incident.service'
import {
  assertSystemDeadlineLease,
  scheduleDeadline,
  cancelDeadline,
} from './workflow-deadline.service'
import {
  hasAcceptedTaskDestinationArrival,
  lockTaskGeneration,
  openTaskReturn,
  placeTaskAwaitingResolution,
} from './fulfillment-generation.service'
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'
import type { FulfillmentCommandActor } from './fulfillment-command.service'

/**
 * OPS-EXCEPTIONS-01 phase 8 (part A): door-step delivery attempts and safety stops.
 *
 * A failed attempt requires an arrival proof. CUSTOMER_UNAVAILABLE/WRONG_ADDRESS open a contact
 * window (a workflow deadline) and may resume or fail+return; REFUSED_PAYMENT fails+returns
 * immediately with no fictional refund. UNSAFE_DELIVERY stops immediately, pays zero, returns
 * the goods when in custody, and never auto-retries — ADMIN decides. The order only ends after
 * a definitive outcome (return settlement + projection), never here.
 */

async function settleAttemptFail(
  tx: DbTransaction,
  incidentId: string,
  taskId: string,
  assignmentId: string,
  now: Date,
  processingDeadlineId?: string,
) {
  const [attempt] = await tx.select().from(incidentDeliveryAttempts).where(eq(incidentDeliveryAttempts.incidentId, incidentId)).limit(1)
  if (!attempt) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Tentativa incompleta', 409)
  const reason = attempt.reason === 'REFUSED_PAYMENT'
    ? 'PAYMENT_REFUSED'
    : attempt.reason === 'CUSTOMER_UNAVAILABLE' || attempt.reason === 'WRONG_ADDRESS'
      ? attempt.reason
      : null
  if (!reason) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Motivo de tentativa inválido', 409)
  await openTaskReturn(tx, { taskId, assignmentId, reason, now })
  if (attempt?.contactDeadlineId && attempt.contactDeadlineId !== processingDeadlineId) {
    await cancelDeadline(tx, attempt.contactDeadlineId, now)
  }
  await tx.update(incidentDeliveryAttempts).set({ resolution: 'FAILED', resolvedAt: now }).where(eq(incidentDeliveryAttempts.incidentId, incidentId))
}

export type ReportDeliveryAttemptInput = {
  taskId: string
  driverUserId: string
  reason: 'CUSTOMER_UNAVAILABLE' | 'WRONG_ADDRESS' | 'REFUSED_PAYMENT'
  requestKey: string
  now: Date
  appEnv?: AppEnv
}

export async function reportDeliveryAttempt(db: Db, input: ReportDeliveryAttemptInput): Promise<{ incidentId: string; outcome: 'CONTACT_WINDOW' | 'FAILED' }> {
  return db.transaction(async (tx) => {
    const generation = await lockTaskGeneration(tx, input.taskId)
    const { task } = generation
    if (task.status !== 'ACTIVE') throw new IncidentError('INCIDENT_NOT_ALLOWED', 'A entrega não está em rota', 409)
    if (!generation.job || !generation.assignment || generation.assignment.driverUserId !== input.driverUserId) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Entrega não encontrada', 404)
    }
    const gen = {
      jobId: generation.job.id,
      assignmentId: generation.assignment.id,
      driverUserId: generation.assignment.driverUserId,
    }

    if (!await hasAcceptedTaskDestinationArrival(tx, {
      taskId: task.id,
      assignmentId: gen.assignmentId,
      driverUserId: input.driverUserId,
    })) {
      throw new IncidentError('LOCATION_REQUIRED', 'Registre a chegada ao destino antes da tentativa', 409)
    }

    const { incident } = await openFulfillmentIncident(tx, {
      orderId: task.orderId, storeId: task.storeId, customerId: task.customerId,
      family: 'DELIVERY_ATTEMPT', type: input.reason, conflictKey: `DELIVERY_ATTEMPT:${input.taskId}`,
      originRole: 'DRIVER', originUserId: input.driverUserId, requestKey: input.requestKey,
      visibility: 'INTERNAL', affectedTaskId: input.taskId, affectedAssignmentId: gen.assignmentId, openCode: input.reason,
    })
    await tx.insert(incidentDeliveryAttempts).values({ incidentId: incident.id, taskId: input.taskId, assignmentId: gen.assignmentId, reason: input.reason })

    if (input.reason === 'REFUSED_PAYMENT') {
      await settleAttemptFail(tx, incident.id, input.taskId, gen.assignmentId, input.now)
      return { incidentId: incident.id, outcome: 'FAILED' }
    }
    const contactMinutes = resolveIncidentSettings(await getPlatformSettings(tx), input.appEnv ?? 'local').deliveryContactMinutes
    const deadlineId = await scheduleDeadline(tx, {
      handlerKind: 'DELIVERY_CONTACT', dueAt: new Date(input.now.getTime() + contactMinutes * 60_000),
      businessKey: `contact:${incident.id}`, orderId: task.orderId, taskId: input.taskId, assignmentId: gen.assignmentId,
    })
    await tx.update(incidentDeliveryAttempts).set({ contactDeadlineId: deadlineId }).where(eq(incidentDeliveryAttempts.incidentId, incident.id))
    return { incidentId: incident.id, outcome: 'CONTACT_WINDOW' }
  })
}

/** A Customer message cancels only the matching live contact deadline. */
export async function recordCustomerDeliveryContactResponse(
  tx: DbTransaction,
  input: { orderId: string; customerId: string; messageId: string; now: Date },
): Promise<void> {
  const [row] = await tx
    .select({ incident: fulfillmentIncidents, attempt: incidentDeliveryAttempts })
    .from(fulfillmentIncidents)
    .innerJoin(incidentDeliveryAttempts, eq(incidentDeliveryAttempts.incidentId, fulfillmentIncidents.id))
    .where(and(
      eq(fulfillmentIncidents.orderId, input.orderId),
      eq(fulfillmentIncidents.customerId, input.customerId),
      eq(fulfillmentIncidents.family, 'DELIVERY_ATTEMPT'),
      isNull(fulfillmentIncidents.closedAt),
      isNull(incidentDeliveryAttempts.resolution),
    ))
    .for('update')
    .limit(1)
  if (!row?.attempt.contactDeadlineId) return
  await cancelDeadline(tx, row.attempt.contactDeadlineId, input.now)
  await tx.update(incidentDeliveryAttempts)
    .set({ contactDeadlineId: null, updatedAt: input.now })
    .where(and(
      eq(incidentDeliveryAttempts.incidentId, row.incident.id),
      eq(incidentDeliveryAttempts.contactDeadlineId, row.attempt.contactDeadlineId),
      isNull(incidentDeliveryAttempts.resolution),
    ))
  await recordFulfillmentIncidentEvent(tx, {
    incidentId: row.incident.id,
    orderId: input.orderId,
    actorRole: 'CUSTOMER',
    actorUserId: input.customerId,
    code: 'CUSTOMER_RESPONDED',
    requestKey: `customer-response:${input.messageId}`,
  })
}

/** The customer became reachable within the window: resume the delivery. */
export async function resumeDeliveryAttempt(db: Db, input: { incidentId: string; driverUserId: string; now: Date }): Promise<void> {
  return db.transaction(async (tx) => {
    const [incident] = await tx.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, input.incidentId)).for('update')
    if (!incident || incident.family !== 'DELIVERY_ATTEMPT' || incident.originUserId !== input.driverUserId) throw new IncidentError('INCIDENT_NOT_FOUND', 'Tentativa não encontrada', 404)
    if (incident.closedAt) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Tentativa já resolvida', 409)
    const [attempt] = await tx.select().from(incidentDeliveryAttempts).where(eq(incidentDeliveryAttempts.incidentId, input.incidentId)).limit(1)
    if (attempt?.contactDeadlineId) await cancelDeadline(tx, attempt.contactDeadlineId, input.now)
    await tx.update(incidentDeliveryAttempts).set({ resolution: 'RESUMED', resolvedAt: input.now }).where(eq(incidentDeliveryAttempts.incidentId, input.incidentId))
    await closeFulfillmentIncident(tx, input.incidentId, { outcome: 'RELEASED' })
    // Task stays ACTIVE — the driver completes the delivery normally.
  })
}

/**
 * Definitive failure (driver gives up or the contact window elapsed): fail + return the goods.
 *
 * The actor is a closed union: a Driver must own the incident, while a deadline must prove the
 * exact persisted deadline that owns the contact window. There is no omitted-actor system path.
 */
export async function failDeliveryAttempt(
  db: Db | DbTransaction,
  input: {
    incidentId: string
    now: Date
    actor: Extract<FulfillmentCommandActor, { kind: 'SYSTEM_DEADLINE' }>
      | (Extract<FulfillmentCommandActor, { kind: 'USER' }> & { role: 'DRIVER' })
  },
): Promise<void> {
  return db.transaction(async (tx) => {
    const [candidate] = await tx.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, input.incidentId)).limit(1)
    if (!candidate || candidate.family !== 'DELIVERY_ATTEMPT') {
      throw new IncidentError('INCIDENT_NOT_FOUND', 'Tentativa não encontrada', 404)
    }
    const generation = candidate.affectedTaskId
      ? await lockTaskGeneration(tx, candidate.affectedTaskId)
      : null
    const [incident] = await tx.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, input.incidentId)).for('update')
    if (!incident || incident.family !== 'DELIVERY_ATTEMPT') throw new IncidentError('INCIDENT_NOT_FOUND', 'Tentativa não encontrada', 404)
    if (input.actor.kind === 'USER' && incident.originUserId !== input.actor.userId) {
      throw new IncidentError('INCIDENT_NOT_FOUND', 'Tentativa não encontrada', 404)
    }
    if (incident.closedAt) {
      if (input.actor.kind === 'SYSTEM_DEADLINE') return
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Tentativa já resolvida', 409)
    }
    if (!incident.affectedTaskId || !incident.affectedAssignmentId) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Tentativa incompleta', 409)
    if (
      !generation
      || generation.task.id !== incident.affectedTaskId
      || generation.task.status !== 'ACTIVE'
      || generation.assignment?.id !== incident.affectedAssignmentId
    ) {
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'A geração da tentativa mudou', 409)
    }
    if (input.actor.kind === 'SYSTEM_DEADLINE') {
      const [attempt] = await tx.select({ deadlineId: incidentDeliveryAttempts.contactDeadlineId })
        .from(incidentDeliveryAttempts)
        .where(eq(incidentDeliveryAttempts.incidentId, incident.id))
        .limit(1)
      if (attempt?.deadlineId !== input.actor.deadlineId) {
        throw new IncidentError('INCIDENT_STATE_CHANGED', 'Prazo não pertence à tentativa', 409)
      }
      await assertSystemDeadlineLease(tx, input.actor, input.now)
    }
    await settleAttemptFail(
      tx,
      incident.id,
      incident.affectedTaskId,
      incident.affectedAssignmentId,
      input.now,
      input.actor.kind === 'SYSTEM_DEADLINE' ? input.actor.deadlineId : undefined,
    )
  })
}

/**
 * UNSAFE_DELIVERY: stop immediately, pay zero, return the goods if in custody, no auto-retry.
 * The SAFETY incident stays open for ADMIN to decide the next action.
 */
export async function reportUnsafeDelivery(db: Db, input: { taskId: string; driverUserId: string; note: string; requestKey: string; now: Date }): Promise<{ incidentId: string }> {
  return db.transaction(async (tx) => {
    const generation = await lockTaskGeneration(tx, input.taskId)
    const { task } = generation
    if (!generation.job || !generation.assignment || generation.assignment.driverUserId !== input.driverUserId) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Entrega não encontrada', 404)
    }
    const gen = {
      jobId: generation.job.id,
      assignmentId: generation.assignment.id,
      driverUserId: generation.assignment.driverUserId,
    }

    const { incident } = await openFulfillmentIncident(tx, {
      orderId: task.orderId, storeId: task.storeId, customerId: task.customerId,
      family: 'SAFETY', type: 'UNSAFE_DELIVERY', conflictKey: `SAFETY:${input.taskId}`,
      originRole: 'DRIVER', originUserId: input.driverUserId, requestKey: input.requestKey,
      visibility: 'INTERNAL', affectedTaskId: input.taskId, affectedAssignmentId: gen.assignmentId,
      privateNote: input.note, holdsStoreProceeds: true, openCode: 'UNSAFE_DELIVERY',
    })
    await tx.insert(incidentSafetyReports).values({ incidentId: incident.id, taskId: input.taskId, assignmentId: gen.assignmentId })

    // In custody -> the interrupted driver returns the goods for zero pay; the generation ends.
    if (task.status === 'ACTIVE') {
      await openTaskReturn(tx, {
        taskId: input.taskId,
        assignmentId: gen.assignmentId,
        reason: 'UNSAFE_DELIVERY',
        now: input.now,
      })
      return { incidentId: incident.id }
    }
    await placeTaskAwaitingResolution(tx, {
      taskId: input.taskId,
      assignmentId: gen.assignmentId,
      actor: { kind: 'USER', role: 'DRIVER', userId: input.driverUserId },
      reason: 'UNSAFE_DELIVERY',
      now: input.now,
    })
    // No auto-retry; the SAFETY incident stays open for ADMIN.
    return { incidentId: incident.id }
  })
}
