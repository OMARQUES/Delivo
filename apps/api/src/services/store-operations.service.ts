import type { Db } from '../db/client'
import { listStoreOrders } from './order.service'
import { listStoreBatches } from './batch.service'
import { listActiveStoreShifts } from './shift.service'
import { listStoreDrivers } from './store-driver.service'
import { listStoreIncidentInbox } from './incident-operations.service'

/**
 * One bounded operational snapshot for the Store orders screen. Completed history
 * is deliberately excluded — it is cold and loaded lazily only when the disclosure
 * opens. Pending returns stay hot. The datasets are independent and read in parallel
 * inside this single already-authorized request; the caller has already resolved and
 * validated the tenant, so each read is scoped to `storeId`.
 */
export async function getStoreOperations(db: Db, storeId: string, viewerUserId?: string) {
  const [active, returns, batches, shifts, incidents] = await Promise.all([
    listStoreOrders(db, storeId, 'active', viewerUserId),
    listStoreOrders(db, storeId, 'returns', viewerUserId),
    listStoreBatches(db, storeId),
    listActiveStoreShifts(db, storeId),
    listStoreIncidentInbox(db, storeId),
  ])
  return { active, returns, batches, shifts, incidents }
}

/** One bounded snapshot for the Store driver-management screen (links + active shifts). */
export async function getStoreDriverManagement(db: Db, storeId: string) {
  const [links, shifts] = await Promise.all([
    listStoreDrivers(db, storeId),
    listActiveStoreShifts(db, storeId),
  ])
  return { links, shifts }
}
