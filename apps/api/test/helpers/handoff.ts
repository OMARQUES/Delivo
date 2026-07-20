import { eq } from 'drizzle-orm'
import type { Db } from '../../src/db/client'
import { deliveryBatches, orders, users } from '../../src/db/schema'
import { deriveCustomerHandoffCode } from '../../src/security/handoff-crypto'
import { verifyAndCompleteCustomerHandoff } from '../../src/services/handoff-completion.service'
import { driverCollectBatch, driverCollectOrder } from '../../src/services/pickup-handoff.service'

const TEST_HANDOFF_SECRET = new TextEncoder().encode('handoff-test-secret-is-at-least-32-bytes')

/** Test setup only: explicitly selects NONE before exercising the production collect command. */
export async function collectOrderForTest(db: Db, driverUserId: string, orderId: string) {
  await db.update(orders).set({ pickupConfirmationModeSnapshot: 'NONE' }).where(eq(orders.id, orderId))
  return driverCollectOrder(db, driverUserId, orderId)
}

/** Test setup only: explicitly selects NONE before exercising the production batch collect command. */
export async function collectBatchForTest(db: Db, driverUserId: string, batchId: string) {
  await db.update(deliveryBatches).set({ pickupConfirmationModeSnapshot: 'NONE' }).where(eq(deliveryBatches.id, batchId))
  const result = await driverCollectBatch(db, driverUserId, batchId)
  const [batch] = await db.select().from(deliveryBatches).where(eq(deliveryBatches.id, batchId)).limit(1)
  return { ...batch!, ...result }
}

/** Test setup only: completes through the same code-verification path exposed to Drivers. */
export async function completeDeliveryForTest(db: Db, driverUserId: string, orderId: string) {
  const [order] = await db.select({ customerId: orders.customerId }).from(orders).where(eq(orders.id, orderId)).limit(1)
  if (!order) throw new Error('test order missing')
  const [customer] = await db.select({ mode: users.handoffCodeMode, version: users.handoffCodeVersion })
    .from(users).where(eq(users.id, order.customerId)).limit(1)
  if (!customer) throw new Error('test customer missing')
  const submittedCode = await deriveCustomerHandoffCode(TEST_HANDOFF_SECRET, {
    customerId: order.customerId, orderId, mode: customer.mode, version: customer.version,
  })
  return verifyAndCompleteCustomerHandoff(db, {
    purpose: 'DELIVERY', driverUserId, orderId, submittedCode,
    secret: TEST_HANDOFF_SECRET, now: new Date(),
  })
}
