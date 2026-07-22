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
import { unreadCountsByOrder } from './order-communication.service'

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
    const [orders, batches] = await Promise.all([
      listShiftDeliveries(db, driverUserId),
      listShiftBatches(db, driverUserId),
    ])
    return { mode: 'SHIFT' as const, inShift: true, available: true, orders, batches }
  }
  const profile = await getDriverProfile(db, driverUserId)
  const available = profile?.isAvailable ?? false
  const [orders, batches] = available
    ? await Promise.all([listAvailableDeliveries(db, driverUserId), listAvailableBatches(db, driverUserId)])
    : [[] as Awaited<ReturnType<typeof listAvailableDeliveries>>, [] as Awaited<ReturnType<typeof listAvailableBatches>>]
  return { mode: 'POOL' as const, inShift: false, available, orders, batches }
}

/**
 * One hot delivery snapshot for the Driver screen. Active work and pending returns
 * remain operational, while completed history stays on the existing lazy endpoint.
 * Both datasets are independently tenant-scoped by `driverUserId` and bounded.
 */
export async function getDriverDeliveries(db: Db, driverUserId: string) {
  const [active, returns] = await Promise.all([
    listDriverDeliveries(db, driverUserId, 'active'),
    listDriverDeliveries(db, driverUserId, 'returns'),
  ])
  const orderIds = [...new Set([...active, ...returns].map((row) => row.id))]
  const unread = await unreadCountsByOrder(db, { userId: driverUserId, role: 'DRIVER', storeId: null }, orderIds, new Date())
  return {
    active: active.map((row) => ({ ...row, conversationUnreadCount: unread[row.id] ?? 0 })),
    returns: returns.map((row) => ({ ...row, conversationUnreadCount: unread[row.id] ?? 0 })),
  }
}
