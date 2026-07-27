import { and, eq, inArray, sql } from 'drizzle-orm'
import type {
  CustomerHandoffCodeMode,
  CustomerHandoffProfile,
  CustomerOrderHandoff,
  OrderStatus,
} from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import { fulfillmentTasks, users } from '../db/schema'
import { deriveCustomerHandoffCode } from '../security/handoff-crypto'

// ORDER-HANDOFF-02: Customer code lifecycle. The code is never persisted; it is
// HMAC-derived from the Customer's current mode/version, so a rotation or mode
// change atomically invalidates every prior code, including active orders.

export class CustomerHandoffError extends Error {
  constructor(
    message: string,
    public status: 404 | 409 = 404,
  ) {
    super(message)
    this.name = 'CustomerHandoffError'
  }
}

/** Statuses in which the applicable order code is visible to the owning Customer. */
const CODE_VISIBLE_STATUSES: readonly OrderStatus[] = [
  'PENDING',
  'ACCEPTED',
  'PREPARING',
  'READY',
  'FULFILLING',
]

type OrderForHandoff = {
  id: string
  customerId: string
  status: OrderStatus
}

async function lockProfile(tx: DbTransaction, customerId: string) {
  const [row] = await tx
    .select({ mode: users.handoffCodeMode, version: users.handoffCodeVersion })
    .from(users)
    .where(eq(users.id, customerId))
    .for('update')
  if (!row) throw new CustomerHandoffError('Perfil não encontrado', 404)
  return row
}

export async function getCustomerHandoffProfile(
  db: Db,
  customerId: string,
  secret: Uint8Array,
): Promise<CustomerHandoffProfile> {
  const [row] = await db
    .select({ mode: users.handoffCodeMode, version: users.handoffCodeVersion })
    .from(users)
    .where(eq(users.id, customerId))
    .limit(1)
  if (!row) throw new CustomerHandoffError('Perfil não encontrado', 404)
  const code =
    row.mode === 'FIXED'
      ? await deriveCustomerHandoffCode(secret, { customerId, mode: 'FIXED', version: row.version })
      : null
  return { mode: row.mode, code, version: row.version }
}

export async function changeCustomerHandoffMode(
  db: Db,
  customerId: string,
  mode: CustomerHandoffCodeMode,
): Promise<{ mode: CustomerHandoffCodeMode; version: number }> {
  return db.transaction(async (tx) => {
    const current = await lockProfile(tx, customerId)
    if (current.mode === mode) return { mode: current.mode, version: current.version }
    const [updated] = await tx
      .update(users)
      .set({ handoffCodeMode: mode, handoffCodeVersion: sql`${users.handoffCodeVersion} + 1` })
      .where(eq(users.id, customerId))
      .returning({ mode: users.handoffCodeMode, version: users.handoffCodeVersion })
    return { mode: updated!.mode, version: updated!.version }
  })
}

export async function rotateFixedCustomerHandoffCode(
  db: Db,
  customerId: string,
): Promise<{ mode: CustomerHandoffCodeMode; version: number }> {
  return db.transaction(async (tx) => {
    const current = await lockProfile(tx, customerId)
    if (current.mode !== 'FIXED') {
      throw new CustomerHandoffError('Rotação disponível apenas no modo fixo', 409)
    }
    const [updated] = await tx
      .update(users)
      .set({ handoffCodeVersion: sql`${users.handoffCodeVersion} + 1` })
      .where(eq(users.id, customerId))
      .returning({ mode: users.handoffCodeMode, version: users.handoffCodeVersion })
    return { mode: updated!.mode, version: updated!.version }
  })
}

export async function resolveCustomerOrderHandoff(
  db: Db,
  customerId: string,
  order: OrderForHandoff,
  secret: Uint8Array,
): Promise<CustomerOrderHandoff> {
  if (order.customerId !== customerId) return null
  const [activeTask] = await db.select({
    customerConfirmAvailableAt: fulfillmentTasks.customerConfirmAvailableAt,
    origin: fulfillmentTasks.origin,
  }).from(fulfillmentTasks).where(and(
    eq(fulfillmentTasks.orderId, order.id),
    inArray(fulfillmentTasks.status, ['PLANNED', 'READY', 'ACTIVE']),
  )).orderBy(fulfillmentTasks.createdAt).limit(1)
  // A task may already exist while online payment is pending, so task existence alone
  // cannot reveal the code. DELIVERED is commercially latched, therefore only an active
  // remedy task may reopen handoff capability without changing the commercial status.
  const visible = CODE_VISIBLE_STATUSES.includes(order.status)
    || (order.status === 'DELIVERED' && activeTask?.origin === 'REMEDY')
  if (!visible) return null
  const [row] = await db
    .select({ mode: users.handoffCodeMode, version: users.handoffCodeVersion })
    .from(users)
    .where(eq(users.id, customerId))
    .limit(1)
  if (!row) return null
  const code = await deriveCustomerHandoffCode(secret, {
    customerId,
    orderId: order.id,
    mode: row.mode,
    version: row.version,
  })
  return { code, mode: row.mode, customerMayConfirm: activeTask?.customerConfirmAvailableAt != null }
}
