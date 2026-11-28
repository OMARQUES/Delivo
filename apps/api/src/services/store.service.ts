import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { StoreUpdateInput } from '@delivery/shared/schemas'
import { isOpenNow } from '@delivery/shared/constants'
import type { Db } from '../db/client'
import { authChallenges, emailOutbox, stores } from '../db/schema'
import { revokeAllUserSessionsInTx } from './session-lifecycle.service'
import { appendIdentityEvent } from './identity-audit.service'
import { enqueueSecurityAlert } from './session-alert.service'

export class StoreError extends Error {
  constructor(
    message: string,
    public status: 400 | 404 | 409 = 409,
  ) {
    super(message)
  }
}

const PUBLIC_COLUMNS = {
  id: stores.id,
  name: stores.name,
  slug: stores.slug,
  category: stores.category,
  phone: stores.phone,
  city: stores.city,
  addressText: stores.addressText,
  lat: stores.lat,
  lng: stores.lng,
  logoKey: stores.logoKey,
  deliveryFeeMode: stores.deliveryFeeMode,
  deliveryFixedFeeCents: stores.deliveryFixedFeeCents,
  deliveryMinFeeCents: stores.deliveryMinFeeCents,
  deliveryPerKmCents: stores.deliveryPerKmCents,
  deliveryMaxKm: stores.deliveryMaxKm,
  minOrderCents: stores.minOrderCents,
  deliveryEtaMinutes: stores.deliveryEtaMinutes,
  pickupEtaMinutes: stores.pickupEtaMinutes,
  openingHours: stores.openingHours,
  isPaused: stores.isPaused,
}

function withOpen<T extends { openingHours: { dow: number; open: string; close: string }[]; isPaused: boolean }>(s: T) {
  return { ...s, isOpen: !s.isPaused && isOpenNow(s.openingHours) }
}

/** Home: só lojas ativas, com isOpen computado (abertas primeiro fica pro front/SQL depois). */
export async function listPublicStores(db: Db) {
  const rows = await db.select(PUBLIC_COLUMNS).from(stores).where(eq(stores.securityStatus, 'ACTIVE'))
  return rows.map(withOpen)
}

export async function getStoreBySlug(db: Db, slug: string) {
  const [row] = await db
    .select(PUBLIC_COLUMNS)
    .from(stores)
    .where(sql`lower(${stores.slug}) = ${slug.toLowerCase()} and ${stores.securityStatus} = 'ACTIVE'`)
    .limit(1)
  return row ? withOpen(row) : null
}

export async function getStoreByOwner(db: Db, ownerUserId: string) {
  const [row] = await db.select().from(stores).where(eq(stores.ownerUserId, ownerUserId)).limit(1)
  return row ?? null
}

export async function updateStore(db: Db, storeId: string, input: StoreUpdateInput) {
  if (Object.keys(input).length === 0) throw new StoreError('Nada para atualizar', 400)
  const [row] = await db.update(stores).set(input).where(eq(stores.id, storeId)).returning()
  if (!row) throw new StoreError('Loja não encontrada', 404)
  return row
}

export async function setStoreSecurityStatus(
  db: Db,
  storeId: string,
  securityStatus: 'ACTIVE' | 'SUSPENDED' | 'CLOSED',
) {
  const now = new Date()
  const outcome = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(stores).where(eq(stores.id, storeId)).for('update')
    if (!current) throw new StoreError('Loja não encontrada', 404)
    if (current.securityStatus === 'CLOSED' && securityStatus !== 'CLOSED') {
      throw new StoreError('Loja encerrada não pode ser reativada', 409)
    }
    if (
      current.securityStatus === 'PENDING_ACTIVATION'
      && (securityStatus === 'ACTIVE' || securityStatus === 'SUSPENDED')
    ) {
      throw new StoreError('Loja pendente deve ser ativada pelo proprietário', 409)
    }
    if (current.securityStatus === securityStatus) return { store: current, eventId: undefined as string | undefined }

    if (current.securityStatus === 'PENDING_ACTIVATION' && securityStatus === 'CLOSED') {
      const challengeCondition = and(
        eq(authChallenges.userId, current.ownerUserId),
        eq(authChallenges.purpose, 'STORE_ACTIVATION'),
        isNull(authChallenges.consumedAt),
      )
      const challengeIds = tx.select({ id: authChallenges.id }).from(authChallenges).where(challengeCondition)
      await tx.update(emailOutbox).set({
        status: 'CANCELLED',
        leasedUntil: null,
        failureClass: 'STORE_CLOSED',
        updatedAt: now,
      }).where(and(
        inArray(emailOutbox.challengeId, challengeIds),
        inArray(emailOutbox.status, ['PENDING', 'PROCESSING']),
      ))
      await tx.update(authChallenges).set({
        invalidatedAt: now,
        invalidationReason: 'STORE_CLOSED',
      }).where(challengeCondition)
    }

    const [store] = await tx
      .update(stores)
      .set({ securityStatus })
      .where(eq(stores.id, storeId))
      .returning()
    if (!store) throw new StoreError('Loja não encontrada', 404)

    let eventId: string | undefined
    if (securityStatus === 'SUSPENDED' || securityStatus === 'CLOSED') {
      // Central primitive: revokes every auth session, refresh family and step-up grant,
      // disables their bound Push, and increments the token version exactly once. Keeps
      // auth_sessions/grants consistent instead of only flipping refresh_tokens.
      await revokeAllUserSessionsInTx(tx, store.ownerUserId, 'STORE_SECURITY_CHANGED', now)
      eventId = await appendIdentityEvent(tx, {
        eventType: 'SESSION_REVOKED',
        result: 'SUCCESS',
        targetUserId: store.ownerUserId,
        requestId: crypto.randomUUID(),
        metadata: { revocationReason: 'STORE_SECURITY_CHANGED', clientKind: 'WEB' },
      })
    }
    return { store, eventId }
  })
  if (outcome.eventId) await enqueueSecurityAlert(db, { userId: outcome.store.ownerUserId, securityEventId: outcome.eventId })
  return outcome.store
}

/** Comissão da plataforma em basis points (0..10000 = 0..100%). Admin-only. */
export async function setStoreCommission(db: Db, storeId: string, commissionBps: number) {
  const [row] = await db.update(stores).set({ commissionBps }).where(eq(stores.id, storeId)).returning()
  if (!row) throw new StoreError('Loja não encontrada', 404)
  return row
}

/**
 * OPS-EXCEPTIONS-01: ADMIN-only per-Store post-delivery claim-window override (minutes).
 * null clears the override so the platform default applies. Store cannot edit this risk
 * setting — it is not part of the Store self-update path.
 */
export async function setStoreClaimWindowMinutes(db: Db, storeId: string, minutes: number | null) {
  if (minutes !== null && (!Number.isInteger(minutes) || minutes < 10 || minutes > 10_080)) {
    throw new StoreError('Janela de reclamação deve estar entre 10 e 10080 minutos', 400)
  }
  const [row] = await db.update(stores)
    .set({ postDeliveryClaimWindowMinutes: minutes })
    .where(eq(stores.id, storeId))
    .returning()
  if (!row) throw new StoreError('Loja não encontrada', 404)
  return row
}

/** Lista completa pro admin (inclui inativas + owner). */
export async function listAllStores(db: Db) {
  return db.select().from(stores)
}
