import { eq, inArray } from 'drizzle-orm'
import type { PickupConfirmationMode } from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import { storeSettingEvents, stores } from '../db/schema'

// ORDER-HANDOFF-02: audited Store pickup-mode commands. Never touch order/batch
// snapshots (those are frozen at assignment); only the live Store preference changes.

export class HandoffSettingsError extends Error {
  constructor(
    message: string,
    public status: 400 | 404 = 404,
  ) {
    super(message)
    this.name = 'HandoffSettingsError'
  }
}

/** Writes the update + one audit row inside the caller's transaction when the mode changes. */
async function applyStorePickupMode(
  tx: DbTransaction,
  input: { storeId: string; previousMode: PickupConfirmationMode; mode: PickupConfirmationMode; actorUserId: string; requestId: string },
): Promise<boolean> {
  if (input.previousMode === input.mode) return false
  await tx.update(stores).set({ pickupConfirmationMode: input.mode }).where(eq(stores.id, input.storeId))
  await tx.insert(storeSettingEvents).values({
    storeId: input.storeId,
    key: 'pickupConfirmationMode',
    previousValue: input.previousMode,
    newValue: input.mode,
    actorUserId: input.actorUserId,
    requestId: input.requestId,
  })
  return true
}

/** Single-Store change (Store owner or ADMIN). Locks the row, compares, audits. */
export async function setStorePickupConfirmationMode(
  db: Db,
  input: { storeId: string; mode: PickupConfirmationMode; actorUserId: string; requestId: string },
): Promise<{ pickupConfirmationMode: PickupConfirmationMode }> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: stores.id, mode: stores.pickupConfirmationMode })
      .from(stores)
      .where(eq(stores.id, input.storeId))
      .for('update')
    if (!row) throw new HandoffSettingsError('Loja não encontrada', 404)
    await applyStorePickupMode(tx, { storeId: row.id, previousMode: row.mode, mode: input.mode, actorUserId: input.actorUserId, requestId: input.requestId })
    return { pickupConfirmationMode: input.mode }
  })
}

/**
 * Bounded ADMIN bulk change. IDs must already be unique (schema-validated). Locks every
 * Store in stable UUID order, fails the whole request if any is absent, then changes
 * all-or-none, writing one audit row per changed Store.
 */
export async function bulkSetStorePickupConfirmationMode(
  db: Db,
  input: { storeIds: string[]; mode: PickupConfirmationMode; actorUserId: string; requestId: string },
): Promise<{ requested: number; changed: number; unchanged: number }> {
  const requested = input.storeIds.length
  const sortedIds = [...input.storeIds].sort()
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: stores.id, mode: stores.pickupConfirmationMode })
      .from(stores)
      .where(inArray(stores.id, sortedIds))
      .orderBy(stores.id)
      .for('update')
    if (rows.length !== requested) throw new HandoffSettingsError('Uma ou mais lojas não foram encontradas', 404)
    let changed = 0
    for (const row of rows) {
      const didChange = await applyStorePickupMode(tx, {
        storeId: row.id,
        previousMode: row.mode,
        mode: input.mode,
        actorUserId: input.actorUserId,
        requestId: input.requestId,
      })
      if (didChange) changed += 1
    }
    return { requested, changed, unchanged: requested - changed }
  })
}
