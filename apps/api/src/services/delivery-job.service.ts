import type { Db } from '../db/client'
import {
  deliveryJobRefusals,
} from '../db/schema'
import {
  FulfillmentGenerationError,
  acceptJobGeneration,
  createJobGeneration,
  offerJobGeneration,
  releaseAssignmentForRedispatch,
  withdrawJobOfferGeneration,
} from './fulfillment-generation.service'
import type { CreateDeliveryJobInput } from './fulfillment-generation.service'
import { runFulfillmentTransaction } from './fulfillment-transaction.service'

type Tx = Pick<Db, 'select' | 'insert' | 'update'>

/** Compatibility facade; job/assignment/task state is written only by the generation kernel. */
export { FulfillmentGenerationError as JobError }
export type { CreateDeliveryJobInput }

export async function createDeliveryJob(tx: Tx, input: CreateDeliveryJobInput): Promise<string> {
  return createJobGeneration(tx as Db, input)
}

export async function offerDeliveryJob(tx: Tx, jobId: string): Promise<void> {
  return offerJobGeneration(tx as Db, jobId)
}

export async function withdrawDeliveryJob(
  tx: Tx,
  storeId: string,
  jobId: string,
  now: Date,
): Promise<void> {
  return withdrawJobOfferGeneration(tx as Db, { storeId, jobId, now })
}

export type AcceptDeliveryJobResult = { jobId: string; assignmentId: string }

export async function acceptDeliveryJob(
  db: Db,
  driverUserId: string,
  jobId: string,
): Promise<AcceptDeliveryJobResult> {
  return runFulfillmentTransaction(db, (tx) => acceptJobGeneration(tx, {
    jobId,
    driverUserId,
    now: new Date(),
  }))
}

export async function releaseDeliveryJob(
  db: Db,
  driverUserId: string,
  jobId: string,
): Promise<void> {
  return runFulfillmentTransaction(db, (tx) => releaseAssignmentForRedispatch(tx, {
    jobId,
    actor: { kind: 'USER', role: 'DRIVER', userId: driverUserId },
    reason: 'RELEASED_BY_DRIVER',
    now: new Date(),
  }))
}

/** A refusal is offer visibility, not generation state. */
export async function refuseDeliveryJob(
  db: Db,
  driverUserId: string,
  jobId: string,
  requestKey: string,
): Promise<void> {
  await db
    .insert(deliveryJobRefusals)
    .values({ jobId, driverUserId, requestKey })
    .onConflictDoNothing()
}

// Preserve the public error constructor identity used by route mappers.
void FulfillmentGenerationError
