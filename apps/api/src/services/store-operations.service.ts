import type { Db } from '../db/client'
import { listActiveStoreShifts } from './shift.service'
import { listStoreDrivers } from './store-driver.service'

/** One bounded snapshot for the Store driver-management screen (links + active shifts). */
export async function getStoreDriverManagement(db: Db, storeId: string) {
  const [links, shifts] = await Promise.all([
    listStoreDrivers(db, storeId),
    listActiveStoreShifts(db, storeId),
  ])
  return { links, shifts }
}
