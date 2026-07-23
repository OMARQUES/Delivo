import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm'
import type { Db } from '../db/client'
import {
  incidentClaimComponents,
  incidentFulfillmentItems,
  incidentFulfillmentOrders,
  incidentFulfillmentRuns,
  incidentRouteChangeProposals,
  orderIncidents,
  orderItemOptions,
  orderItems,
  orders,
  users,
} from '../db/schema'
import { projectIncidentForStore } from './incident-projection.service'

export type StoreClaimComponentView = {
  kind: 'ITEM' | 'OPTION'
  orderItemId: string
  orderItemOptionId: string | null
  itemName: string
  optionLabel: string | null
  quantity: number
}

/**
 * Store-owned active incident inbox. It deliberately contains only operational
 * claim data (type/state/order/items), never Customer notes, evidence keys,
 * addresses, coordinates, or private Driver narratives.
 */
export async function listStoreIncidentInbox(db: Db, storeId: string, limit = 100) {
  const boundedLimit = Math.min(Math.max(Math.floor(limit), 1), 100)
  const rows = await db.select({
    incident: orderIncidents,
    orderStatus: orders.status,
    orderCreatedAt: orders.createdAt,
    customerName: users.name,
  }).from(orderIncidents)
    .innerJoin(orders, eq(orders.id, orderIncidents.orderId))
    .innerJoin(users, eq(users.id, orderIncidents.customerId))
    .where(and(
      eq(orderIncidents.storeId, storeId),
      isNull(orderIncidents.closedAt),
    ))
    .orderBy(desc(orderIncidents.createdAt))
    .limit(boundedLimit)

  const incidentIds = rows.map((row) => row.incident.id)
  const components = incidentIds.length === 0
    ? []
    : await db.select({
      incidentId: incidentClaimComponents.incidentId,
      kind: incidentClaimComponents.kind,
      orderItemId: incidentClaimComponents.orderItemId,
      orderItemOptionId: incidentClaimComponents.orderItemOptionId,
      quantity: incidentClaimComponents.quantity,
      itemName: orderItems.nameSnapshot,
      optionLabel: orderItemOptions.label,
    }).from(incidentClaimComponents)
      .innerJoin(orderIncidents, eq(orderIncidents.id, incidentClaimComponents.incidentId))
      .innerJoin(orderItems, and(
        eq(orderItems.id, incidentClaimComponents.orderItemId),
        eq(orderItems.orderId, orderIncidents.orderId),
      ))
      .leftJoin(orderItemOptions, eq(orderItemOptions.id, incidentClaimComponents.orderItemOptionId))
      .where(inArray(incidentClaimComponents.incidentId, incidentIds))

  const componentsByIncident = new Map<string, StoreClaimComponentView[]>()
  for (const component of components) {
    const list = componentsByIncident.get(component.incidentId) ?? []
    list.push({ ...component, kind: component.kind as StoreClaimComponentView['kind'] })
    componentsByIncident.set(component.incidentId, list)
  }
  return rows.map((row) => ({
    ...projectIncidentForStore(row.incident),
    orderStatus: row.orderStatus,
    orderCreatedAt: row.orderCreatedAt.toISOString(),
    customerName: row.customerName,
    claimComponents: componentsByIncident.get(row.incident.id) ?? [],
  }))
}

/** Read frozen claimed lines for an already tenant-authorized Store order detail. */
export async function listIncidentClaimComponents(db: Db, incidentIds: string[]) {
  if (incidentIds.length === 0) return [] as Array<StoreClaimComponentView & { incidentId: string }>
  const rows = await db.select({
    incidentId: incidentClaimComponents.incidentId,
    kind: incidentClaimComponents.kind,
    orderItemId: incidentClaimComponents.orderItemId,
    orderItemOptionId: incidentClaimComponents.orderItemOptionId,
    quantity: incidentClaimComponents.quantity,
    itemName: orderItems.nameSnapshot,
    optionLabel: orderItemOptions.label,
  }).from(incidentClaimComponents)
    .innerJoin(orderIncidents, eq(orderIncidents.id, incidentClaimComponents.incidentId))
    .innerJoin(orderItems, and(
      eq(orderItems.id, incidentClaimComponents.orderItemId),
      eq(orderItems.orderId, orderIncidents.orderId),
    ))
    .leftJoin(orderItemOptions, eq(orderItemOptions.id, incidentClaimComponents.orderItemOptionId))
    .where(inArray(incidentClaimComponents.incidentId, incidentIds))
  return rows.map((row) => ({ ...row, kind: row.kind as StoreClaimComponentView['kind'] }))
}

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
        pickupConfirmationMode: run.pickupConfirmationModeSnapshot,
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
