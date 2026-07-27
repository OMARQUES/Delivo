import type { Db } from '../db/client'
import { getDriverProfile } from './driver-profile.service'
import { getActiveShift, listDriverRecentShifts } from './shift.service'
import { listDriverLinks } from './store-driver.service'
import { listDriverAuthorizations } from './shift-proposal.service'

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
