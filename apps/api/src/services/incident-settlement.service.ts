import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { DbTransaction } from '../db/client'
import {
  fulfillmentIncidents,
  fulfillmentTasks,
  incidentCargoDamage,
  incidentItemClaims,
  incidentRefundRemedies,
  incidentRemedies,
  returnObligations,
} from '../db/schema'
import { closeFulfillmentIncident, transitionFulfillmentIncident } from './fulfillment-incident.service'

/**
 * Close only after the authoritative physical/financial effect exists. This is the single
 * completion projection shared by delivery, return and payment-operation settlement.
 */
export async function settleFulfillmentIncidentIfComplete(
  tx: DbTransaction,
  incidentId: string,
  now: Date,
): Promise<boolean> {
  const [incident] = await tx.select().from(fulfillmentIncidents)
    .where(eq(fulfillmentIncidents.id, incidentId)).for('update')
  if (!incident || incident.closedAt) return false

  if (incident.family === 'ITEM_CLAIM') {
    const [claim] = await tx.select().from(incidentItemClaims)
      .where(eq(incidentItemClaims.incidentId, incident.id)).limit(1)
    if (!claim) return false
    const [refund] = await tx.select({ status: incidentRefundRemedies.status })
      .from(incidentRefundRemedies)
      .where(eq(incidentRefundRemedies.incidentId, incident.id))
      .limit(1)
    if (refund?.status === 'SUCCEEDED') {
      await closeFulfillmentIncident(tx, incident.id, { outcome: 'REFUND_ISSUED', now })
      return true
    }

    const remedies = await tx.select({ status: fulfillmentTasks.status })
      .from(incidentRemedies)
      .innerJoin(fulfillmentTasks, eq(incidentRemedies.remedyTaskId, fulfillmentTasks.id))
      .where(and(
        eq(incidentRemedies.incidentId, incident.id),
        isNull(incidentRemedies.supersededAt),
      ))
    if (remedies.length > 0 && remedies.every((row) => row.status === 'DELIVERED')) {
      await closeFulfillmentIncident(tx, incident.id, { outcome: 'REDELIVERED', now })
      return true
    }
    if (claim.decision === 'CONTEST' || claim.disputedAt) {
      await transitionFulfillmentIncident(tx, incident.id, {
        state: 'AWAITING_ADMIN',
        holdsStoreProceeds: true,
      })
    } else if (remedies.length > 0) {
      await transitionFulfillmentIncident(tx, incident.id, {
        state: 'IN_CORRECTION',
        holdsStoreProceeds: true,
      })
    }
    return false
  }

  const [damage] = await tx.select().from(incidentCargoDamage)
    .where(eq(incidentCargoDamage.incidentId, incident.id)).limit(1)
  if (!damage) return false
  const [physical] = await tx.select({ status: returnObligations.status })
    .from(returnObligations)
    .where(and(
      eq(returnObligations.taskId, damage.taskId),
      eq(returnObligations.reason, 'CARGO_DAMAGED'),
      inArray(returnObligations.status, ['CONFIRMED', 'WAIVED']),
    ))
    .limit(1)
  if (!physical) return false

  if (damage.resolution === 'REFUND') {
    const [refund] = await tx.select({ status: incidentRefundRemedies.status })
      .from(incidentRefundRemedies)
      .where(eq(incidentRefundRemedies.incidentId, incident.id))
      .limit(1)
    if (refund?.status !== 'SUCCEEDED') return false
    await closeFulfillmentIncident(tx, incident.id, { outcome: 'REFUND_ISSUED', now })
    return true
  }
  if (damage.resolution === 'REPLACEMENT') {
    const remedies = await tx.select({ status: fulfillmentTasks.status })
      .from(incidentRemedies)
      .innerJoin(fulfillmentTasks, eq(incidentRemedies.remedyTaskId, fulfillmentTasks.id))
      .where(and(
        eq(incidentRemedies.incidentId, incident.id),
        isNull(incidentRemedies.supersededAt),
      ))
    if (remedies.length === 0 || remedies.some((row) => row.status !== 'DELIVERED')) return false
    await closeFulfillmentIncident(tx, incident.id, { outcome: 'REDELIVERED', now })
    return true
  }
  return false
}

export async function settleIncidentsForChangedTask(
  tx: DbTransaction,
  taskId: string,
  now: Date,
): Promise<void> {
  const rows = await tx.select({ incidentId: incidentRemedies.incidentId })
    .from(incidentRemedies)
    .where(eq(incidentRemedies.remedyTaskId, taskId))
  for (const row of rows) await settleFulfillmentIncidentIfComplete(tx, row.incidentId, now)

  const damageRows = await tx.select({ incidentId: incidentCargoDamage.incidentId })
    .from(incidentCargoDamage)
    .where(eq(incidentCargoDamage.taskId, taskId))
  for (const row of damageRows) await settleFulfillmentIncidentIfComplete(tx, row.incidentId, now)
}
