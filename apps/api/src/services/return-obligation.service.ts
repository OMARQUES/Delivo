import type { Db } from '../db/client'
import {
  confirmTaskReturn,
  declareTaskReturn,
  waiveDamagedCargoReturn,
} from './fulfillment-generation.service'

/**
 * HTTP-facing return facade. The generation kernel is the sole writer for task, job,
 * assignment, membership, return and financial settlement state.
 */
export async function driverDeclareReturn(
  db: Db,
  driverUserId: string,
  obligationId: string,
  now: Date,
): Promise<void> {
  await db.transaction((tx) => declareTaskReturn(tx, {
    obligationId,
    driverUserId,
    now,
  }))
}

export async function confirmReturn(
  db: Db,
  storeId: string,
  obligationId: string,
  actorUserId: string,
  now: Date,
): Promise<void> {
  await db.transaction((tx) => confirmTaskReturn(tx, {
    obligationId,
    actor: { role: 'STORE', userId: actorUserId, storeId },
    now,
  }))
}

export async function waiveReturn(
  db: Db,
  storeId: string,
  obligationId: string,
  actorUserId: string,
  now: Date,
): Promise<void> {
  await db.transaction((tx) => waiveDamagedCargoReturn(tx, {
    obligationId,
    actor: { role: 'STORE', userId: actorUserId, storeId },
    now,
  }))
}
