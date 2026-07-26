import { and, eq, isNull } from 'drizzle-orm'
import type { AppEnv, LocationSample } from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import {
  deliveryAssignments,
  deliveryJobTasks,
  deliveryJobs,
  fulfillmentIncidents,
  fulfillmentTasks,
  incidentDeliveryAttempts,
  incidentSafetyReports,
} from '../db/schema'
import { IncidentError } from './incident.service'
import { closeFulfillmentIncident, openFulfillmentIncident } from './fulfillment-incident.service'
import { assertProofAccepted, evaluateLocationProof, persistLocationProof } from './incident-location.service'
import { scheduleDeadline, cancelDeadline } from './workflow-deadline.service'
import { syncOrderStatusFromTasks } from './order-progress.service'
import { createTaskReturnObligation } from './return-obligation.service'
import { closeAssignment } from './delivery-assignment.service'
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

type Generation = { jobId: string; assignmentId: string; driverUserId: string }

async function activeGenerationForTask(tx: DbTransaction, taskId: string): Promise<Generation | null> {
  const [m] = await tx.select({ jobId: deliveryJobTasks.jobId }).from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.taskId, taskId), isNull(deliveryJobTasks.endedAt))).limit(1)
  if (!m) return null
  const [a] = await tx.select({ id: deliveryAssignments.id, driverUserId: deliveryAssignments.driverUserId })
    .from(deliveryAssignments).where(and(eq(deliveryAssignments.jobId, m.jobId), eq(deliveryAssignments.status, 'ACTIVE'))).limit(1)
  if (!a) return null
  return { jobId: m.jobId, assignmentId: a.id, driverUserId: a.driverUserId }
}

async function requireArrival(
  tx: DbTransaction,
  input: { task: typeof fulfillmentTasks.$inferSelect; driverUserId: string; location: LocationSample; requestKey: string; now: Date; enforced: boolean },
) {
  const target = input.task.destLat != null && input.task.destLng != null ? { lat: input.task.destLat, lng: input.task.destLng } : null
  const evaluation = evaluateLocationProof({ sample: input.location, target, now: input.now, enforced: input.enforced })
  assertProofAccepted(evaluation, input.enforced)
  await persistLocationProof(tx, {
    purpose: 'CUSTOMER_ARRIVAL', actorUserId: input.driverUserId, orderId: input.task.orderId,
    sample: input.location, target, targetRef: `TASK:${input.task.id}`, requestKey: input.requestKey, evaluation,
  })
}

async function settleAttemptFail(
  tx: DbTransaction,
  incidentId: string,
  taskId: string,
  assignmentId: string,
  now: Date,
  processingDeadlineId?: string,
) {
  await tx.update(fulfillmentTasks).set({ status: 'AWAITING_RETURN' })
    .where(and(eq(fulfillmentTasks.id, taskId), eq(fulfillmentTasks.status, 'ACTIVE')))
  await createTaskReturnObligation(tx, { taskId, assignmentId, reason: 'DELIVERY_FAILED', now })
  const [attempt] = await tx.select().from(incidentDeliveryAttempts).where(eq(incidentDeliveryAttempts.incidentId, incidentId)).limit(1)
  if (attempt?.contactDeadlineId && attempt.contactDeadlineId !== processingDeadlineId) {
    await cancelDeadline(tx, attempt.contactDeadlineId, now)
  }
  await tx.update(incidentDeliveryAttempts).set({ resolution: 'FAILED', resolvedAt: now }).where(eq(incidentDeliveryAttempts.incidentId, incidentId))
  await closeFulfillmentIncident(tx, incidentId, { outcome: 'RETURNED' })
  const [t] = await tx.select({ orderId: fulfillmentTasks.orderId }).from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId)).limit(1)
  if (t) await syncOrderStatusFromTasks(tx, t.orderId)
}

export type ReportDeliveryAttemptInput = {
  taskId: string
  driverUserId: string
  reason: 'CUSTOMER_UNAVAILABLE' | 'WRONG_ADDRESS' | 'REFUSED_PAYMENT'
  location: LocationSample
  requestKey: string
  now: Date
  appEnv?: AppEnv
  enforced?: boolean
}

export async function reportDeliveryAttempt(db: Db, input: ReportDeliveryAttemptInput): Promise<{ incidentId: string; outcome: 'CONTACT_WINDOW' | 'FAILED' }> {
  return db.transaction(async (tx) => {
    const [task] = await tx.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, input.taskId)).for('update')
    if (!task) throw new IncidentError('INCIDENT_NOT_FOUND', 'Entrega não encontrada', 404)
    if (task.status !== 'ACTIVE') throw new IncidentError('INCIDENT_NOT_ALLOWED', 'A entrega não está em rota', 409)
    const gen = await activeGenerationForTask(tx, input.taskId)
    if (!gen || gen.driverUserId !== input.driverUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Entrega não encontrada', 404)

    await requireArrival(tx, { task, driverUserId: input.driverUserId, location: input.location, requestKey: input.requestKey, now: input.now, enforced: input.enforced ?? true })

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
    const [incident] = await tx.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, input.incidentId)).for('update')
    if (!incident || incident.family !== 'DELIVERY_ATTEMPT') throw new IncidentError('INCIDENT_NOT_FOUND', 'Tentativa não encontrada', 404)
    if (input.actor.kind === 'USER' && incident.originUserId !== input.actor.userId) {
      throw new IncidentError('INCIDENT_NOT_FOUND', 'Tentativa não encontrada', 404)
    }
    if (incident.closedAt) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Tentativa já resolvida', 409)
    if (!incident.affectedTaskId || !incident.affectedAssignmentId) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Tentativa incompleta', 409)
    if (input.actor.kind === 'SYSTEM_DEADLINE') {
      const [attempt] = await tx.select({ deadlineId: incidentDeliveryAttempts.contactDeadlineId })
        .from(incidentDeliveryAttempts)
        .where(eq(incidentDeliveryAttempts.incidentId, incident.id))
        .limit(1)
      if (attempt?.deadlineId !== input.actor.deadlineId) {
        throw new IncidentError('INCIDENT_STATE_CHANGED', 'Prazo não pertence à tentativa', 409)
      }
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
    const [task] = await tx.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, input.taskId)).for('update')
    if (!task) throw new IncidentError('INCIDENT_NOT_FOUND', 'Entrega não encontrada', 404)
    const gen = await activeGenerationForTask(tx, input.taskId)
    if (!gen || gen.driverUserId !== input.driverUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Entrega não encontrada', 404)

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
      await tx.update(fulfillmentTasks).set({ status: 'AWAITING_RETURN' }).where(and(eq(fulfillmentTasks.id, input.taskId), eq(fulfillmentTasks.status, 'ACTIVE')))
      await createTaskReturnObligation(tx, { taskId: input.taskId, assignmentId: gen.assignmentId, reason: 'DELIVERY_FAILED', now: input.now, zeroPay: true })
    }
    await closeAssignment(tx, gen.assignmentId, 'FAILED', 'UNSAFE_DELIVERY')
    await tx.update(deliveryJobs).set({ status: 'FAILED', closedAt: input.now }).where(and(eq(deliveryJobs.id, gen.jobId), eq(deliveryJobs.status, 'IN_ROUTE')))
    // No auto-retry; the SAFETY incident stays open for ADMIN.
    return { incidentId: incident.id }
  })
}
