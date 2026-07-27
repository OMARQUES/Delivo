import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import type { AppEnv, LocationSample } from '@delivery/shared'
import type { Db } from '../db/client'
import {
  rescueTransferChallenges,
  rescueTransfers,
} from '../db/schema'
import {
  deriveRescueTransferCode,
  signRescueQrToken,
  timingSafeEqual,
  verifyRescueQrToken,
} from '../security/handoff-crypto'
import {
  FulfillmentGenerationError,
  arriveRescueTransferSource,
  failRescueSourceUnavailable,
  retargetRescueTransferGeneration,
  transferTasksToSuccessor,
} from './fulfillment-generation.service'
import { runFulfillmentTransaction } from './fulfillment-transaction.service'

const QR_TTL_MS = 15 * 60_000
const MAX_PROOF_ATTEMPTS = 5
const encoder = new TextEncoder()

export { FulfillmentGenerationError as RescueError }

export async function arriveAtRescueSource(
  db: Db,
  input: {
    transferId: string
    rescuerUserId: string
    location: LocationSample
    requestKey: string
    now: Date
    appEnv: AppEnv
    enforced: boolean
  },
): Promise<{ proofId: string; sourceUnavailableAfter: Date }> {
  return runFulfillmentTransaction(db, (tx) => arriveRescueTransferSource(tx, {
    transferId: input.transferId,
    actor: { kind: 'USER', role: 'DRIVER', userId: input.rescuerUserId },
    location: input.location,
    requestKey: input.requestKey,
    now: input.now,
    appEnv: input.appEnv,
    enforced: input.enforced,
  }))
}

export async function retargetRescueTransfer(
  db: Db,
  input: {
    transferId: string
    storeId: string
    actorUserId: string
    target: 'GENERAL' | 'OWN' | 'SPECIFIC'
    requestedDriverId: string | null
  },
): Promise<void> {
  return runFulfillmentTransaction(db, (tx) => retargetRescueTransferGeneration(tx, {
    transferId: input.transferId,
    actor: {
      kind: 'USER',
      role: 'STORE',
      userId: input.actorUserId,
      storeId: input.storeId,
    },
    target: input.target,
    requestedDriverId: input.requestedDriverId,
  }))
}

export async function arriveAtRescueJobSource(
  db: Db,
  input: Omit<Parameters<typeof arriveAtRescueSource>[1], 'transferId'> & { rescueJobId: string },
): Promise<{ proofId: string; sourceUnavailableAfter: Date }> {
  const [transfer] = await db.select({ id: rescueTransfers.id }).from(rescueTransfers)
    .where(eq(rescueTransfers.successorJobId, input.rescueJobId)).limit(1)
  if (!transfer) throw new FulfillmentGenerationError('Resgate não encontrado', 404)
  return arriveAtRescueSource(db, { ...input, transferId: transfer.id })
}

export type RescueTransferProof = {
  code: string
  qrToken: string
  qrExpiresAt: string
}

/** Source-only proof display. Tokens/codes are derived, never stored. */
export async function getRescueTransferProof(
  db: Db,
  input: {
    transferId: string
    sourceDriverUserId: string
    secret: Uint8Array
    requestKey: string
    now: Date
  },
): Promise<RescueTransferProof> {
  return db.transaction(async (tx) => {
    const [transfer] = await tx.select().from(rescueTransfers)
      .where(eq(rescueTransfers.id, input.transferId))
      .for('update')
      .limit(1)
    if (
      !transfer
      || transfer.sourceDriverUserId !== input.sourceDriverUserId
      || !['ASSIGNED', 'ARRIVED'].includes(transfer.status)
    ) {
      throw new FulfillmentGenerationError('Transferência de resgate não encontrada', 404)
    }
    let [challenge] = await tx.select().from(rescueTransferChallenges).where(and(
      eq(rescueTransferChallenges.transferId, transfer.id),
      eq(rescueTransferChallenges.sourceAssignmentId, transfer.sourceAssignmentId),
      isNull(rescueTransferChallenges.consumedAt),
      gt(rescueTransferChallenges.expiresAt, input.now),
      sql`${rescueTransferChallenges.attemptCount} < ${MAX_PROOF_ATTEMPTS}`,
    )).limit(1)
    if (!challenge) {
      await tx.update(rescueTransferChallenges).set({ consumedAt: input.now }).where(and(
        eq(rescueTransferChallenges.transferId, transfer.id),
        eq(rescueTransferChallenges.sourceAssignmentId, transfer.sourceAssignmentId),
        isNull(rescueTransferChallenges.consumedAt),
      ))
      const [created] = await tx.insert(rescueTransferChallenges).values({
        transferId: transfer.id,
        sourceAssignmentId: transfer.sourceAssignmentId,
        requestKey: input.requestKey,
        expiresAt: new Date(input.now.getTime() + QR_TTL_MS),
      }).returning()
      if (!created) throw new Error('rescue transfer challenge was not created')
      challenge = created
    }
    const [code, qrToken] = await Promise.all([
      deriveRescueTransferCode(input.secret, {
        transferId: transfer.id,
        sourceAssignmentId: transfer.sourceAssignmentId,
        challengeId: challenge.id,
      }),
      signRescueQrToken(input.secret, {
        challengeId: challenge.id,
        expiresAt: challenge.expiresAt,
      }),
    ])
    return {
      code,
      qrToken,
      qrExpiresAt: challenge.expiresAt.toISOString(),
    }
  })
}

