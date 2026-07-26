import { and, eq, isNull } from 'drizzle-orm'
import type { Db } from '../../src/db/client'
import { deliveryJobTasks, deliveryJobs, fulfillmentTasks } from '../../src/db/schema'
import { acceptDeliveryJob, createDeliveryJob, offerDeliveryJob } from '../../src/services/delivery-job.service'

/**
 * Test setup only: dispatch an order's ready tasks as one job and let a Driver accept it,
 * through the same production commands the Store and Driver surfaces call.
 */
export async function assignOrderToDriver(db: Db, orderId: string, driverUserId: string): Promise<string> {
  const tasks = await db
    .select({ id: fulfillmentTasks.id, storeId: fulfillmentTasks.storeId })
    .from(fulfillmentTasks)
    .leftJoin(deliveryJobTasks, and(eq(deliveryJobTasks.taskId, fulfillmentTasks.id), isNull(deliveryJobTasks.endedAt)))
    .where(and(eq(fulfillmentTasks.orderId, orderId), isNull(deliveryJobTasks.id)))
  if (tasks.length === 0) throw new Error(`no dispatchable task for order ${orderId}`)
  const jobId = await createDeliveryJob(db, { storeId: tasks[0]!.storeId, taskIds: tasks.map((t) => t.id) })
  await offerDeliveryJob(db, jobId)
  await acceptDeliveryJob(db, driverUserId, jobId)
  return jobId
}

/** The job currently serving an order, for assertions that need it. */
export async function jobForOrder(db: Db, orderId: string): Promise<string | null> {
  const [row] = await db
    .select({ jobId: deliveryJobs.id })
    .from(deliveryJobTasks)
    .innerJoin(deliveryJobs, eq(deliveryJobTasks.jobId, deliveryJobs.id))
    .innerJoin(fulfillmentTasks, eq(deliveryJobTasks.taskId, fulfillmentTasks.id))
    .where(and(eq(fulfillmentTasks.orderId, orderId), isNull(deliveryJobTasks.endedAt)))
    .limit(1)
  return row?.jobId ?? null
}
