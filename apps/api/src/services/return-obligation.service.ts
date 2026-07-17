import { eq } from 'drizzle-orm'
import type { DbTransaction } from '../db/client'
import { orders } from '../db/schema'
import { getPlatformSettings } from './platform-settings.service'
import type { ReturnReason, ReturnCompensationMode } from '@delivery/shared/constants'

export type CreateReturnObligationInput = {
  order: typeof orders.$inferSelect
  reason: ReturnReason
  now: Date
}

export type ReturnObligationSnapshot = {
  mode: ReturnCompensationMode
  basePayCents: number
  bonusPercent: number
  bonusCents: number
  totalPayCents: number
}

export async function createReturnObligation(tx: DbTransaction, input: CreateReturnObligationInput): Promise<ReturnObligationSnapshot> {
  const existing = input.order.returnTotalPayCents != null && input.order.returnCompensationMode
    ? {
      mode: input.order.returnCompensationMode,
      basePayCents: input.order.returnBasePayCents ?? 0,
      bonusPercent: input.order.returnBonusPercent ?? 0,
      bonusCents: input.order.returnBonusCents ?? 0,
      totalPayCents: input.order.returnTotalPayCents,
    }
    : null
  if (existing) return existing
  if (!input.order.driverId || !input.order.driverAssignmentMode) throw new Error('driver assignment snapshot missing')
  const settings = await getPlatformSettings(tx)
  const mode: ReturnCompensationMode = input.order.driverAssignmentMode
  const basePayCents = mode === 'GENERAL_POOL'
    ? Math.max(0, input.order.deliveryFeeCents ?? 0)
    : Math.max(0, input.order.driverAssignmentPayCents ?? 0)
  const bonusPercent = mode === 'GENERAL_POOL' ? settings.returnRouteBonusPercent : 0
  const bonusCents = Math.round(basePayCents * bonusPercent / 100)
  const totalPayCents = basePayCents + bonusCents
  await tx.update(orders).set({
    returnPendingAt: input.now,
    returnReason: input.reason,
    returnCompensationMode: mode,
    returnBasePayCents: basePayCents,
    returnBonusPercent: bonusPercent,
    returnBonusCents: bonusCents,
    returnTotalPayCents: totalPayCents,
    updatedAt: input.now,
  }).where(eq(orders.id, input.order.id))
  return { mode, basePayCents, bonusPercent, bonusCents, totalPayCents }
}
