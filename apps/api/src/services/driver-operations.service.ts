import type { Db } from '../db/client'
import {
  getDriverProfile,
  listAvailableDeliveries,
  listDriverDeliveries,
  listShiftDeliveries,
} from './dispatch.service'
import { listAvailableBatches, listShiftBatches } from './batch.service'
import { getActiveShift, listDriverRecentShifts } from './shift.service'
import { listDriverLinks } from './store-driver.service'
import { listDriverAuthorizations } from './shift-proposal.service'
import { listDriverRescueRuns } from './rescue-transfer.service'
import {
  listAssignedDriverCorrectionRuns,
  listDriverCorrectionRuns,
} from './incident-fulfillment.service'
import { and, desc, eq, inArray, isNull } from 'drizzle-orm'
import { incidentRouteChangeProposals, orderIncidents } from '../db/schema'

/**
 * One bounded session context for the persistent Driver layout: availability/pix,
 * active shift, confirmed links, pending authorizations, and recent shifts. Reads
 * are independent and run in parallel inside this single already-authorized request.
 */
export async function getDriverContext(db: Db, driverUserId: string) {
  const [profile, activeShift, links, authorizations, recentShifts] = await Promise.all([
    getDriverProfile(db, driverUserId),
    getActiveShift(db, driverUserId),
    listDriverLinks(db, driverUserId),
    listDriverAuthorizations(db, driverUserId),
    listDriverRecentShifts(db, driverUserId),
  ])
  return {
    isAvailable: profile?.isAvailable ?? false,
    pixKey: profile?.pixKey ?? null,
    activeShift,
    links,
    authorizations,
    recentShifts,
  }
}

/**
 * One bounded opportunities read. The pool-vs-shift mode is derived server-side from
 * the current active shift and availability — never from a client query parameter.
 */
export async function getDriverOpportunities(db: Db, driverUserId: string) {
  const activeShift = await getActiveShift(db, driverUserId)
  if (activeShift) {
    const [orders, batches, rescueRuns, correctionRuns] = await Promise.all([
      listShiftDeliveries(db, driverUserId),
      listShiftBatches(db, driverUserId),
      listDriverRescueRuns(db, driverUserId),
      listDriverCorrectionRuns(db, driverUserId),
    ])
    return { mode: 'SHIFT' as const, inShift: true, available: true, orders, batches, rescueRuns, correctionRuns }
  }
  const profile = await getDriverProfile(db, driverUserId)
  const available = profile?.isAvailable ?? false
  const [orders, batches, rescueRuns, correctionRuns] = await Promise.all([
    available ? listAvailableDeliveries(db, driverUserId) : Promise.resolve([] as Awaited<ReturnType<typeof listAvailableDeliveries>>),
    available ? listAvailableBatches(db, driverUserId) : Promise.resolve([] as Awaited<ReturnType<typeof listAvailableBatches>>),
    listDriverRescueRuns(db, driverUserId),
    listDriverCorrectionRuns(db, driverUserId),
  ])
  return { mode: 'POOL' as const, inShift: false, available, orders, batches, rescueRuns, correctionRuns }
}

/**
 * One hot delivery snapshot for the Driver screen. Active work and pending returns
 * remain operational, while completed history stays on the existing lazy endpoint.
 * Both datasets are independently tenant-scoped by `driverUserId` and bounded.
 */
export async function getDriverDeliveries(db: Db, driverUserId: string) {
  const [active, returns, correctionRuns] = await Promise.all([
    listDriverDeliveries(db, driverUserId, 'active'),
    listDriverDeliveries(db, driverUserId, 'returns'),
    listAssignedDriverCorrectionRuns(db, driverUserId),
  ])
  if (active.length === 0) return { active, returns, correctionRuns }
  const orderIds = active.map((order) => order.id)
  const [incidents, proposals] = await Promise.all([
    db.select({
      id: orderIncidents.id, orderId: orderIncidents.orderId, type: orderIncidents.type,
      state: orderIncidents.state, outcome: orderIncidents.outcome,
      currentDeadlineAt: orderIncidents.currentDeadlineAt,
      originUserId: orderIncidents.originUserId,
    }).from(orderIncidents).where(and(inArray(orderIncidents.orderId, orderIds), isNull(orderIncidents.closedAt)))
      .orderBy(desc(orderIncidents.createdAt)),
    db.select({
      id: incidentRouteChangeProposals.id, orderId: incidentRouteChangeProposals.orderId,
      status: incidentRouteChangeProposals.status, responseDeadlineAt: incidentRouteChangeProposals.responseDeadlineAt,
      proposedDriverPayCents: incidentRouteChangeProposals.proposedDriverPayCents,
    }).from(incidentRouteChangeProposals).where(and(
      inArray(incidentRouteChangeProposals.orderId, orderIds), eq(incidentRouteChangeProposals.status, 'PENDING'),
    )),
  ])
  return {
    active: active.map((order) => {
      const incident = incidents.find((row) => row.orderId === order.id)
      const proposal = proposals.find((row) => row.orderId === order.id)
      return {
        ...order,
        incident: incident ? {
          id: incident.id, type: incident.type, state: incident.state, outcome: incident.outcome,
          currentDeadlineAt: incident.currentDeadlineAt?.toISOString() ?? null,
          isOriginDriver: incident.originUserId === driverUserId,
        } : null,
        routeChangeProposal: proposal ? {
          id: proposal.id, status: proposal.status,
          responseDeadlineAt: proposal.responseDeadlineAt?.toISOString() ?? null,
          proposedDriverPayCents: proposal.proposedDriverPayCents,
        } : null,
      }
    }),
    returns,
    correctionRuns,
  }
}
