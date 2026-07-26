import type { Db } from '../db/client'
import { listActiveStoreShifts } from './shift.service'
import { listStoreDrivers } from './store-driver.service'

/**
 * OPS-EXCEPTIONS-01 phase 10 step 5: the Store's fulfillment snapshot moved to
 * store-fulfillment-view over the unified core. What remains here is the driver-management
 * screen, which is about the Store's own driver relationships, not about fulfillment.
 */
/** One bounded snapshot for the Store driver-management screen (links + active shifts). */
export async function getStoreDriverManagement(db: Db, storeId: string) {
  const [links, shifts] = await Promise.all([
    listStoreDrivers(db, storeId),
    listActiveStoreShifts(db, storeId),
  ])
  return { links, shifts }
}
