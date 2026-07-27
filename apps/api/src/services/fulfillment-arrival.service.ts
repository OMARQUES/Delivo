import type { LocationSample } from '@delivery/shared'
import type { Db } from '../db/client'
import {
  recordStoreArrival,
  recordTaskDestinationArrival,
} from './fulfillment-generation.service'
import { runFulfillmentTransaction } from './fulfillment-transaction.service'

type ArrivalInput = {
  driverUserId: string
  location: LocationSample
  requestKey: string
  now: Date
  enforced: boolean
}

export async function arriveAtStore(
  db: Db,
  input: ArrivalInput & { jobId: string },
): Promise<{ proofId: string; status: 'AT_PICKUP' }> {
  return runFulfillmentTransaction(db, (tx) => recordStoreArrival(tx, {
    jobId: input.jobId,
    actor: { kind: 'USER', role: 'DRIVER', userId: input.driverUserId },
    location: input.location,
    requestKey: input.requestKey,
    now: input.now,
    enforced: input.enforced,
  }))
}

export async function arriveAtTaskDestination(
  db: Db,
  input: ArrivalInput & { taskId: string },
): Promise<{ proofId: string }> {
  return runFulfillmentTransaction(db, (tx) => recordTaskDestinationArrival(tx, {
    taskId: input.taskId,
    actor: { kind: 'USER', role: 'DRIVER', userId: input.driverUserId },
    location: input.location,
    requestKey: input.requestKey,
    now: input.now,
    enforced: input.enforced,
  }))
}
