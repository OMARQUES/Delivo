import { asc, eq, inArray } from 'drizzle-orm'
import type { Db } from '../db/client'
import {
  incidentFulfillmentItems,
  incidentFulfillmentOrders,
  incidentFulfillmentRuns,
  incidentRouteChangeProposals,
} from '../db/schema'

/**
 * Bounded, coordinate-free operational history for an already authorized order.
 * Exact rescue/destination coordinates and private incident notes never enter this DTO.
 */
export async function listOrderIncidentOperations(db: Db, orderId: string, viewer: 'CUSTOMER' | 'STORE') {
  const memberships = await db.select({
    runId: incidentFulfillmentOrders.runId,
    incidentId: incidentFulfillmentOrders.incidentId,
    legStatus: incidentFulfillmentOrders.legStatus,
    completedAt: incidentFulfillmentOrders.completedAt,
  }).from(incidentFulfillmentOrders)
    .where(eq(incidentFulfillmentOrders.orderId, orderId))
    .orderBy(asc(incidentFulfillmentOrders.createdAt))
    .limit(50)

  const runIds = memberships.map((row) => row.runId)
  const [runs, items, routeChanges] = await Promise.all([
    runIds.length
      ? db.select().from(incidentFulfillmentRuns).where(inArray(incidentFulfillmentRuns.id, runIds))
      : Promise.resolve([]),
    runIds.length
      ? db.select({
        runId: incidentFulfillmentItems.runId,
        orderItemId: incidentFulfillmentItems.orderItemId,
        orderItemOptionId: incidentFulfillmentItems.orderItemOptionId,
        name: incidentFulfillmentItems.nameSnapshot,
        quantity: incidentFulfillmentItems.quantity,
      }).from(incidentFulfillmentItems).where(inArray(incidentFulfillmentItems.runId, runIds))
      : Promise.resolve([]),
    db.select({
      id: incidentRouteChangeProposals.id,
      status: incidentRouteChangeProposals.status,
      version: incidentRouteChangeProposals.version,
      responseDeadlineAt: incidentRouteChangeProposals.responseDeadlineAt,
      createdAt: incidentRouteChangeProposals.createdAt,
      decidedAt: incidentRouteChangeProposals.decidedAt,
    }).from(incidentRouteChangeProposals)
      .where(eq(incidentRouteChangeProposals.orderId, orderId))
      .orderBy(asc(incidentRouteChangeProposals.createdAt))
      .limit(20),
  ])
  const runById = new Map(runs.map((run) => [run.id, run]))
  return {
    fulfillmentRuns: memberships.flatMap((membership) => {
      const run = runById.get(membership.runId)
      if (!run) return []
      return [{
        resourceKind: run.kind === 'CORRECTIVE' ? 'CORRECTION_RUN' as const : 'RESCUE_RUN' as const,
        runId: run.id,
        incidentId: membership.incidentId,
        status: run.status,
        legStatus: membership.legStatus,
        pickupMode: run.pickupMode,
        dispatchTarget: run.dispatchTarget,
        assigned: run.assignedDriverId != null,
        ...(viewer === 'STORE' ? { payCents: run.payCents } : {}),
        items: items.filter((item) => item.runId === run.id).map(({ orderItemId, orderItemOptionId, name, quantity }) => ({ orderItemId, orderItemOptionId, name, quantity })),
        createdAt: run.createdAt.toISOString(),
        terminalAt: run.terminalAt?.toISOString() ?? null,
      }]
    }),
    routeChanges: routeChanges.map((proposal) => ({
      ...proposal,
      responseDeadlineAt: proposal.responseDeadlineAt?.toISOString() ?? null,
      createdAt: proposal.createdAt.toISOString(),
      decidedAt: proposal.decidedAt?.toISOString() ?? null,
    })),
  }
}