async function verifyRescueCode(
  db: Db,
  input: {
    transferId: string
    sourceAssignmentId: string
    code: string
    secret: Uint8Array
    now: Date
  },
): Promise<string | null> {
  return db.transaction(async (tx) => {
    const [challenge] = await tx.select().from(rescueTransferChallenges).where(and(
      eq(rescueTransferChallenges.transferId, input.transferId),
      eq(rescueTransferChallenges.sourceAssignmentId, input.sourceAssignmentId),
      isNull(rescueTransferChallenges.consumedAt),
    )).for('update').limit(1)
    if (
      !challenge
      || challenge.attemptCount >= MAX_PROOF_ATTEMPTS
      || input.now.getTime() >= challenge.expiresAt.getTime()
    ) {
      if (challenge && !challenge.consumedAt) {
        await tx.update(rescueTransferChallenges).set({ consumedAt: input.now })
          .where(eq(rescueTransferChallenges.id, challenge.id))
      }
      return null
    }

    const expected = await deriveRescueTransferCode(input.secret, {
      transferId: input.transferId,
      sourceAssignmentId: input.sourceAssignmentId,
      challengeId: challenge.id,
    })
    if (timingSafeEqual(encoder.encode(input.code), encoder.encode(expected))) {
      return challenge.id
    }

    await tx.update(rescueTransferChallenges).set({
      attemptCount: sql`${rescueTransferChallenges.attemptCount} + 1`,
      consumedAt: challenge.attemptCount + 1 >= MAX_PROOF_ATTEMPTS ? input.now : null,
    }).where(and(
      eq(rescueTransferChallenges.id, challenge.id),
      isNull(rescueTransferChallenges.consumedAt),
    ))
    return null
  })
}

type CompleteRescueInput = {
  transferId: string
  rescuerUserId: string
  location: LocationSample
  requestKey: string
  now: Date
  enforced: boolean
  secret: Uint8Array
} & (
  | { proof: { kind: 'CODE'; code: string } }
  | { proof: { kind: 'QR'; token: string } }
)

export async function completeRescueTransfer(
  db: Db,
  input: CompleteRescueInput,
): Promise<{ transferred: number }> {
  const [candidate] = await db.select({
    sourceAssignmentId: rescueTransfers.sourceAssignmentId,
  }).from(rescueTransfers).where(eq(rescueTransfers.id, input.transferId)).limit(1)
  if (!candidate) throw new FulfillmentGenerationError('Transferência de resgate não encontrada', 404)

  let proof: { kind: 'CODE' | 'QR'; challengeId: string }
  if (input.proof.kind === 'CODE') {
    const challengeId = await verifyRescueCode(db, {
      transferId: input.transferId,
      sourceAssignmentId: candidate.sourceAssignmentId,
      code: input.proof.code,
      secret: input.secret,
      now: input.now,
    })
    if (!challengeId) {
      throw new FulfillmentGenerationError('Comprovante de resgate inválido ou expirado', 409)
    }
    proof = { kind: 'CODE', challengeId }
  } else {
    const verified = await verifyRescueQrToken(input.secret, input.proof.token, input.now)
    if (!verified) {
      throw new FulfillmentGenerationError('Comprovante de resgate inválido ou expirado', 409)
    }
    proof = { kind: 'QR', challengeId: verified.challengeId }
  }
  return runFulfillmentTransaction(db, (tx) => transferTasksToSuccessor(tx, {
    transferId: input.transferId,
    actor: { kind: 'USER', role: 'DRIVER', userId: input.rescuerUserId },
    location: input.location,
    requestKey: input.requestKey,
    proof,
    now: input.now,
    enforced: input.enforced,
  }))
}

export async function rescueSourceUnavailable(
  db: Db,
  input: { transferId: string; rescuerUserId: string; now: Date },
): Promise<void> {
  return runFulfillmentTransaction(db, (tx) => failRescueSourceUnavailable(tx, {
    transferId: input.transferId,
    actor: { kind: 'USER', role: 'DRIVER', userId: input.rescuerUserId },
    now: input.now,
  }))
}
