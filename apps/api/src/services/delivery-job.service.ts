import { and, eq, isNull } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import {
  deliveryJobRefusals,
  deliveryJobTasks,
  fulfillmentTasks,
} from '../db/schema'
import { revokeDriverConversations } from './order-communication.service'
import {
  FulfillmentGenerationError,
  acceptJobGeneration,
  createJobGeneration,
  offerJobGeneration,
  releaseAssignmentForRedispatch,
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

export type AcceptDeliveryJobResult = { jobId: string; assignmentId: string }

export async function acceptDeliveryJob(
  db: Db,
  driverUserId: string,
  jobId: string,
): Promise<AcceptDeliveryJobResult> {
  return runFulfillmentTransaction(db, (tx) => acceptJobGeneration(tx, { jobId, driverUserId }))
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

/**
 * Read the orders currently served by a generation and revoke its legacy conversation grants.
 * FLOW-COMMS-RUN-03 replaces this order-scoped facade in the next implementation step.
 */
export async function revokeDriverConversationsForJob(
  tx: DbTransaction,
  jobId: string,
  reason: string,
  now: Date,
): Promise<void> {
  const rows = await tx
    .select({ orderId: fulfillmentTasks.orderId })
    .from(deliveryJobTasks)
    .innerJoin(fulfillmentTasks, eq(deliveryJobTasks.taskId, fulfillmentTasks.id))
    .where(and(eq(deliveryJobTasks.jobId, jobId), isNull(deliveryJobTasks.endedAt)))
  for (const orderId of new Set(rows.map((row) => row.orderId))) {
    await revokeDriverConversations(tx, orderId, reason, now)
  }
}

// Preserve the public error constructor identity used by route mappers.
void FulfillmentGenerationError
